---
title: Callbacks and continuations
order: 8
---

Look at the loop we have now. For every event it asks: is this the listener? If not, look the fd up in `conns[]`. Is it a read or a write? Every new kind of fd (a timer, a pipe, an outgoing connection to a database) would add another branch.

Real event loops don't do that. They attach a **"what to do next"** to each registration, and the loop just calls it. kqueue has had a slot for that from the start: `udata`, the pointer we've been passing as `NULL`. The kernel stores it with the registration and hands it back with every event.

This chapter uses it twice: first to dispatch events without lookups, then to give each connection a resumable conversation. That second step is the idea at the heart of every async runtime.

## A handler in front of everything

Every object we register will start with the same struct:

```c
// Every object registered with the kqueue starts with a handler, and its
// address goes into the event's udata. The loop just calls on_event.
struct handler {
    void (*on_event)(struct handler *self, int kq, struct kevent *ev);
};
```

`struct conn` gets one as its **first** member:

```c
struct conn {
    struct handler h; // must be first: a struct conn * is also a struct handler *
    int fd;
    int closed;       // closed, waiting to be freed after this batch of events
    ...
};
```

C guarantees that a pointer to a struct also points to its first member, so a `struct conn *` can be passed around as a `struct handler *` and cast back. That's how C does inheritance; libuv's `uv_handle_t` and the Linux kernel use the same trick everywhere.

`watch` now takes the udata:

```c
static void watch(int kq, int fd, int filter, int flags, void *udata) {
    struct kevent ev;
    EV_SET(&ev, fd, filter, flags, 0, 0, udata);
    if (kevent(kq, &ev, 1, NULL, 0, NULL) < 0) die("kevent");
}
```

In `conn_new`, set the handler and register the connection itself as udata:

```c
    c->h.on_event = conn_on_event;
    ...
    watch(kq, fd, EVFILT_READ, EV_ADD, c);
    watch(kq, fd, EVFILT_WRITE, EV_ADD | EV_DISABLE, c);
```

(and pass `c` in the `watch` call inside `flush` too). The listener becomes an object with a handler of its own:

```c
struct listener {
    struct handler h;
    int fd;
};
```

And the loop body shrinks to this:

```c
        for (int i = 0; i < n; i++) {
            struct handler *h = events[i].udata;
            h->on_event(h, kq, &events[i]); // no fd lookup, no if/else on type
        }
```

```text
 kevent() returns:   { ident: 7, filter: READ, udata: 0x6000_1234 }
                                                       │
                                                       ▼
                                       struct conn @ 0x6000_1234
                                       ┌─────────────────────────┐
                                       │ h.on_event = conn_on_ev │ ──▶ called
                                       │ fd = 7, out, in, name.. │
                                       └─────────────────────────┘
```

That's the whole design of libuv, Netty's channel pipeline, Java NIO's `SelectionKey.attachment()` and epoll's `data.ptr`: the kernel event carries a pointer to *your* object, and your object knows what to do.

## The dangling udata problem

Pointers bring a new danger. One `kevent()` batch can contain several events for the same connection: say a write event and then a read event. If handling the first closes and frees the connection, the second event's `udata` points at freed memory. Before, the `conns[fd] == NULL` check caught that. Worse, if `accept()` reused fd 7 for a new client in the same batch, an fd lookup would hand the old event to the *new* client.

The fix every event loop uses: **close now, free later.**

```c
static struct conn *graveyard; // closed connections, freed after each batch
```

`conn_close` closes the fd and marks the connection, but only parks it:

```c
static void broadcast(int kq, struct conn *from, const char *msg);

// Close now, free later: events for this fd may still be waiting in the
// current batch, and their udata points at c.
static void conn_close(int kq, struct conn *c) {
    if (c->closed) return;
    printf("client gone: fd=%d\n", c->fd);
    c->closed = 1;
    conns[c->fd] = NULL;
    close(c->fd);
    c->next_dead = graveyard; // freed by reap() once this batch is done
    graveyard = c;

    if (c->on_line != on_name) { // only announce clients that were in the room
        char msg[64];
        snprintf(msg, sizeof msg, "* %s left\n", c->name);
        broadcast(kq, NULL, msg);
    }
}

static void reap(void) {
    while (graveyard) {
        struct conn *c = graveyard;
        graveyard = c->next_dead;
        free(c->out);
        free(c);
    }
}
```

Add `struct conn *next_dead;` to the struct, call `reap()` at the end of each loop iteration (after `expire_idle`), and have the event handler ignore closed connections:

```c
static void conn_on_event(struct handler *self, int kq, struct kevent *ev) {
    struct conn *c = (struct conn *)self;
    if (c->closed) return; // an event that was already queued when we closed
    if (ev->filter == EVFILT_READ) conn_read(kq, c);
    else if (ev->filter == EVFILT_WRITE) flush(kq, c);
}
```

`send_to` gets the same guard as its first line, `if (c->closed) return -1;`, since a broadcast can reach a connection closed earlier in the batch. libuv's `uv_close()` does exactly this: the handle is closed immediately, and its close callback (where you free it) runs on a later loop iteration.

The listener's handler is the old `handle_accept`, with one change at the end: it greets each new client.

