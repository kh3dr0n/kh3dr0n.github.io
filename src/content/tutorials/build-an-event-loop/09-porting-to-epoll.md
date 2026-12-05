---
title: Porting to epoll
order: 9
---

Everything so far runs on macOS and the BSDs. Most servers run Linux, where the API is **epoll**. The concepts are identical; the calls differ just enough to be annoying. Rather than keep two copies of the server, we'll do what libuv, Netty, Tokio's mio and Go's runtime all do: put a small **poller** interface between the server and the kernel, with one implementation per OS.

```text
                 server.c  (handlers, buffers, chat, timers)
                     │  poller_add / poller_set / poller_wait
          ┌──────────┴──────────┐
     poller.c (macOS)      poller.c (Linux)
       kqueue / kevent       epoll_ctl / epoll_wait
```

## A Linux to test on

The easiest way to get one on a Mac is a Docker container (OrbStack, Colima or Docker Desktop all work). From the directory with your code:

```bash
docker run --rm -it -v "$PWD":/src -w /src -p 9000:9000 gcc:14 bash
```

That drops you into a shell with gcc, your files mounted at `/src`, and port 9000 forwarded, so `nc localhost 9000` on the Mac reaches the server inside. A VM or a Linux box in your home lab works just as well.

## First, the echo server in epoll

Before abstracting anything, it's worth writing chapter 4's echo server directly against epoll once. Create `echo_epoll.c`. The helpers (`die`, `listen_on`, `set_nonblocking`) are unchanged; add `#include <sys/epoll.h>` instead of `<sys/event.h>`.

```c
static void handle_accept(int ep, int lfd) {
    for (;;) {
        int cfd = accept(lfd, NULL, NULL);
        if (cfd < 0) {
            if (errno == EAGAIN || errno == EWOULDBLOCK) return;
            perror("accept"); return;
        }
        set_nonblocking(cfd);
        struct epoll_event ev = {.events = CLIENT_EVENTS, .data.fd = cfd};
        if (epoll_ctl(ep, EPOLL_CTL_ADD, cfd, &ev) < 0) die("epoll_ctl add client");
        printf("client connected: fd=%d\n", cfd);
    }
}

static void handle_client(int fd) {
    printf("fd=%d readable\n", fd); // no byte count: epoll doesn't give one
    char buf[BUF_SIZE];
    ssize_t n = read(fd, buf, sizeof buf);
    if (n > 0) {
        write(fd, buf, n);
    } else if (n == 0 || (n < 0 && errno != EAGAIN)) {
        printf("client gone: fd=%d\n", fd);
        close(fd);
    }
}

int main(void) {
    setvbuf(stdout, NULL, _IOLBF, 0);
    int lfd = listen_on(9000);
    set_nonblocking(lfd);

    int ep = epoll_create1(0);
    if (ep < 0) die("epoll_create1");

    struct epoll_event ev = {.events = EPOLLIN, .data.fd = lfd};
    if (epoll_ctl(ep, EPOLL_CTL_ADD, lfd, &ev) < 0) die("epoll_ctl add lfd");
    printf("listening on :9000\n");

    struct epoll_event events[64];
    for (;;) {
        int n = epoll_wait(ep, events, 64, -1); // -1 = wait forever
        if (n < 0) { if (errno == EINTR) continue; die("epoll_wait"); }

        for (int i = 0; i < n; i++) {
            int fd = events[i].data.fd;
            if (fd == lfd) handle_accept(ep, lfd);
            else handle_client(fd);
        }
    }
}
```

With two knobs at the top, so we can rerun chapter 4's experiment:

```c
#ifndef BUF_SIZE
#define BUF_SIZE 4096
#endif
#ifndef CLIENT_EVENTS
#define CLIENT_EVENTS EPOLLIN // try EPOLLIN | EPOLLET
#endif
```

`setvbuf(stdout, NULL, _IOLBF, 0)` makes `printf` output appear line by line even when stdout isn't a terminal, which helps once you start redirecting logs to files.

### Level- and edge-triggered, again

```bash
gcc -Wall -Wextra echo_epoll.c -o echo && ./echo
gcc -Wall -Wextra -DBUF_SIZE=4 echo_epoll.c -o echo && ./echo
gcc -Wall -Wextra -DBUF_SIZE=4 '-DCLIENT_EVENTS=EPOLLIN|EPOLLET' echo_epoll.c -o echo && ./echo
```

