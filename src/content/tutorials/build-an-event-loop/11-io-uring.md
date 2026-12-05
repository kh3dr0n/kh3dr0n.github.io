---
title: Completion-based IO with io_uring
order: 11
---

Every event loop so far has followed the same dance: ask the kernel "is fd 7 readable?", get told "yes", then call `read()` to get the data. Two syscalls per read, at least, and the readiness model doesn't work for regular files at all (chapter 1's gotcha: disk files always look "ready").

**io_uring** (Linux 5.1, 2019) flips the model. You don't ask whether you *can* read. You say "read into this buffer", and later the kernel tells you "done, here's how many bytes". That's **completion-based** IO, the model Windows has had for decades with IOCP.

```text
 readiness (epoll, kqueue)                 completion (io_uring, IOCP)
 ─────────────────────────                 ───────────────────────────
 epoll_wait() → "fd 7 readable"            submit: "recv fd 7 into buf"
 read(fd 7, buf)  → bytes                  wait:   "recv done: 12 bytes in buf"
 (and EAGAIN if you were too slow)         no EAGAIN, no second syscall
```

## Two rings

The name says how it works: two ring buffers in memory shared between your process and the kernel.

```text
          your process                            kernel
 ┌────────────────────────────┐
 │ submission queue (SQ)      │  ──────────▶  picks up requests,
 │ [recv fd5][send fd7][...]  │               does the IO
 └────────────────────────────┘
 ┌────────────────────────────┐
 │ completion queue (CQ)      │  ◀──────────  posts results
 │ [res=12, data=req*][...]   │
 └────────────────────────────┘
```

You fill in **submission queue entries** (SQEs) and call `io_uring_enter` once to submit any number of them. The kernel posts **completion queue entries** (CQEs), each carrying the result (what the syscall would have returned, or `-errno`) and a 64-bit `user_data` you chose at submission. That `user_data` is our old friend `udata` from chapter 8: a pointer to "what to do when this finishes".

Because both rings are shared memory, reading completions needs no syscall at all, and with `SQPOLL` mode even submitting doesn't: a kernel thread polls the submission ring.

## Setup

io_uring is Linux-only, so this chapter runs in the container from chapter 9. We'll use **liburing**, the official helper library: the raw syscalls work, but liburing hides the ring arithmetic and memory barriers.

```bash
docker run --rm -it --security-opt seccomp=unconfined \
  -v "$PWD":/src -w /src -p 9000:9000 gcc:14 bash
apt-get update && apt-get install -y liburing-dev
```

Note `--security-opt seccomp=unconfined`. Docker's default seccomp profile blocks the io_uring syscalls, and without the flag the server fails at startup:

```text
io_uring_queue_init: Operation not permitted
```

That's not Docker being difficult. io_uring is a huge new kernel attack surface and has had a long run of security bugs, so Docker, ChromeOS, Android and Google's production servers all restrict or disable it. Keep that in mind before betting a product on it.

## An echo server, completion style

Create `echo_uring.c`. The `die` and `listen_on` helpers are the same as before; add `#include <liburing.h>`. There's no `set_nonblocking`: nothing in this program ever calls a blocking function, so it doesn't matter.

Every operation we have in flight gets a small struct, and its address becomes the `user_data`:

```c
// One in-flight operation. Its address travels through the kernel as
// user_data and comes back in the completion.
enum op { OP_ACCEPT, OP_READ, OP_WRITE };

struct req {
    enum op op;
    int fd;
    size_t len;  // bytes to write (OP_WRITE)
    size_t done; // bytes written so far
    char buf[4096];
};

static struct io_uring ring;
```

The buffer lives in the request because **the kernel owns it** from submission until completion. With epoll you could read into a buffer on the stack; here, the kernel writes into the buffer *later*, after your function has returned. Stack buffers would be a use-after-free. Buffer ownership is the biggest change in thinking that completion IO brings, and it's exactly why Rust's io_uring libraries need owned buffers.

Getting a submission slot:

```c
static struct io_uring_sqe *get_sqe(void) {
    struct io_uring_sqe *sqe = io_uring_get_sqe(&ring);
    if (!sqe) { // submission queue full: hand what we have to the kernel
        io_uring_submit(&ring);
        sqe = io_uring_get_sqe(&ring);
    }
    return sqe;
}
```

Preparing operations. Each `io_uring_prep_*` call fills in an SQE; nothing happens until we submit:

