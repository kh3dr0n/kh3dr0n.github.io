---
title: Write buffering and backpressure
order: 5
---

Last chapter's first question: what happens when a client sends faster than it reads its echoes?

## Where the bytes go

Every socket has a kernel **send buffer**, and `write()` only copies bytes into it. The kernel sends them later, as fast as the network and the receiver allow. If the client never reads, its receive window closes, nothing drains, and our send buffer fills up.

```text
 our process         kernel (server side)                kernel (client side)    client
 ───────────         ────────────────────                ────────────────────    ──────
 write() ──copy──▶  [ send buffer ████████ FULL ] ──TCP──▶ [ recv buffer ████ FULL ]   not reading
```

Because the socket is non-blocking, a `write()` into a full buffer misbehaves in one of two ways:

- **Short write:** you ask for 4096 bytes and it returns, say, 1200. The other 2896 are your problem.
- **No room at all:** it returns `-1` with `errno == EAGAIN`.

Chapter 4's code ignores `write()`'s return value, so in both cases echo data is silently dropped.

If the socket were still *blocking*, it would be worse: `write()` would put our only thread to sleep, and every client would freeze because of one slow reader. That's why a blocking call on an event-loop thread (a Netty I/O thread, a coroutine dispatcher, the Node.js main thread) is so harmful.

## Measuring the damage

Here's a test client in Python. It sends 20 MB, but reads nothing for the first second:

```python
import socket, os, threading, time

data = os.urandom(20 * 1024 * 1024)
s = socket.create_connection(("127.0.0.1", 9000))
got = bytearray()

def reader():
    time.sleep(1)  # read nothing for a second
    s.settimeout(2)
    while True:
        try:
            b = s.recv(1 << 20)
        except socket.timeout:
            break
        if not b:
            break
        got.extend(b)

t = threading.Thread(target=reader)
t.start()
s.sendall(data)
t.join()
print(f"sent {len(data)} bytes, got back {len(got)} ({100 * len(got) / len(data):.0f}%)")
```

Against the chapter 4 server:

```text
sent 20971520 bytes, got back 825832 (4%)
```

