---
title: A kqueue event loop
order: 4
---

The goal of this chapter: one thread, many clients, and 0% CPU while nobody is talking.

**kqueue** is the BSD and macOS API for "tell me when any of these things happens". You create a kernel queue, register the events you're interested in, and then make one call that sleeps until at least one of them fires.

```text
                 ┌──────────── kqueue (lives in the kernel) ────────────┐
 register: ────▶ │ fd 3 (listener): READ   fd 5: READ   fd 6: READ  ... │
                 └───────────────────────────┬──────────────────────────┘
                                             │ kevent() sleeps here until
                                             ▼ something is ready
 your loop:      for each ready event: accept(), or read() + write()
```

## Create the kqueue and register the listener

Add `#include <sys/event.h>`. Then rewrite `main` step by step, starting with this:

```c
int lfd = listen_on(9000);
set_nonblocking(lfd);

int kq = kqueue();
if (kq < 0) die("kqueue");

struct kevent change;
EV_SET(&change, lfd, EVFILT_READ, EV_ADD, 0, 0, NULL);
//            ident  filter      flags   fflags data udata
if (kevent(kq, &change, 1, NULL, 0, NULL) < 0) die("kevent add lfd");
```

A `struct kevent` describes one *(identifier, filter)* pair:

| Field | Here | Meaning |
|---|---|---|
| `ident` | `lfd` | what to watch: for sockets, the fd |
| `filter` | `EVFILT_READ` | which condition: readable. Others: `EVFILT_WRITE`, `EVFILT_TIMER`, `EVFILT_PROC`, `EVFILT_VNODE` (file changes)... |
| `flags` | `EV_ADD` | what to do: add it. Others: `EV_DELETE`, `EV_ENABLE`, `EV_DISABLE`, `EV_CLEAR` |
| `udata` | `NULL` | an opaque pointer the kernel hands back with every event. Keep it in mind: chapter 8 is built on it. |

For a listening socket, "readable" means "a connection is waiting to be accepted".

## The loop

This is the one place the thread sleeps:

```c
struct kevent events[64];
for (;;) {
    int n = kevent(kq, NULL, 0, events, 64, NULL); // NULL timeout = wait forever
    if (n < 0) { if (errno == EINTR) continue; die("kevent wait"); }

    for (int i = 0; i < n; i++) {
        int fd = (int)events[i].ident;
        if (fd == lfd) handle_accept(kq, lfd);
        else handle_client(fd, &events[i]);
    }
}
```

`kevent` does two jobs in one call: the first three arguments submit changes (none here), the next two receive events. It returns how many events it filled in, up to 64. If more are ready, the next call returns them. `EINTR` means a signal interrupted the wait; just wait again.

## Accept everything that's pending

Several clients may be queued behind one event, so loop until `EAGAIN`:

```c
static void handle_accept(int kq, int lfd) {
    for (;;) {
        int cfd = accept(lfd, NULL, NULL);
        if (cfd < 0) {
            if (errno == EAGAIN || errno == EWOULDBLOCK) return; // drained
            perror("accept"); return;
        }
        set_nonblocking(cfd);

        struct kevent ev;
        EV_SET(&ev, cfd, EVFILT_READ, EV_ADD, 0, 0, NULL);
        if (kevent(kq, &ev, 1, NULL, 0, NULL) < 0) die("kevent add client");
        printf("client connected: fd=%d\n", cfd);
    }
}
```

Every client socket is non-blocking too. In an event loop, a single blocking call would freeze every other connection.

## Handle a readable client

```c
static void handle_client(int fd, struct kevent *ev) {
    printf("fd=%d readable, %ld bytes waiting\n", fd, (long)ev->data);

    char buf[4096];
    ssize_t n = read(fd, buf, sizeof buf);
    if (n > 0) {
        write(fd, buf, n); // naive: may write fewer bytes than asked (fixed next chapter)
    } else if (n == 0 || (n < 0 && errno != EAGAIN)) {
        printf("client gone: fd=%d\n", fd);
        close(fd); // closing an fd removes it from the kqueue automatically
    }
}
```

The `handle_*` functions need to come before `main` in the file (or be declared above it).

## Experiments

Open three or four `nc` sessions. They all echo at the same time, from one thread:

```text
listening on :9000
client connected: fd=5
client connected: fd=6
client connected: fd=7
fd=5 readable, 13 bytes waiting
fd=6 readable, 13 bytes waiting
fd=7 readable, 13 bytes waiting
fd=6 readable, 0 bytes waiting
client gone: fd=6
```

- **Watch `top`.** CPU is at 0% while idle: the thread is asleep inside `kevent()`. Compare that with the 100% of last chapter's busy loop.
- **`ev->data` tells you how many bytes are waiting.** kqueue gives you that for free; epoll doesn't.
- **A closed client shows up as readable with 0 bytes.** End-of-file is a read event: `read()` returns 0. (kqueue also sets `EV_EOF` in `flags`.)
- The first client is fd 5, not 4: fd 4 is the kqueue itself. Everything is a file descriptor.

## The same code in epoll

You'll port to Linux in chapter 9, but here's the mapping so you can read epoll code already:

| kqueue | epoll |
|---|---|
| `kqueue()` | `epoll_create1(0)` |
| `EV_SET(&ev, fd, EVFILT_READ, EV_ADD, 0, 0, NULL);`<br>`kevent(kq, &ev, 1, NULL, 0, NULL)` | `struct epoll_event ev = {.events = EPOLLIN, .data.fd = fd};`<br>`epoll_ctl(ep, EPOLL_CTL_ADD, fd, &ev)` |
| `kevent(kq, NULL, 0, events, 64, NULL)` | `epoll_wait(ep, events, 64, -1)` |
| `events[i].ident` | `events[i].data.fd` |
| `udata` pointer | `data.ptr` (a union with `fd`) |
| `EV_EOF` in `flags` | `EPOLLHUP` / `EPOLLRDHUP` |

One design difference: kqueue uses a single call to both register changes and wait for events, and can batch many changes into one syscall. epoll splits that into `epoll_ctl` (one call per change) and `epoll_wait`.

## Two questions

Before reading on, think about these:

1. In `handle_client`, what happens if a client sends data much faster than it reads its echoes, so the socket's send buffer fills up?
2. Why does `handle_accept` loop until `EAGAIN`, while `handle_client` only reads once?

Question 1 is big enough to get the next chapter. Here's question 2.

## Level-triggered and edge-triggered

By default, both kqueue and epoll are **level-triggered**: they report an fd as ready for as long as the condition is *true*, not only when it changes. If you read only part of the waiting data, the next `kevent()` returns that fd again immediately. Nothing gets lost, so neither loop is needed for correctness. Each is a deliberate choice:

- **Draining `accept()` is for efficiency.** In a burst of connections, you take them all in one go instead of paying one `kevent()` round trip each. (`ev->data` even tells you the backlog size.)
- **Reading once per event is for fairness.** A client sending a constant stream would never hit `EAGAIN`. Loop on its reads and it monopolizes the thread while everyone else starves. Reading once per wakeup gives each ready fd a turn. Real event loops use a *read budget* per wakeup; Netty's `maxMessagesPerRead` is one.

**Edge-triggered** mode (`EV_CLEAR` in kqueue, `EPOLLET` in epoll) only notifies you when the state *changes*, from "no data" to "data". Leave bytes unread and you get no further event until new data arrives, so the connection appears to hang. In edge-triggered mode you must drain every fd until `EAGAIN`, and handle fairness yourself, for example by putting a busy fd back on a queue after its budget instead of draining it completely.

```text
 bytes waiting:  12 ─▶ 8 ─▶ 4 ─▶ 0          (read 4 at a time)

 level-triggered: event  event  event  event   fires while data is waiting
 edge-triggered:  event                        fires once, on 0 → 12
```

See it for yourself. In `handle_client`, change the buffer to `char buf[4];` and type `hello world` in `nc`:

```text
fd=5 readable, 12 bytes waiting
fd=5 readable, 8 bytes waiting
fd=5 readable, 4 bytes waiting
```

One event per 4-byte chunk, and the whole line echoes. Now register clients with `EV_ADD | EV_CLEAR` and type `hello world` again. You get back only `hell`. The rest sits in the kernel until you type something else; type `!` and you get the next four bytes, `o wo`. That's the edge-triggered trap.

Put the buffer back to 4096 and the flags back to `EV_ADD` before moving on.
