---
title: Non-blocking sockets
order: 3
---

A blocking `read()` puts the thread to sleep until data arrives. The alternative is to have the kernel answer "nothing yet" immediately and let us decide what to do. That's a **non-blocking** socket.

## O_NONBLOCK

Add `#include <fcntl.h>` and this helper:

```c
static void set_nonblocking(int fd) {
    int flags = fcntl(fd, F_GETFL, 0);
    if (flags < 0 || fcntl(fd, F_SETFL, flags | O_NONBLOCK) < 0) die("fcntl");
}
```

`fcntl` reads the fd's flags, and we write them back with `O_NONBLOCK` added. From then on, any call that would have slept fails instead, with `errno` set to `EAGAIN` (on some systems also spelled `EWOULDBLOCK`; check both).

| Call | Blocking socket, nothing ready | Non-blocking socket, nothing ready |
|---|---|---|
| `accept()` | sleeps until a client connects | returns `-1`, `errno = EAGAIN` |
| `read()` | sleeps until data arrives | returns `-1`, `errno = EAGAIN` |
| `write()` | sleeps until the send buffer has room | writes what fits, or `-1` with `EAGAIN` |

## A throwaway experiment

Replace the body of `main` with this:

```c
int lfd = listen_on(9000);
set_nonblocking(lfd);

long spins = 0;
for (;;) {
    int cfd = accept(lfd, NULL, NULL);
    if (cfd < 0) {
        if (errno == EAGAIN || errno == EWOULDBLOCK) { spins++; continue; }
        die("accept");
    }
    printf("got client after %ld useless accept() calls\n", spins);
    spins = 0;
    close(cfd);
}
```

Run it, open `top` (or Activity Monitor) in another terminal, wait a second, then connect with `nc localhost 9000`:

```text
got client after 5298852 useless accept() calls
```

Over five million system calls in about a second, each one answering "no". The process sits near 100% CPU the whole time, doing nothing useful.

That's the lesson: **non-blocking IO alone just turns sleeping into busy-waiting.** We've traded "stuck on one client" for "burning a core". What we actually need is a way to say to the kernel: here are all my sockets, put me to sleep, and wake me when *any* of them is ready.

```text
 blocking:       sleep on ONE fd       → can't serve two clients
 non-blocking:   never sleep, poll     → 100% CPU
 event loop:     sleep on MANY fds     → wakes only when there's work
```

That's exactly what kqueue (and epoll) do. Delete the experiment and go back to the chapter 2 version of `main`; the next chapter rewrites it.