Ninety-six percent of the echo vanished. (No Python? `cat bigfile | nc localhost 9000 | sleep 1000` shows the same thing: `sleep` never reads its input, so `nc` stops reading the socket. Print the return value of the server's `write()` and watch short writes turn into `-1`.)

## The fix

1. Give each connection an **output buffer**.
2. On a short write or `EAGAIN`, keep the unsent bytes and register `EVFILT_WRITE` (`EPOLLOUT` on Linux): "wake me when there's room in the send buffer".
3. When the writable event fires, send as much as you can.
4. When the buffer is empty, **turn the write interest off again**. A socket with room in its send buffer is writable almost all the time, and notifications are level-triggered. Leave the interest on and the loop wakes up constantly with nothing to do, at 100% CPU.
5. **Backpressure:** if a client's output buffer grows past a limit, stop reading from that client until the buffer drains. Otherwise a client that sends but never reads makes our memory grow without limit. Netty's high and low water marks and `isWritable()` do exactly this.

```text
                pending output
 0 ─────────── LOW (64 KB) ─────────────── HIGH (256 KB) ──────────▶
   reading on      │                            │   reading paused
                   └── resume reads here        └── pause reads here
```

Two thresholds instead of one stop the connection from flapping on and off around a single limit. That's **hysteresis**, the same trick a thermostat uses.

## Per-connection state

Now each client needs memory of its own. Add this above the handlers:

```c
#define MAX_FDS    1024
#define HIGH_WATER (256 * 1024) // stop reading from a client above this
#define LOW_WATER  (64 * 1024)  // resume reading below this

struct conn {
    int fd;
    char *out;       // bytes waiting to be sent
    size_t out_len;  // bytes in out
    size_t out_cap;  // allocated size of out
    size_t out_off;  // how many of them were already sent
    int writing;     // EVFILT_WRITE enabled?
    int reading;     // EVFILT_READ enabled?
};

static struct conn *conns[MAX_FDS]; // indexed by fd
```

The kernel hands back fds as small integers and reuses the lowest free one, so an array indexed by fd is a simple, fast lookup table. We'll replace it with something better in chapter 8.

A small helper keeps the kqueue calls short:

```c
static void watch(int kq, int fd, int filter, int flags) {
    struct kevent ev;
    EV_SET(&ev, fd, filter, flags, 0, 0, NULL);
    if (kevent(kq, &ev, 1, NULL, 0, NULL) < 0) die("kevent");
}
```

Creating and destroying a connection:

```c
static struct conn *conn_new(int kq, int fd) {
    struct conn *c = calloc(1, sizeof *c);
    c->fd = fd;
    c->reading = 1;
    conns[fd] = c;
    watch(kq, fd, EVFILT_READ, EV_ADD);
    watch(kq, fd, EVFILT_WRITE, EV_ADD | EV_DISABLE); // registered, but off
    return c;
}

static void conn_close(struct conn *c) {
    printf("client gone: fd=%d\n", c->fd);
    conns[c->fd] = NULL;
    close(c->fd); // also removes both filters from the kqueue
    free(c->out);
    free(c);
}
```

The write filter is registered once, disabled. After that we only flip it with `EV_ENABLE` and `EV_DISABLE`, which is cheaper than adding and deleting it every time.

## The output buffer

```c
static size_t pending(struct conn *c) { return c->out_len - c->out_off; }

// Queue bytes for sending. They go out in flush().
static void out_append(struct conn *c, const char *data, size_t n) {
    if (c->out_off > 0) { // slide unsent bytes to the front first
        memmove(c->out, c->out + c->out_off, pending(c));
        c->out_len -= c->out_off;
        c->out_off = 0;
    }
    if (c->out_len + n > c->out_cap) {
        c->out_cap = (c->out_len + n) * 2;
        c->out = realloc(c->out, c->out_cap);
    }
    memcpy(c->out + c->out_len, data, n);
    c->out_len += n;
}
```

```text
 out:  [ already sent | pending .............. | free ]
       0          out_off                  out_len  out_cap
```

`out_off` moves forward as the kernel accepts bytes, so a partial write doesn't need to shift memory. We only compact when appending.

## Flush: send, then adjust interest

This function is the heart of the chapter:

```c
// Send as much as the kernel takes, then adjust interest.
// Returns -1 if the connection died (and was closed).
static int flush(int kq, struct conn *c) {
    while (pending(c) > 0) {
        ssize_t w = write(c->fd, c->out + c->out_off, pending(c));
        if (w < 0) {
            if (errno == EAGAIN) break; // send buffer full
            conn_close(c);
            return -1;
        }
        c->out_off += w;
    }
    if (pending(c) == 0) c->out_len = c->out_off = 0;

    // Want EVFILT_WRITE only while something is left to send.
    int want_write = pending(c) > 0;
    if (want_write != c->writing) {
        watch(kq, c->fd, EVFILT_WRITE, want_write ? EV_ENABLE : EV_DISABLE);
        c->writing = want_write;
    }

    // Backpressure: stop reading from a client that doesn't read its echoes.
    if (c->reading && pending(c) > HIGH_WATER) {
        watch(kq, c->fd, EVFILT_READ, EV_DISABLE);
        c->reading = 0;
        printf("fd=%d: %zu bytes queued, pausing reads\n", c->fd, pending(c));
    } else if (!c->reading && pending(c) < LOW_WATER) {
        watch(kq, c->fd, EVFILT_READ, EV_ENABLE);
        c->reading = 1;
        printf("fd=%d: drained to %zu bytes, resuming reads\n", c->fd, pending(c));
    }
    return 0;
}
```

The writing loop keeps calling `write()` until everything is sent or the kernel says `EAGAIN`. Then interest follows state: write interest exactly while bytes are pending, read interest except while too many are.

Pausing reads doesn't drop anything. The client's bytes stay in *our* kernel receive buffer, that fills up, TCP's flow control tells the client to stop, and the client's `write()` blocks or returns `EAGAIN`. The backpressure travels all the way back to the sender, through the kernel, for free.

## The handlers

Accept now creates a `conn`:

```c
static void handle_accept(int kq, int lfd) {
    for (;;) {
        int cfd = accept(lfd, NULL, NULL);
        if (cfd < 0) {
            if (errno != EAGAIN && errno != EWOULDBLOCK) perror("accept");
            return;
        }
        if (cfd >= MAX_FDS) { close(cfd); continue; }
        set_nonblocking(cfd);
        conn_new(kq, cfd);
        printf("client connected: fd=%d\n", cfd);
    }
}
```

Reading appends to the output buffer instead of writing directly:

```c
static void handle_read(int kq, struct conn *c) {
    char buf[4096];
    ssize_t n = read(c->fd, buf, sizeof buf);
    if (n > 0) {
        out_append(c, buf, n);
        flush(kq, c);
    } else if (n == 0 || errno != EAGAIN) {
        conn_close(c);
    }
}
```

The loop now dispatches on the event's **filter**:

```c
    struct kevent events[64];
    for (;;) {
        int n = kevent(kq, NULL, 0, events, 64, NULL);
        if (n < 0) { if (errno == EINTR) continue; die("kevent wait"); }

        for (int i = 0; i < n; i++) {
            int fd = (int)events[i].ident;
            if (fd == lfd) { handle_accept(kq, lfd); continue; }

            struct conn *c = conns[fd];
            if (c == NULL) continue; // closed earlier in this batch
            if (events[i].filter == EVFILT_READ) handle_read(kq, c);
            else if (events[i].filter == EVFILT_WRITE) flush(kq, c);
        }
    }
```

The `c == NULL` check matters. One `kevent()` call can return a read *and* a write event for the same fd. If handling the first closes the connection, the second must not touch the freed `conn`.

## Experiment

Run the 20 MB test again, this time printing the server's memory while the client is stalled:

```text
client stalled after sending 4.6 MB; server RSS 1 MB
echoed back 20971520 bytes, identical: True
```

And the server's log:

```text
client connected: fd=5
fd=5: 262216 bytes queued, pausing reads
fd=5: drained to 0 bytes, resuming reads
client gone: fd=5
```

Every byte came back, and the server never held more than about 256 KB for this client. The 4.6 MB the client managed to send before stalling are sitting in kernel buffers on both sides, which is exactly where flow control wants them.

Our echo server is now correct. Next we make it *useful*: clients talking to each other.
