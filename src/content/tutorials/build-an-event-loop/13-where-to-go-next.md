---
title: Where to go next
order: 13
---

Back to the question from chapter 1: when a green thread calls `read()` and no data has arrived, who waits, and how does anything find out when the data shows up?

You can now answer it with code you wrote:

```text
 chapter 3   the socket is non-blocking: read() says EAGAIN instead of sleeping
 chapter 8   the task is parked: its state and "what to do next" hang off udata
 chapter 4   one thread sleeps in kevent()/epoll_wait() for every parked task
 (kernel)    a packet arrives, the interrupt marks the fd ready, the poller wakes
 chapter 8   the event's udata leads straight back to the parked task
 chapter 12  the task resumes exactly where it suspended
 chapter 7   and the same sleep doubles as every timer in the program
```

## Map of the real thing

| What you built | Where it lives in real runtimes |
|---|---|
| non-blocking sockets + `EAGAIN` | every runtime; Java's `SocketChannel.configureBlocking(false)` |
| kqueue/epoll loop | libuv (Node.js), Netty's `EpollEventLoop`, Go's netpoller, Java's `Selector`, Tokio's mio |
| output buffer + `EVFILT_WRITE` | Netty's `ChannelOutboundBuffer`, Node's stream buffering |
| water marks, pausing reads | Netty's `WriteBufferWaterMark` and `isWritable()`, Node's `highWaterMark` and `'drain'` |
| slow-consumer disconnect | Redis `client-output-buffer-limit`, IRC "SendQ exceeded" |
| timer deadline as the poll timeout | libuv's timer heap, Netty's `HashedWheelTimer`, Go's per-P timer heaps |
| `udata` handler objects | libuv handles, Java's `SelectionKey.attachment()`, epoll's `data.ptr` |
| close now, free later | libuv's `uv_close()` callback |
| portable poller | libuv's `uv__io_poll`, mio, Java's `SelectorProvider` |
| completion-based IO | Windows IOCP, io_uring, `tokio-uring` |
| `switch`-based coroutines | Kotlin `suspend`, C# `async`, Rust `async fn` (compiler-generated) |
| stackful alternative | Go goroutines, Java virtual threads, Erlang processes |

## Reading real event loops

You're now equipped to read the source of the real thing, which is the best next step:

- **libuv**, `src/unix/kqueue.c` and `src/unix/linux.c`: look for `uv__io_poll`. You'll recognize the timeout computed from the timer heap, the batch of events, and the pending-close queue.
- **Go's netpoller**, `src/runtime/netpoll_kqueue.go` and `netpoll_epoll.go`: `netpoll()` returns a list of goroutines to make runnable. The `udata` there is a pointer to a `pollDesc`, which records the goroutine parked on it.
- **Redis**, `ae.c`: a complete event loop in about 500 lines, with pluggable `ae_kqueue.c`, `ae_epoll.c` and `ae_select.c` backends, exactly like our poller.
- **Java's virtual threads**: in the JDK, `sun.nio.ch.Poller` and how `NioSocketImpl` parks a virtual thread instead of blocking.

## Exercises

In rough order of difficulty:

1. **Read budget.** Switch the chat server to edge-triggered mode and drain each fd with a per-wakeup budget, re-queueing busy connections so they can't starve the others.
2. **A timer wheel.** Replace the O(n) `next_deadline` scan with a hashed wheel of 100 ms ticks.
3. **`EVFILT_TIMER` and `timerfd`.** Add a "server uptime" broadcast every 10 seconds, using the kernel's timers through the poller instead of the deadline scan.
4. **An outgoing connection.** Make the chat server connect to another chat server and relay messages between them. Non-blocking `connect()` returns `EINPROGRESS`; the socket becomes *writable* when the connection completes.
5. **Multi-core HTTP.** Run one event loop per core with `SO_REUSEPORT` and measure how the benchmark scales.
6. **Static files.** Serve files from disk in the HTTP server. First with `read()` in the loop (and measure how a slow disk stalls every client), then with a small thread pool, then with io_uring.
7. **Provided buffers.** Rewrite the io_uring echo server with multishot `recv` and a provided buffer ring, and compare memory use with 10,000 idle connections.
8. **Stackful coroutines.** Use `getcontext`, `makecontext` and `swapcontext` (or a little assembly) to give each connection its own stack, and write the chat session with an `await_line()` that can be called from any helper function.

## Further reading

- Dan Kegel, "The C10K problem" (1999): the essay that started the move from threads to event loops.
- Jonathan Lemon, "Kqueue: A generic and scalable event notification facility" (2001): the design paper for kqueue, readable and short.
- Jens Axboe, "Efficient IO with io_uring" (2019): the io_uring design document, by its author.
- Simon Tatham, "Coroutines in C": the `switch` trick from chapter 12, explained by the person who popularized it.
- Bob Nystrom, "What Color is Your Function?": the clearest explanation of why stackless coroutines spread through a codebase, and why Go and Loom chose stacks.
- The `man` pages, which are genuinely good here: `kqueue(2)`, `epoll(7)`, `io_uring(7)`.

The next time a framework promises "millions of concurrent connections", you'll know what's underneath: a thread asleep in the kernel, a table of continuations, and a lot of careful buffer handling.
