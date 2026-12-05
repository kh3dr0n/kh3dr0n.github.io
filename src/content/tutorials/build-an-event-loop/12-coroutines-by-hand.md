---
title: Coroutines by hand
order: 12
---

In chapter 8 we split the chat conversation into two callbacks, `on_name` and `on_chat`, and carried state between them in a struct. It worked, and it was already less readable than the blocking version we wished we could write:

```c
send("name? ");
name = read_line();
send("welcome!\n");
for (;;) broadcast(read_line());
```

This chapter gets that code back, running on the same event loop, without threads. We'll build a **stackless coroutine** in C with nothing but a `switch` statement and the preprocessor, and in doing so see exactly what the Kotlin and C# compilers produce for `suspend` and `async` functions.

## The trick: a switch that jumps into the middle

C lets `case` labels appear *anywhere* inside a switch's body, even inside loops and blocks. (Duff's device is the famous abuse of this.) So a function can start with a switch on a saved state number and jump straight back to where it left off:

```c
int step(struct task *t) {
    switch (t->state) {
    case 0:
        puts("first part");
        t->state = 1; return WAITING;   // suspend
    case 1:                              // resume here
        puts("second part");
        t->state = 2; return WAITING;
    case 2:
        puts("done");
    }
    return DONE;
}
```

Call `step()` three times and it prints the three parts, one per call. The function *returns* to suspend, so the thread is free. The state number remembers where to resume. That's the whole idea.

Writing `case` numbers by hand would be miserable, so wrap them in macros and let `__LINE__` (the current source line number) invent a unique label for each suspension point.

## The macros

Add these to the poller version of the chat server from chapter 9:

```c
// The function is entered from the top every time it is resumed. The switch
// jumps straight to the case label of the CO_AWAIT it last stopped at.
// __LINE__ gives every await its own label.
#define CO_WAITING 0
#define CO_DONE    1
#define CO_BEGIN(state)      switch (state) { case 0:
#define CO_AWAIT(state, cond)                              \
    do {                                                   \
        state = __LINE__; /* remember where we are */      \
        __attribute__((fallthrough));                      \
        case __LINE__:    /* ...and resume right here */   \
        if (!(cond)) return CO_WAITING;                    \
    } while (0)
#define CO_END(state)        } state = -1; return CO_DONE
```

`CO_AWAIT(state, cond)` means: "if `cond` isn't true yet, suspend, and when resumed, check `cond` again right here". `__attribute__((fallthrough))` tells the compiler that falling into the `case` is intended, which keeps `-Wextra` quiet on GCC; clang accepts it too.

This technique has a long history: Simon Tatham's "Coroutines in C" (2000) and Adam Dunkels' **protothreads**, which ran networking stacks on 8-bit microcontrollers with a couple of bytes of state per task.

## Awaiting a line

The condition we'll wait on is "a complete line is in the input buffer":

```c
// Take one complete line out of the input buffer, if there is one.
static int next_line(struct conn *c, char *out) {
    char *nl = memchr(c->in, '\n', c->in_len);
    if (!nl) return 0;
    size_t len = nl - c->in;
    memcpy(out, c->in, len);
    out[len] = '\0';
    if (len > 0 && out[len - 1] == '\r') out[len - 1] = '\0';
    c->in_len -= len + 1;
    memmove(c->in, nl + 1, c->in_len);
    return 1;
}

static void send_str(int p, struct conn *c, const char *s) { send_to(p, c, s, strlen(s)); }
```

## The conversation, written top to bottom

Replace `line_fn on_line` in `struct conn` with:

```c
    int co_state;      // where the session coroutine is suspended (0 = not started)
    char line[MAX_IN]; // the coroutine's "locals" live here, not on the C stack
    int in_room;
```

Delete `on_name` and `on_chat`. In their place:

```c
// The whole conversation, top to bottom, as if reads were blocking.
static int session(int p, struct conn *c) {
    char msg[MAX_IN + 64]; // fine: it's never used across an await
    CO_BEGIN(c->co_state);

    do {
        send_str(p, c, "name? ");
        CO_AWAIT(c->co_state, next_line(c, c->line));
    } while (c->line[0] == '\0');

    snprintf(c->name, sizeof c->name, "%.31s", c->line);
    c->in_room = 1;
    snprintf(msg, sizeof msg, "* %s joined\n", c->name);
    broadcast(p, c, msg);
    send_str(p, c, "welcome!\n");

    for (;;) {
        CO_AWAIT(c->co_state, next_line(c, c->line));
        if (strcmp(c->line, "/quit") == 0) break;
        if (strncmp(c->line, "/nick ", 6) == 0) {
            snprintf(msg, sizeof msg, "* %s is now %s\n", c->name, c->line + 6);
            snprintf(c->name, sizeof c->name, "%.31s", c->line + 6);
            broadcast(p, NULL, msg);
        } else {
            snprintf(msg, sizeof msg, "%s: %s\n", c->name, c->line);
            broadcast(p, c, msg);
        }
    }

    send_str(p, c, "bye!\n");
    CO_END(c->co_state);
}
```

