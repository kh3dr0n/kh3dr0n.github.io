---
title: Timers
order: 7
---

A client that connects and never says anything holds a file descriptor, a `struct conn` and a few kilobytes of buffers forever. Do that ten thousand times and the server runs out of fds. Every real server has **timeouts**: idle connections, slow handshakes, keep-alive pings, retries.

In a thread-per-client server you'd set a timeout on the socket and let the thread sleep. Here there's one thread, and it's asleep in `kevent()`. So the question is the same one from chapter 1, with time instead of IO: how does a sleeping event loop wake up at the right moment?

## The kevent timeout

The answer is the last argument of `kevent()`, which has been `NULL` ("wait forever") until now. Pass a timeout, and `kevent()` returns when an fd is ready *or* the time runs out, whichever comes first.

So the loop becomes:

1. Work out when the next timer is due.
2. Sleep in `kevent()` until then, at the latest.
3. Handle whatever IO is ready.
4. Fire every timer whose time has come.

```text
 now                     next deadline (client 5 goes idle)
  │───────── sleep in kevent(timeout = deadline - now) ─────────│
  │        ▲ fd 7 readable: wake early, handle it, recompute    │
                                                     timeout fires: kick client 5
```

This is exactly `epoll.wait(timeout = nextTimerDeadline())` from the pseudocode in chapter 1, and how `delay()` in Kotlin, `setTimeout` in Node and `time.Sleep` in Go work: they don't block anything, they put a deadline into the event loop.

## A clock that doesn't jump

Add `#include <time.h>`, and:

```c
#ifndef IDLE_TIMEOUT_MS
#define IDLE_TIMEOUT_MS (60 * 1000) // disconnect clients silent for a minute
#endif

static long long now_ms(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts); // never jumps when the wall clock changes
    return ts.tv_sec * 1000LL + ts.tv_nsec / 1000000;
}
```

Use `CLOCK_MONOTONIC` for timeouts, never the wall clock (`time()`, `gettimeofday()`, `CLOCK_REALTIME`). The wall clock jumps: NTP corrections, daylight saving, someone changing the date. A monotonic clock only ever moves forward, so "60 seconds from now" stays 60 seconds.

The `#ifndef` lets you override the timeout when compiling, which makes testing bearable.

## Remember activity

Add a field to `struct conn`:

```c
    long long last_active; // now_ms() when we last received anything
```

Set it in `conn_new`, after the name:

```c
    c->last_active = now_ms();
```

And refresh it in `handle_read`, right after `c->in_len += n;`:

```c
    c->last_active = now_ms();
```

## Finding and firing the deadlines

```c
// The earliest moment any client becomes idle, or -1 if there are none.
static long long next_deadline(void) {
    long long best = -1;
    for (int fd = 0; fd < MAX_FDS; fd++) {
        if (!conns[fd]) continue;
        long long d = conns[fd]->last_active + IDLE_TIMEOUT_MS;
        if (best < 0 || d < best) best = d;
    }
    return best;
}

static void expire_idle(int kq) {
    long long now = now_ms();
    for (int fd = 0; fd < MAX_FDS; fd++) {
        struct conn *c = conns[fd];
        if (!c || now < c->last_active + IDLE_TIMEOUT_MS) continue;
        if (send_to(kq, c, "idle for too long, bye\n", 23) == 0) conn_close(kq, c);
    }
}
```

The goodbye is best-effort: if the client's send buffer is full, `conn_close` discards it. `conn_close` already tells the room the client left.

## The loop

Replace the start of the loop body:

```c
        // Sleep until an fd is ready or the next client goes idle.
        struct timespec ts, *timeout = NULL; // NULL = no deadline, wait forever
        long long deadline = next_deadline();
        if (deadline >= 0) {
            long long wait = deadline - now_ms();
            if (wait < 0) wait = 0;
            ts.tv_sec = wait / 1000;
            ts.tv_nsec = (wait % 1000) * 1000000;
            timeout = &ts;
        }

        int n = kevent(kq, NULL, 0, events, 64, timeout);
```

And after the `for` loop over events, still inside the outer loop:

```c
        expire_idle(kq); // n == 0 means the timeout fired, but check every time
```

Why check every time, not only when `kevent()` returns 0? On a busy server, IO events may keep waking the loop before the timeout ever fires, and deadlines would slip forever. Checking after every batch keeps timers on time no matter how busy the loop is.

## Try it

Compile with a two-second timeout:

```bash
clang -Wall -Wextra -g -DIDLE_TIMEOUT_MS=2000 server.c -o server && ./server
```

Connect two clients. Leave one silent, and keep typing in the other:

```text
 0.0s A got: * user6 joined
 2.4s A got: idle for too long, bye
 2.4s B got: * user5 left
```

A is kicked, B keeps chatting, and `top` still shows 0% CPU between events: the loop sleeps exactly until the next deadline. (2.4 rather than 2.0 seconds because my test client only checked for messages every half second.)

## Scaling timers

Our `next_deadline` scans every connection on every loop iteration: O(n). With thousands of timers, real event loops use a better structure:

| Structure | Next deadline | Add / cancel | Used by |
|---|---|---|---|
| linear scan | O(n) | O(1) | us |
| min-heap | O(1) | O(log n) | libuv, Go's runtime timers, Java's `ScheduledThreadPoolExecutor` |
| hashed timer wheel | O(1) | O(1) | Netty's `HashedWheelTimer`, the Linux kernel, Kafka |

A **timer wheel** is a circular array of buckets, one per tick (say 100 ms). A timer due in 3 seconds goes into the bucket 30 ticks ahead. Every tick, you fire the current bucket. Idle timeouts are a perfect fit, because they're nearly always reset before they fire, and a wheel makes reset O(1).

The kernel can also do the timing for you. kqueue has `EVFILT_TIMER` (a timer is just another event, with its own `udata`), and Linux has `timerfd_create`, which turns a timer into an fd you add to epoll. They're handy for a few timers; for thousands of per-connection timeouts, one sleeping deadline in user space is cheaper.

Our server now handles IO and time. But the loop has turned into a pile of `if`s: is this fd the listener, is it a client, is it a read or a write. Next we'll give every fd its own handler, and meet the idea at the heart of every async runtime.
