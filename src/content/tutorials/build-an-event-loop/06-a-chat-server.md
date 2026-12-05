---
title: A chat server
order: 6
---

An echo server only ever talks to the client in front of it. A **chat server** is where an event loop starts to earn its keep: a line from one client has to reach every other client, each with its own speed, buffer and state, all from one thread.

```text
            ┌──────── one thread, one kqueue ────────┐
 alice ───▶ │ read line ─▶ broadcast ─▶ out buffers  │ ───▶ bob
            │                              │         │ ───▶ carol
            │                              └───────▶ │ ───▶ dave (slow: buffer grows)
            └────────────────────────────────────────┘
```

Three new problems show up:

1. **Framing.** TCP is a byte stream, not a message stream. One `read()` can return half a line, or three lines and a bit.
2. **Fan-out.** One incoming line becomes N outgoing writes, into N buffers.
3. **Slow readers.** Last chapter we paused reading from a client whose output piled up. Here the output comes from *other* clients. We can't pause alice because dave is slow.

## State per connection

Extend `struct conn` with an input buffer and a name, and swap the water marks for two limits:

```c
#define MAX_FDS 1024
#define MAX_OUT (1024 * 1024) // a client this far behind gets disconnected
#define MAX_IN  4096          // longest line we accept

struct conn {
    int fd;
    char *out;       // bytes waiting to be sent
    size_t out_len;  // bytes in out
    size_t out_cap;  // allocated size of out
    size_t out_off;  // how many of them were already sent
    int writing;     // EVFILT_WRITE enabled?
    char in[MAX_IN]; // bytes received but not yet a full line
    size_t in_len;
    char name[32];
};
```

The `reading` flag is gone; so is the backpressure block at the end of `flush`. Delete it. Give everyone a default name in `conn_new`, after `c->fd = fd;`:

```c
    snprintf(c->name, sizeof c->name, "user%d", fd);
```

## Sending to one client, and to everyone

```c
// Queue a message for one client. A client that can't keep up is dropped:
// pausing everyone else's reads because of one slow reader isn't an option.
static int send_to(int kq, struct conn *c, const char *msg, size_t n) {
    if (pending(c) + n > MAX_OUT) {
        printf("fd=%d is too slow (%zu bytes queued), disconnecting\n", c->fd, pending(c));
        conn_close(kq, c);
        return -1;
    }
    out_append(c, msg, n);
    return flush(kq, c);
}

// Send msg to every connected client except `from` (NULL = everyone).
static void broadcast(int kq, struct conn *from, const char *msg) {
    size_t n = strlen(msg);
    for (int fd = 0; fd < MAX_FDS; fd++) {
        if (conns[fd] && conns[fd] != from) send_to(kq, conns[fd], msg, n);
    }
}
```

Disconnecting slow consumers is the standard answer for fan-out. IRC servers call it "SendQ exceeded", Kafka and Redis have output buffer limits for the same reason. The alternatives are worse: unlimited buffering (one stuck client eats all your memory) or dropping messages silently.

Looping over all `MAX_FDS` slots is fine at 1024. A real server keeps a list of connected clients instead.

## Announcing departures

Clients now leave for many reasons: they disconnect, a write fails, they're too slow (and later, they go idle). Everyone should hear about each departure exactly once, so the announcement belongs in `conn_close` itself. It needs the kqueue now, so it gets a `kq` parameter; update its callers (`flush` and the read handler) to pass it:

```c
static void broadcast(int kq, struct conn *from, const char *msg);

// Every way a client can go (EOF, a write error, too slow, idle) ends here,
// so everyone hears about it exactly once.
static void conn_close(int kq, struct conn *c) {
    char msg[64];
    snprintf(msg, sizeof msg, "* %s left\n", c->name);
    printf("client gone: fd=%d\n", c->fd);
    conns[c->fd] = NULL; // first, so the broadcast below skips us
    close(c->fd);        // also removes both filters from the kqueue
    free(c->out);
    free(c);
    broadcast(kq, NULL, msg);
}
```