```c
static void submit_accept(int lfd) {
    static struct req accept_req = {.op = OP_ACCEPT};
    accept_req.fd = lfd;
    struct io_uring_sqe *sqe = get_sqe();
    io_uring_prep_accept(sqe, lfd, NULL, NULL, 0);
    io_uring_sqe_set_data(sqe, &accept_req);
}

// "Read into this buffer, and tell me when it's done."
static void submit_read(struct req *r) {
    r->op = OP_READ;
    struct io_uring_sqe *sqe = get_sqe();
    io_uring_prep_recv(sqe, r->fd, r->buf, sizeof r->buf, 0);
    io_uring_sqe_set_data(sqe, r);
}
```

```c
static void submit_write(struct req *r) {
    r->op = OP_WRITE;
    struct io_uring_sqe *sqe = get_sqe();
    io_uring_prep_send(sqe, r->fd, r->buf + r->done, r->len - r->done, MSG_NOSIGNAL);
    io_uring_sqe_set_data(sqe, r);
}
```

`MSG_NOSIGNAL` is the per-call version of chapter 6's `SIGPIPE` fix.

## The loop

```c
int main(void) {
    setvbuf(stdout, NULL, _IOLBF, 0);
    int lfd = listen_on(9000); // no O_NONBLOCK needed: nothing here ever blocks

    int err = io_uring_queue_init(256, &ring, 0); // liburing returns -errno
    if (err < 0) { errno = -err; die("io_uring_queue_init"); }
    submit_accept(lfd);
    printf("listening on :9000 (io_uring)\n");

    for (;;) {
        io_uring_submit(&ring); // one syscall hands the kernel every queued request

        struct io_uring_cqe *cqe;
        err = io_uring_wait_cqe(&ring, &cqe); // sleep until something completes
        if (err < 0) { errno = -err; die("io_uring_wait_cqe"); }

        struct req *r = io_uring_cqe_get_data(cqe);
        int res = cqe->res; // what the syscall would have returned, or -errno
        io_uring_cqe_seen(&ring, cqe);

        switch (r->op) {
        case OP_ACCEPT:
            submit_accept(lfd); // keep one accept always in flight
            if (res < 0) { fprintf(stderr, "accept: %s\n", strerror(-res)); break; }
            printf("client connected: fd=%d\n", res);
            struct req *c = calloc(1, sizeof *c);
            c->fd = res;
            submit_read(c);
            break;

        case OP_READ:
            if (res <= 0) { // 0 = EOF, negative = error
                printf("client gone: fd=%d\n", r->fd);
                close(r->fd);
                free(r);
                break;
            }
            // The data is already in r->buf. No read() call, no EAGAIN.
            r->len = res;
            r->done = 0;
            submit_write(r);
            break;

        case OP_WRITE:
            if (res < 0) {
                close(r->fd);
                free(r);
                break;
            }
            r->done += res;
            if (r->done < r->len) submit_write(r); // short write: send the rest
            else submit_read(r);                   // all sent: wait for more input
            break;
        }
    }
}
```

Compare this with chapter 5. There's no `EAGAIN`, no write interest to switch on and off, no `O_NONBLOCK`. Each connection is a little chain: *recv completes → submit send → send completes → submit recv*. The loop never asks whether anything is ready; it only reacts to things that are finished.

```text
 accept ──done──▶ recv ──12 bytes──▶ send ──12 sent──▶ recv ──0 (EOF)──▶ close
   ▲    │
   └────┘ resubmitted right away, so new clients can always connect
```

## Try it

```bash
gcc -Wall -Wextra -g echo_uring.c -o echo_uring -luring && ./echo_uring
```

Open a few `nc` sessions; they all echo:

```text
listening on :9000 (io_uring)
client connected: fd=5
client connected: fd=6
client connected: fd=7
client gone: fd=6
```

Then run chapter 5's 20 MB test against it:

```text
sent 20971520 bytes, got back 20971520 (100%)
```

Every byte, with no output buffer and no water marks. Backpressure comes for free from the chain: a connection only submits its next `recv` after its `send` has completed, so a client that doesn't read simply stops being read from, and TCP flow control does the rest.

## What production io_uring code adds

- **Multishot operations.** `io_uring_prep_multishot_accept` and multishot `recv` keep producing completions from one submission, so you don't resubmit after every event.
- **Provided buffers.** Instead of reserving a 4 KB buffer per idle connection, you give the kernel a pool and it picks a buffer only when data actually arrives. With 100,000 mostly idle connections, that's the difference between 400 MB and a few MB.
- **Registered files and buffers** skip per-operation lookups and page pinning.
- **Linked operations** (`IOSQE_IO_LINK`) chain "recv then send" in the kernel without a round trip to user space.
- **Files.** `io_uring_prep_read` on a regular file is truly asynchronous. This is the main reason databases (and runtimes like Tokio, with `tokio-uring`) are interested in it: async disk IO without a thread pool.

Readiness or completion, the program is still a set of callbacks driven by a loop. Next, we'll see how languages hide that and let you write code that looks blocking.
