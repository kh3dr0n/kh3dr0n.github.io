---
title: A blocking echo server
order: 2
---

We'll grow a single program, a TCP server, through the whole tutorial. It starts as the simplest possible **echo server**: whatever a client sends, it sends back. The goal of this first version is to *feel* why one thread with blocking IO can't serve two clients.

## Setup

One file, `server.c`. Compile and run it with:

```bash
clang -Wall -Wextra -g server.c -o server && ./server
```

`gcc` works the same on Linux. In other terminals, connect as many clients as you like with `nc` (netcat), then type lines and press Enter:

```bash
nc localhost 9000
```

## Includes and a helper

Start with the headers and a helper for fatal errors:

```c
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include <errno.h>
#include <sys/socket.h>
#include <netinet/in.h>

static void die(const char *msg) { perror(msg); exit(1); }
```

`perror` prints your message followed by the text for the current `errno`, for example `bind: Address already in use`. Every syscall in this tutorial reports failure by returning `-1` and setting `errno`, so you'll see this pattern a lot.

## A listening socket

Next, a function that creates a socket, binds it to a port and starts listening:

```c
static int listen_on(int port) {
    int fd = socket(AF_INET, SOCK_STREAM, 0);
    if (fd < 0) die("socket");

    int yes = 1; // lets you restart the server without "address in use"
    setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &yes, sizeof yes);

    struct sockaddr_in addr = {0};
    addr.sin_family = AF_INET;
    addr.sin_port = htons(port);
    addr.sin_addr.s_addr = htonl(INADDR_ANY);

    if (bind(fd, (struct sockaddr *)&addr, sizeof addr) < 0) die("bind");
    if (listen(fd, 128) < 0) die("listen");
    return fd;
}
```

A few details worth knowing:

- `AF_INET` + `SOCK_STREAM` means IPv4 TCP.
- `htons` and `htonl` convert numbers to *network byte order* (big-endian). Forget them and you'll be listening on port 10275 instead of 9000.
- `INADDR_ANY` listens on every network interface, not just localhost.
- `128` is the **backlog**: how many finished TCP handshakes the kernel will queue for you before you call `accept()`.
- Without `SO_REUSEADDR`, restarting the server right after stopping it fails with "address in use" for up to a minute, while old connections sit in `TIME_WAIT`.

What comes back is a **file descriptor**, a small integer. On Unix, sockets are files: you `read()` and `write()` them like any other.

## The blocking loop

```c
int main(void) {
    int lfd = listen_on(9000);
    printf("listening on :9000\n");

    for (;;) {
        int cfd = accept(lfd, NULL, NULL); // blocks until a client connects
        if (cfd < 0) die("accept");
        printf("client connected: fd=%d\n", cfd);

        char buf[4096];
        ssize_t n;
        while ((n = read(cfd, buf, sizeof buf)) > 0) // blocks until data arrives
            write(cfd, buf, n);

        printf("client gone: fd=%d\n", cfd);
        close(cfd);
    }
}
```

`accept()` returns a *new* fd for each client; the listening fd keeps listening. `read()` returns the number of bytes read, `0` when the client closed the connection, or `-1` on error.

## Experiment

Run the server and open two `nc` sessions. Type in the first one: it echoes. Type in the second: nothing. The second client only gets its echo after you quit the first one with Ctrl-C.

```text
listening on :9000
client connected: fd=4
                                ← second client connects, nothing printed
client gone: fd=4
client connected: fd=4          ← only now is the second one accepted
```

Why? The only thread is asleep inside `read()` on client 1. That's the kernel wait queue from chapter 1: the thread is parked until client 1 sends something. Client 2's connection completed (the kernel did the handshake and queued it in the backlog), but nobody calls `accept()` for it.

```text
 thread:  accept(c1) ──▶ read(c1) ─ ─ ─ ─ ─ ─ sleeping ─ ─ ─ ─ ─ ─ ─▶ ...
 c2:              connects, waits in the backlog, typing goes nowhere
```

The classic fix is a thread per client. It works, and it's how many servers were written for decades, but it costs a thread (and its stack) per connection. The event loop does the opposite: one thread that never sleeps on any single client. The first step towards it is a socket that refuses to put us to sleep.