Type `hello world` into each, then `!`:

| Build | Echo of `hello world` | After typing `!` |
|---|---|---|
| 4096-byte buffer | `hello world` | `!` |
| 4-byte buffer, level-triggered | `hello world` (four `readable` events) | `!` |
| 4-byte buffer, `EPOLLET` | `hell` | `o wo` |

Identical to kqueue's `EV_CLEAR`. Edge-triggered epoll is popular for performance (Nginx uses it), and it's only correct if every handler drains its fd until `EAGAIN`.

## The poller interface

Now the abstraction. It needs four operations, and it should hand back the same `udata` pointer as chapter 8. Create `poller.h`:

```c
// poller.h: "tell me when these fds are ready", on top of kqueue or epoll.
#ifndef POLLER_H
#define POLLER_H

struct pevent {
    void *udata;   // what you passed to poller_add
    int readable;  // includes EOF and errors: read() will tell you which
    int writable;
};

int  poller_create(void);
void poller_add(int p, int fd, void *udata);                       // watch for reads
void poller_set(int p, int fd, void *udata, int read, int write);  // change interest
int  poller_wait(int p, struct pevent *out, int max, int timeout_ms); // -1 = forever

#endif
```

`readable` deliberately covers errors and hang-ups too. Our handlers already treat "read returned 0 or -1" as the end of a connection, so they don't need a separate flag for it.

## Two implementations, one file

Create `poller.c`. It starts with:

```c
#include "poller.h"
#include <stdio.h>
#include <stdlib.h>
#include <errno.h>

static void fail(const char *msg) { perror(msg); exit(1); }

#ifdef __linux__
```

### epoll

```c
// ---- epoll ---------------------------------------------------------------
#include <sys/epoll.h>

int poller_create(void) {
    int ep = epoll_create1(0);
    if (ep < 0) fail("epoll_create1");
    return ep;
}

void poller_add(int ep, int fd, void *udata) {
    struct epoll_event ev = {.events = EPOLLIN, .data.ptr = udata};
    if (epoll_ctl(ep, EPOLL_CTL_ADD, fd, &ev) < 0) fail("epoll_ctl add");
}

// epoll keeps one interest mask per fd: always send the whole thing.
void poller_set(int ep, int fd, void *udata, int read, int write) {
    struct epoll_event ev = {.data.ptr = udata};
    if (read) ev.events |= EPOLLIN;
    if (write) ev.events |= EPOLLOUT;
    if (epoll_ctl(ep, EPOLL_CTL_MOD, fd, &ev) < 0) fail("epoll_ctl mod");
}

int poller_wait(int ep, struct pevent *out, int max, int timeout_ms) {
    struct epoll_event evs[64];
    if (max > 64) max = 64;
    int n = epoll_wait(ep, evs, max, timeout_ms);
    if (n < 0) {
        if (errno == EINTR) return 0;
        fail("epoll_wait");
    }
    for (int i = 0; i < n; i++) {
        out[i].udata = evs[i].data.ptr;
        // EPOLLHUP and EPOLLERR are reported even if you didn't ask for them.
        out[i].readable = (evs[i].events & (EPOLLIN | EPOLLHUP | EPOLLERR)) != 0;
        out[i].writable = (evs[i].events & EPOLLOUT) != 0;
    }
    return n;
}
```

The awkward part of epoll is that an fd has **one** interest mask. To turn writes on you must send the complete new mask, reads included, with `EPOLL_CTL_MOD`. That's why `poller_set` takes both flags.

Also note `EPOLLHUP` and `EPOLLERR`: epoll reports them whether you asked or not, and even with reads disabled. We fold them into `readable`, so the next `read()` discovers the problem.

### kqueue

