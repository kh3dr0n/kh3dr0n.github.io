---
title: A tiny HTTP server
order: 10
---

Chat is a nice demo, but most event loops in the wild serve HTTP. Nginx, Node.js, Netty-based servers and Go's `net/http` are all, at their core, the loop you've built plus an HTTP parser. Let's write a small one on top of our poller and see how fast a single thread can go.

It will:

- answer `GET /` and `GET /stats`, and 404 everything else
- keep connections open between requests (**keep-alive**)
- handle several requests arriving in one read (**pipelining**)
- close idle keep-alive connections after 5 seconds
- stop reading from a client while its responses are stuck (backpressure)

Create `http.c` next to `poller.c` and `poller.h`. It reuses the helpers (`die`, `set_nonblocking`, `now_ms`), the `struct handler`, the output buffer (`pending`, `out_append`), the graveyard and the timer scan from the chat server, so most of it will look familiar. I'll show what's new. Two small differences: `listen_on` uses a backlog of 1024, and the file starts with

```c
#define _GNU_SOURCE // for memmem and strcasestr on Linux
```

above the includes (add `<strings.h>` too).

## HTTP in one paragraph

A request is a request line, headers, and an empty line:

```text
GET /stats HTTP/1.1\r\n
Host: localhost\r\n
Connection: keep-alive\r\n
\r\n
```

A response is a status line, headers and a body whose length is given by `Content-Length`:

```text
HTTP/1.1 200 OK\r\n
Content-Type: text/plain\r\n
Content-Length: 26\r\n
\r\n
hello from the event loop\n
```

The `\r\n\r\n` at the end of the headers is our framing, the way `\n` was for chat. `Content-Length` is what lets the client know where one response ends and the next begins, which is what makes keep-alive possible. We only support `GET`, so requests never have a body.

## State

```c
#define MAX_FDS     4096
#define MAX_REQUEST 8192        // request line + headers
#define IDLE_MS     (5 * 1000)  // keep-alive connections idle this long are closed

struct conn {
    struct handler h;
    int fd, closed, writing;
    char in[MAX_REQUEST];
    size_t in_len;
    char *out;
    size_t out_len, out_cap, out_off;
    int close_after_write; // "Connection: close", or an error response
    long long last_active;
    struct conn *next_dead;
};

static struct conn *conns[MAX_FDS];
static struct conn *graveyard;
static long requests_served;
static int open_conns;
```

`close_after_write` replaces "close now": an error response, or a client that asked to close, must still receive its response first.

## Flush, with backpressure

```c
static void flush(int p, struct conn *c) {
    while (pending(c) > 0) {
        ssize_t w = write(c->fd, c->out + c->out_off, pending(c));
        if (w < 0) {
            if (errno == EAGAIN) break;
            conn_close(c);
            return;
        }
        c->out_off += w;
    }
    if (pending(c) == 0) {
        c->out_len = c->out_off = 0;
        if (c->close_after_write) { conn_close(c); return; }
    }
    int want_write = pending(c) > 0;
    if (want_write != c->writing) {
        // While a response is stuck, stop reading new requests (backpressure).
        poller_set(p, c->fd, c, !want_write, want_write);
        c->writing = want_write;
    }
}
```

Two differences from the chat version. When the output drains and `close_after_write` is set, we close. And while a response is stuck, we turn *reads* off. A client that pipelines thousands of requests without reading the answers would otherwise make us buffer every response.

## Building responses

```c
static void respond(struct conn *c, int status, const char *reason, const char *body) {
    char head[256];
    int n = snprintf(head, sizeof head,
                     "HTTP/1.1 %d %s\r\n"
                     "Content-Type: text/plain\r\n"
                     "Content-Length: %zu\r\n"
                     "%s"
                     "\r\n",
                     status, reason, strlen(body),
                     c->close_after_write ? "Connection: close\r\n" : "Connection: keep-alive\r\n");
    out_append(c, head, n);
    out_append(c, body, strlen(body));
    requests_served++;
}
```