```c
static void listener_on_event(struct handler *self, int kq, struct kevent *ev) {
    (void)ev;
    struct listener *l = (struct listener *)self;
    for (;;) {
        int cfd = accept(l->fd, NULL, NULL);
        if (cfd < 0) {
            if (errno != EAGAIN && errno != EWOULDBLOCK) perror("accept");
            return;
        }
        if (cfd >= MAX_FDS) { close(cfd); continue; }
        set_nonblocking(cfd);
        struct conn *c = conn_new(kq, cfd);
        printf("client connected: fd=%d\n", cfd);
        send_to(kq, c, "name? ", 6);
    }
}
```

In `main`, the listener is just another handler:

```c
    struct listener l = {.h.on_event = listener_on_event, .fd = listen_on(9000)};
    set_nonblocking(l.fd);
    watch(kq, l.fd, EVFILT_READ, EV_ADD, &l);
```

## A conversation with steps

Now the interesting part. Let's make the chat ask for a name before letting someone in:

```text
 server: name?
 client: (empty line)
 server: name?
 client: alice
 server: welcome!          and the room sees "* alice joined"
 client: hi                the room sees "alice: hi"
```

In a thread-per-client server you'd write that top to bottom:

```c
// what we'd like to write (blocking style)
send("name? ");
name = read_line();
send("welcome!\n");
for (;;) broadcast(read_line());
```

We can't: `read_line()` would block the only thread. Each line arrives in a separate event, maybe seconds apart. So between events, each connection has to **remember where it is in the conversation**. Store that as a function pointer, "what to do with the next line":

```c
struct conn;
typedef void (*line_fn)(int kq, struct conn *c, char *line);
```

```c
    line_fn on_line;  // what to do with the next line: the continuation
```

`conn_new` starts every connection at the first step:

```c
    c->on_line = on_name; // the first line a client sends is its name
```

Each step does its work and then decides what the *next* step is:

```c
static void on_chat(int kq, struct conn *c, char *line) {
    char msg[MAX_IN + 64];
    if (strncmp(line, "/nick ", 6) == 0) {
        snprintf(msg, sizeof msg, "* %s is now %s\n", c->name, line + 6);
        snprintf(c->name, sizeof c->name, "%.31s", line + 6);
        broadcast(kq, NULL, msg);
        return;
    }
    snprintf(msg, sizeof msg, "%s: %s\n", c->name, line);
    broadcast(kq, c, msg);
}

static void on_name(int kq, struct conn *c, char *line) {
    if (line[0] == '\0') {
        send_to(kq, c, "name? ", 6);
        return; // stay in this state
    }
    snprintf(c->name, sizeof c->name, "%.31s", line);
    c->on_line = on_chat; // next step: chatting

    char msg[64];
    snprintf(msg, sizeof msg, "* %s joined\n", c->name);
    broadcast(kq, c, msg);
    send_to(kq, c, "welcome!\n", 9);
}
```

`on_name` needs a forward declaration above `conn_new`, since `conn_new` and `conn_close` refer to it. Clients that haven't picked a name aren't in the room yet, so `broadcast` skips them:

```c
// Only clients that have picked a name are in the room.
static void broadcast(int kq, struct conn *from, const char *msg) {
    size_t n = strlen(msg);
    for (int fd = 0; fd < MAX_FDS; fd++) {
        struct conn *c = conns[fd];
        if (c && c != from && c->on_line != on_name) send_to(kq, c, msg, n);
    }
}
```

The read handler, renamed `conn_read`, calls whatever step is current instead of `handle_line`:

```c
        c->on_line(kq, c, start); // resume the conversation where it left off
        if (c->closed) return;
```

## This is a continuation

Step back and look at what `on_line` is. A connection is waiting for input. When input arrives, the loop calls the function stored in the connection, and that function picks up where the conversation left off and decides what to wait for next.

That's a **continuation**: "the rest of the computation, to run when the thing I'm waiting for happens". Now reread the Kotlin pseudocode from chapter 1:

```text
 chapter 1, Kotlin runtime                 this chapter, C
 ─────────────────────────                 ───────────────
 waiters[fd] = cont                        udata = conn, conn->on_line = on_name
 epoll.wait() returns fd                   kevent() returns { udata: conn }
 cont.resume(Unit)                         conn->h.on_event(...) → conn->on_line(line)
 Continuation = state machine + label      conn = its state + which function is next
```

Same shape. The difference is who writes the state machine. We split the conversation into `on_name` and `on_chat` by hand, and carried state between them in the struct. The Kotlin compiler does that split for you at every `suspend` call, Go and Loom avoid it by saving the whole stack. With three steps it's fine. With twenty, or with loops and error handling between the waits, hand-written callbacks become the "callback hell" that `async`/`await` was invented to fix. Chapter 12 builds the compiler's version, by hand.

## Try it

```text
$ nc localhost 9000
name?                      ← press Enter without a name
name?
alice
welcome!
* bob joined
bob: hi alice
```

To check the deferred free really matters, compile with AddressSanitizer and have 50 clients connect, send a name and disconnect at once:

```bash
clang -Wall -Wextra -g -fsanitize=address server.c -o server && ./server
```

The room sees `* x joined` and `* x left` fifty times, and ASan reports nothing. Free connections directly in `conn_close` instead, and the same test crashes with `ERROR: AddressSanitizer: heap-use-after-free` every time: something still touches a connection after it was freed, a queued event or the code that called `conn_close`.

The server is feature-complete. It's also macOS-only. Next, we make it run on Linux.