```c
#else
// ---- kqueue --------------------------------------------------------------
#include <sys/event.h>
#include <time.h>

int poller_create(void) {
    int kq = kqueue();
    if (kq < 0) fail("kqueue");
    return kq;
}

void poller_add(int kq, int fd, void *udata) {
    struct kevent ch[2];
    EV_SET(&ch[0], fd, EVFILT_READ, EV_ADD, 0, 0, udata);
    EV_SET(&ch[1], fd, EVFILT_WRITE, EV_ADD | EV_DISABLE, 0, 0, udata);
    if (kevent(kq, ch, 2, NULL, 0, NULL) < 0) fail("kevent add");
}

// kqueue has one filter per direction: enable or disable each.
void poller_set(int kq, int fd, void *udata, int read, int write) {
    struct kevent ch[2];
    EV_SET(&ch[0], fd, EVFILT_READ, read ? EV_ENABLE : EV_DISABLE, 0, 0, udata);
    EV_SET(&ch[1], fd, EVFILT_WRITE, write ? EV_ENABLE : EV_DISABLE, 0, 0, udata);
    if (kevent(kq, ch, 2, NULL, 0, NULL) < 0) fail("kevent set");
}

int poller_wait(int kq, struct pevent *out, int max, int timeout_ms) {
    struct kevent evs[64];
    if (max > 64) max = 64;
    struct timespec ts, *tsp = NULL;
    if (timeout_ms >= 0) {
        ts.tv_sec = timeout_ms / 1000;
        ts.tv_nsec = (timeout_ms % 1000) * 1000000L;
        tsp = &ts;
    }
    int n = kevent(kq, NULL, 0, evs, max, tsp);
    if (n < 0) {
        if (errno == EINTR) return 0;
        fail("kevent wait");
    }
    // One kevent per (fd, filter): a socket that is readable and writable
    // shows up twice. That's fine for our handlers.
    for (int i = 0; i < n; i++) {
        out[i].udata = evs[i].udata;
        out[i].readable = evs[i].filter == EVFILT_READ;
        out[i].writable = evs[i].filter == EVFILT_WRITE;
    }
    return n;
}
#endif
```

kqueue has the opposite shape: one registration per (fd, filter), each enabled or disabled on its own. `poller_add` registers both filters at once, write disabled, the trick from chapter 5. One `kevent()` call takes an array of changes, so that's still a single syscall.

| | kqueue | epoll |
|---|---|---|
| interest | one entry per (fd, filter) | one mask per fd |
| changes per syscall | many, batched in `kevent()` | one per `epoll_ctl()` |
| readable *and* writable | two separate events | one event, both bits set |
| timeout | `struct timespec *` | milliseconds |
| bytes available | `data` field | not reported |
| also watches | timers, signals, processes, files | only fds (timers via `timerfd`, signals via `signalfd`) |

## Porting the server

The chat server from chapter 8 changes in a handful of places. Replace `#include <sys/event.h>` with `#include "poller.h"`, delete `watch()`, and then:

The handler signature takes a `struct pevent` instead of a `struct kevent`, and the poller instead of a kqueue (I renamed `kq` to `p` throughout):

```c
struct handler {
    void (*on_event)(struct handler *self, int p, struct pevent *ev);
};
```

`conn_new` registers with one call:

```c
    poller_add(p, fd, c);
```

`flush` sets both directions at once:

```c
        poller_set(p, c->fd, c, 1, want_write);
```

The connection handler checks flags instead of filters. With epoll, one event can be readable *and* writable, so test both:

```c
static void conn_on_event(struct handler *self, int p, struct pevent *ev) {
    struct conn *c = (struct conn *)self;
    if (ev->readable && !c->closed) conn_read(p, c);
    if (ev->writable && !c->closed) flush(p, c); // epoll can report both at once
}
```

And the loop gets simpler, because the poller takes a timeout in milliseconds:

```c
    int p = poller_create();
    ...
    poller_add(p, l.fd, &l);
    ...
    struct pevent events[64];
    for (;;) {
        int timeout = -1; // forever
        long long deadline = next_deadline();
        if (deadline >= 0) {
            long long wait = deadline - now_ms();
            timeout = wait < 0 ? 0 : (int)wait;
        }

        int n = poller_wait(p, events, 64, timeout);
```

## Build and run on both

macOS:

```bash
clang -Wall -Wextra -g server.c poller.c -o server && ./server
```

Linux (in the container):

```bash
gcc -Wall -Wextra -g server.c poller.c -o server && ./server
```

Same source, two kernels. Run the chat from chapter 8 against each: name prompt, joins, nick changes, slow-client disconnect and idle timeouts all behave the same. I ran the 50-clients-at-once test from last chapter under AddressSanitizer on both, with 50 joins, 50 departures and no errors.

Our poller is about 100 lines. libuv's is a few thousand, because it also handles Windows IOCP (completion-based, a different shape entirely), Solaris event ports, file watching, signals, child processes and a thread pool for file IO. But the core you'd find in it is the one you just wrote.

Next, let's put the poller to work on a protocol everyone knows.