## Handling a request

```c
// Handle one complete request: the bytes up to and including "\r\n\r\n".
static void handle_request(struct conn *c, char *req) {
    char method[8], path[256], version[16];
    if (sscanf(req, "%7s %255s %15s", method, path, version) != 3) {
        c->close_after_write = 1;
        respond(c, 400, "Bad Request", "bad request\n");
        return;
    }
    // HTTP/1.1 keeps the connection open unless told otherwise; 1.0 closes
    // unless the client asks for keep-alive (ab does).
    int keep_alive = strcmp(version, "HTTP/1.1") == 0;
    if (strcasestr(req, "\r\nConnection: close")) keep_alive = 0;
    if (strcasestr(req, "\r\nConnection: keep-alive")) keep_alive = 1;
    if (!keep_alive) c->close_after_write = 1;
    if (strcmp(method, "GET") != 0) {
        c->close_after_write = 1; // we'd have to skip a body we don't parse
        respond(c, 405, "Method Not Allowed", "only GET\n");
    } else if (strcmp(path, "/") == 0) {
        respond(c, 200, "OK", "hello from the event loop\n");
    } else if (strcmp(path, "/stats") == 0) {
        char body[128];
        snprintf(body, sizeof body, "open connections: %d\nrequests served: %ld\n",
                 open_conns, requests_served + 1);
        respond(c, 200, "OK", body);
    } else {
        respond(c, 404, "Not Found", "not found\n");
    }
}
```

`sscanf` with field widths (`%7s`, `%255s`) can't overflow the buffers. Real parsers are much stricter than this one (header line limits, a state machine instead of `strcasestr`), but the event-loop side is the same.

The keep-alive rules have a wrinkle: HTTP/1.1 keeps connections open by default, HTTP/1.0 closes them unless the client sends `Connection: keep-alive`. That matters below, because `ab`, the benchmark tool that ships with macOS, speaks HTTP/1.0. My first version closed every 1.0 connection, and `ab -k` reported zero keep-alive requests and a sixth of the throughput.

## Reading: framing and pipelining

```c
static void conn_read(int p, struct conn *c) {
    ssize_t n = read(c->fd, c->in + c->in_len, sizeof c->in - c->in_len);
    if (n == 0 || (n < 0 && errno != EAGAIN)) { conn_close(c); return; }
    if (n < 0) return;
    c->in_len += n;
    c->last_active = now_ms();

    // A client may send several requests at once (pipelining): answer all
    // the complete ones, keep a partial one for the next read.
    char *start = c->in, *end;
    while (!c->close_after_write &&
           (end = memmem(start, c->in + c->in_len - start, "\r\n\r\n", 4)) != NULL) {
        end[2] = '\0'; // keep the last header's \r\n for strcasestr
        handle_request(c, start);
        start = end + 4;
    }
    c->in_len -= start - c->in;
    memmove(c->in, start, c->in_len);

    if (c->in_len == sizeof c->in) { // headers that never end
        c->close_after_write = 1;
        respond(c, 431, "Request Header Fields Too Large", "too large\n");
    }
    flush(p, c);
}
```

The loop answers every complete request in the buffer before flushing, so a client that sends three requests in one packet gets three responses in one `write()`. That's **pipelining**. It stops at a request that will close the connection, since anything after it would be ignored anyway.

The event handler skips reads while a response is stuck:

```c
static void conn_on_event(struct handler *self, int p, struct pevent *ev) {
    struct conn *c = (struct conn *)self;
    if (ev->readable && !c->closed && !c->writing) conn_read(p, c);
    if (ev->writable && !c->closed) flush(p, c);
}
```

## Accepting and the loop

The listener and the loop are the chat server's, minus the greeting. The listener tracks how many connections are open, for `/stats`:

```c
static void listener_on_event(struct handler *self, int p, struct pevent *ev) {
    (void)ev;
    struct listener *l = (struct listener *)self;
    for (;;) {
        int fd = accept(l->fd, NULL, NULL);
        if (fd < 0) {
            if (errno != EAGAIN && errno != EWOULDBLOCK) perror("accept");
            return;
        }
        if (fd >= MAX_FDS) { close(fd); continue; }
        set_nonblocking(fd);
        struct conn *c = calloc(1, sizeof *c);
        c->h.on_event = conn_on_event;
        c->fd = fd;
        c->last_active = now_ms();
        conns[fd] = c;
        open_conns++;
        poller_add(p, fd, c);
    }
}
```

and `expire_idle` just closes idle connections:

```c
static void expire_idle(void) {
    long long now = now_ms();
    for (int fd = 0; fd < MAX_FDS; fd++) {
        if (conns[fd] && now >= conns[fd]->last_active + IDLE_MS) conn_close(conns[fd]);
    }
}
```

## Try it

Port 8080 is often taken by some other local dev server, so this one listens on 9080:

```bash
clang -Wall -Wextra -O2 http.c poller.c -o http && ./http
```

```bash
curl -i localhost:9080/
```

```text
HTTP/1.1 200 OK
Content-Type: text/plain
Content-Length: 26
Connection: keep-alive

hello from the event loop
```

Pipelining: three requests in one go with `nc`. The last one asks to close, so `nc` exits by itself:

```bash
printf 'GET / HTTP/1.1\r\nHost: x\r\n\r\nGET /stats HTTP/1.1\r\nHost: x\r\n\r\nGET / HTTP/1.1\r\nConnection: close\r\n\r\n' | nc localhost 9080
```

```text
HTTP/1.1 200 OK
Content-Length: 26
...
hello from the event loop
HTTP/1.1 200 OK
...
open connections: 1
requests served: 5
HTTP/1.1 200 OK
...
Connection: close

hello from the event loop
```

## How fast is one thread?

macOS limits a process to 256 open files by default, so raise that first, in the shells running the server and the benchmark:

```bash
ulimit -n 10240
ab -k -c 100 -n 200000 http://127.0.0.1:9080/
ab -k -c 1000 -n 200000 http://127.0.0.1:9080/
```

On my laptop (Apple Silicon, server and `ab` on the same machine):

| Test | Requests per second | Failed |
|---|---|---|
| 100 connections, keep-alive | 207,000 | 0 |
| 1,000 connections, keep-alive | 198,000 | 0 |
| 100 connections, new connection per request | 34,000 | 0 |

Around **200,000 requests a second on a single thread**, and the server's memory stayed at 12 MB with a thousand connections open. Going from 100 to 1,000 connections barely changes throughput: the loop doesn't care how many clients are idle, only how many are ready. That's the C10K problem (ten thousand concurrent connections, the challenge of the late 1990s) solved in under 400 lines of C, poller included.

The third row shows where the time really goes without keep-alive: TCP handshakes, `accept()`, and closing sockets. Connection reuse is worth 6x here, and it's why HTTP/2 and connection pools exist.

## Using more cores

One thread uses one core. The standard ways to use them all:

- **One loop per core, shared listening socket.** Each thread runs its own poller. With `SO_REUSEPORT` (Linux, BSD) every thread opens its own listening socket on the same port and the kernel spreads connections between them. Nginx workers and Envoy work this way.
- **One acceptor, N workers.** One loop accepts and hands each new fd to a worker loop. Netty's boss and worker groups.
- **Work stealing.** Go's scheduler and Tokio run many tasks per worker thread and let idle workers steal from busy ones.

All three keep the same rule you've followed since chapter 3: an event-loop thread never blocks.

So far every chapter has used **readiness**: the kernel says "you can read now", and we call `read()`. Linux has a newer model where you don't call `read()` at all.