Read it out loud: ask for a name until we get a non-empty one, announce the join, then relay lines until `/quit`. It's the blocking version, almost line for line. And `/quit` was trivial to add, where the callback version would have needed a third state.

`conn_close` and `broadcast` check `c->in_room` where they used to compare `on_line` with `on_name`.

## Driving it from the loop

The coroutine needs resuming whenever new input might complete a line. In `conn_read`, replace the whole line-splitting loop with:

```c
    if (session(p, c) == CO_DONE) { // resume the coroutine: it runs to its next await
        if (!c->closed) conn_close(p, c);
        return;
    }
    if (c->closed) return;
```

The listener starts each coroutine right after `conn_new`, which runs it up to its first await (sending `name? `):

```c
        session(p, c); // runs until its first await: sends "name? "
```

Notice what happened to the `for` loop over lines. When a read brings in three lines, one call to `session()` relays all three: each `CO_AWAIT` finds its condition already true and continues without returning. It only suspends when the buffer runs dry.

## What the compiler sees

Run the preprocessor (`clang -E server.c`) and look at `session`. The first await becomes:

```c
    switch (c->co_state) { case 0:;
    do {
        send_str(p, c, "name? ");
        do { c->co_state = 217; __attribute__((fallthrough)); case 217:
             if (!(next_line(c, c->line))) return 0; } while (0);
    } while (c->line[0] == '\0');
```

A label per suspension point, a saved integer saying which one is next, and fields for the values that must survive. Here's roughly what the Kotlin compiler generates for a `suspend fun`, simplified:

```kotlin
// suspend fun session() { send("name? "); val name = readLine(); ... }
// compiles to roughly:
fun session(cont: Continuation<Unit>): Any? {
    val sm = cont as? SessionStateMachine ?: SessionStateMachine(cont)
    when (sm.label) {
        0 -> {
            send("name? ")
            sm.label = 1
            if (readLine(sm) == COROUTINE_SUSPENDED) return COROUTINE_SUSPENDED
        }
        1 -> {
            val name = sm.result as String
            // ...
        }
    }
}
```

Same machine. `sm.label` is our `co_state`, the state machine object's fields are our `c->line`, and `COROUTINE_SUSPENDED` is our `return CO_WAITING`. C# `async` methods, JavaScript generators and Rust `async fn` all compile to this shape. Rust's version is a pure state-machine `enum` with no heap allocation per suspension, which is why Rust futures are called "zero-cost".

## Try it

```text
$ nc localhost 9000
name? carol
welcome!
hi
/quit
bye!
```

The 50-clients test from chapter 8 still gives 50 joins, 50 departures and a clean AddressSanitizer run, on both macOS and Linux.

## The rules, and why languages exist

Our macros come with rules the compiler can't enforce:

1. **Local variables don't survive an await.** The function returns at every suspension, so its stack frame is gone. Anything needed after an await must live in the struct, which is why `line` is a field. `msg` is fine as a local only because it's never used across an await. A coroutine-aware compiler does this analysis for you and moves exactly the right variables into the state machine.
2. **You can only await in the coroutine itself, not in functions it calls.** `next_line` can't suspend; only `session` can. To await inside a helper, the helper must be a coroutine too, and its caller must await it. That's the **function coloring** problem: `suspend` and `async` spread up the call stack.
3. **No `switch` around an await**, since our `case` labels would land in the wrong switch.

Stackful coroutines avoid rules 1 and 2 by not rewriting anything. Each task gets its own stack, and suspending means saving the CPU registers and switching the stack pointer to another task's stack (`swapcontext` in C, a few lines of assembly in Go's runtime). Locals survive because the stack survives, and any function at any depth can block. That's Go's goroutines and Java's virtual threads: you write ordinary blocking code, and the runtime parks the whole stack in the poller we've been building all along. The cost is memory per task (Go starts goroutine stacks at a few kilobytes and grows them) and a runtime that has to manage those stacks.

Both designs end up in the same place: a loop, sleeping in `epoll_wait` or `kevent`, holding a table from "what am I waiting for" to "what do I resume". You've now built every piece of it.