My first version announced "left" only in the read handler, when `read()` returned 0. Then a test client that closed abruptly got dropped by a failed `write()` inside someone else's broadcast, and nobody was told. Putting the message at the single exit point fixes every path at once.

Note what this does: `broadcast` can call `send_to`, which can call `conn_close` on *another* slow client, which broadcasts again. It terminates because each closed client is removed from `conns` before its own broadcast.

## Framing: splitting the stream into lines

The read handler now collects bytes in `c->in` and hands over each complete line:

```c
static void handle_read(int kq, struct conn *c) {
    ssize_t n = read(c->fd, c->in + c->in_len, sizeof c->in - c->in_len);
    if (n == 0 || (n < 0 && errno != EAGAIN)) {
        conn_close(kq, c);
        return;
    }
    if (n < 0) return;
    c->in_len += n;

    // Hand every complete line to handle_line, keep the incomplete rest.
    char *start = c->in, *nl;
    while ((nl = memchr(start, '\n', c->in + c->in_len - start)) != NULL) {
        *nl = '\0';
        if (nl > start && nl[-1] == '\r') nl[-1] = '\0'; // telnet sends \r\n
        int fd = c->fd;
        handle_line(kq, c, start);
        if (conns[fd] != c) return; // handle_line may have closed us
        start = nl + 1;
    }
    c->in_len -= start - c->in;
    memmove(c->in, start, c->in_len);

    if (c->in_len == sizeof c->in) { // a "line" that never ends
        if (send_to(kq, c, "line too long\n", 14) == 0) conn_close(kq, c);
    }
}
```

```text
 read #1:  "hi al"             → in: "hi al"            no newline: wait
 read #2:  "ice\nhow are"      → line "hi alice"        handled
                               → in: "how are"          kept for next time
```

The `MAX_IN` check stops a client from sending an endless line to make us buffer forever. Every buffer an untrusted peer can fill needs a limit.

## What a line does

```c
static void handle_line(int kq, struct conn *c, char *line) {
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
```

And `handle_accept` greets the room after `conn_new`:

```c
        struct conn *c = conn_new(kq, cfd);
        printf("client connected: fd=%d\n", cfd);

        char msg[64];
        snprintf(msg, sizeof msg, "* %s joined\n", c->name);
        broadcast(kq, c, msg);
```

## The bug that kills the server

At this point my test went like this: three clients chat, a slow client gets disconnected, then the test script exits and closes its sockets. The server died silently. Its exit status was **141**.

141 is 128 + 13, and signal 13 is `SIGPIPE`. Writing to a socket whose other end has gone away sends the process `SIGPIPE`, and the default action is to *terminate*. Here, one client's departure was broadcast to another client that had also just closed. One `write()` to it, and the whole server is gone.

This default exists for shell pipelines (`yes | head` stops `yes` that way), and it's wrong for every network server. Ignore the signal at the top of `main`, and `write()` returns `-1` with `errno == EPIPE` instead, which `flush` already handles:

```c
#include <signal.h>
```

```c
int main(void) {
    signal(SIGPIPE, SIG_IGN); // write() to a closed socket returns EPIPE instead of killing us
```

(Alternatives: `MSG_NOSIGNAL` per `send()` call on Linux, or the `SO_NOSIGPIPE` socket option on macOS.) Every event loop library does one of these for you. Now you know why.

## Try it

Open three `nc` sessions:

```text
alice's terminal                bob's terminal                  carol's terminal
────────────────                ──────────────                  ────────────────
* user6 joined
* user7 joined
hello everyone                  user5: hello everyone           user5: hello everyone
                                /nick bob
* user6 is now bob              * user6 is now bob              * user6 is now bob
bob: hi alice                   hi alice                        bob: hi alice
```

To see the slow-client rule, connect a client that never reads and flood the room. With a 1 KB line sent 3,000 times, the server log shows:

```text
client connected: fd=8
fd=8 is too slow (1048180 bytes queued), disconnecting
client gone: fd=8
```

and everyone else sees `* user8 left` and keeps chatting. One thread, many clients, and no client can hurt the others.

Next problem: a client that connects and then says nothing, forever.
