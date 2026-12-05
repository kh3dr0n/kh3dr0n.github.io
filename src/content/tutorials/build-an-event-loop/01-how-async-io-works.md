---
title: How async IO really works
order: 1
---

Here's the question this tutorial answers: if a green thread or a coroutine calls `read()` on a socket and no data has arrived yet, *who waits*, and how does anything find out when the data shows up?

The short answer: something always has to wait, but it doesn't have to be an OS thread. At the bottom, the kernel still does the waiting. Green threads and `async` code move the bookkeeping of *who is waiting for what* into user space, so one OS thread can run thousands of tasks.

## The baseline: plain OS threads

When an ordinary thread calls `read()` on a socket that has no data:

1. The kernel marks the thread as sleeping and adds it to that socket's **wait queue**.
2. The kernel's scheduler runs some other thread on the CPU.
3. Later, the network card receives a packet and raises a hardware **interrupt**. The driver and the TCP stack put the bytes into the socket's buffer and wake everything on its wait queue.
4. The scheduler eventually runs your thread again, and `read()` returns.

```text
 your thread        kernel                          network card
 ───────────        ──────                          ────────────
 read(fd) ────────▶ no data: sleep on fd's queue
                    run other threads ...
                                          ◀──────── packet! (interrupt)
                    copy bytes into socket buffer
                    wake fd's wait queue
 ◀───────────────── read() returns the bytes
```

So the kernel already "knows when IO is finished": the device tells it with an interrupt. The problem is cost. Each OS thread has a stack (often around 1 MB of address space reserved), a kernel structure, and expensive context switches. Ten thousand connections means ten thousand threads, and that hurts.

## Green threads and async: the same idea, in user space

The fix is to make tasks cheap and let a **user-space scheduler** multiplex many of them onto a few OS threads (often called *carrier* or *worker* threads). That only works if a task never truly blocks its OS thread. So the runtime:

1. **Opens sockets in non-blocking mode** (`O_NONBLOCK`). Now `read()` with no data doesn't sleep. It fails immediately with `EAGAIN`: "nothing yet".
2. **Parks the task instead of blocking.** It saves the task's state somewhere, records "this task is waiting for fd 42 to become readable", and returns to the scheduler.
3. **Runs another ready task** on the same OS thread.

There are two ways to save a task's state:

| | Stackful (true green threads) | Stackless (async/await, coroutines) |
|---|---|---|
| Examples | Go goroutines, Java virtual threads (Loom), Erlang processes | Kotlin `suspend`, Rust `async`, JavaScript and C# `async` |
| How it suspends | The runtime saves the whole call stack and swaps it out (Loom copies frames to the heap) | The compiler rewrites the function into a state machine: locals become fields, and the resume point is an integer label |
| Can suspend from | Anywhere, at any call depth | Only at `suspend`/`await` points, which is why these functions are "colored" |

In Kotlin, a `suspend fun foo(x: Int): String` compiles to roughly `fun foo(x: Int, cont: Continuation): Any?`. It returns either the result or a marker, `COROUTINE_SUSPENDED`. The `Continuation` object *is* the parked task: the state machine plus the label saying where to resume. In chapter 12 we'll write exactly that by hand, in C.

## The poller: how the runtime learns the IO finished

This is the key piece. The runtime has an **event loop** (or *poller*), often on a dedicated thread, that asks the kernel about many file descriptors at once:

| OS | API |
|---|---|
| Linux | `epoll`, or `io_uring` |
| macOS, BSD | `kqueue` |
| Windows | IOCP |

The flow:

```text
 task A:    read(fd42) → EAGAIN
            register fd42 with the poller, store "fd42 → task A"
            suspend; the carrier thread picks up task B

 poller:    epoll_wait([fd42, fd57, ...])      ← sleeps in the kernel
            ... packet arrives → interrupt → kernel marks fd42 readable
            epoll_wait returns [fd42]
            look up the waiter: task A
            push A onto the scheduler's run queue

 carrier:   takes A from the run queue, resumes it at its saved point
            read(fd42) now returns data immediately
```

There's no magic. **One OS thread sleeps in the kernel on behalf of every parked task.** The kernel wakes it through the same interrupt-driven wait queues as before. The runtime then maps "fd 42 is ready" back to "which task to resume".

Here's that loop as Kotlin-flavoured pseudocode:

```kotlin
val waiters = HashMap<Int, Continuation<Unit>>() // fd -> parked task

suspend fun awaitReadable(fd: Int) = suspendCoroutine<Unit> { cont ->
    waiters[fd] = cont
    epoll.register(fd, EPOLLIN)
}

fun pollerLoop() {
    while (true) {
        val readyFds = epoll.wait(timeout = nextTimerDeadline())
        for (fd in readyFds) {
            waiters.remove(fd)?.let { cont -> scheduler.submit { cont.resume(Unit) } }
        }
        fireExpiredTimers() // delay() and sleep() use the same loop, via a timer heap
    }
}
```

Every piece of that loop gets built for real in this tutorial: the wait (chapter 4), the timer deadline (chapter 7), the map from fd to "what to resume" (chapter 8), and the resumable task (chapter 12).

## Readiness versus completion

Kernels offer two styles of notification:

- **Readiness** (`epoll`, `kqueue`): the kernel says "fd 42 is readable now", and you call `read()` yourself. Go's netpoller, Java NIO, Netty and libuv's socket handling work this way.
- **Completion** (IOCP, `io_uring`): you hand the kernel a buffer and say "read into this". It tells you when the data is *already there*. That saves a syscall, and it works for files too.

We'll spend most of the tutorial on readiness and switch to completion in chapter 11.

## How the runtimes you'll meet do it

- **Java virtual threads (Loom):** a virtual thread runs *mounted* on a carrier thread from a `ForkJoinPool`. When it does a blocking socket operation, the JDK's rewritten NIO code registers the fd with an internal poller thread and calls `park()`, which unmounts the virtual thread by copying its frames to the heap. The carrier is free. When the poller sees the fd ready, it calls `unpark()`, which resubmits the virtual thread to the pool. Your code looks blocking; the JDK makes it asynchronous underneath.
- **Kotlin coroutines:** there's no built-in poller. The IO library provides it (Ktor's or Netty's selectors, or Java NIO underneath), calls `continuation.resume()`, and the coroutine's dispatcher decides which thread runs the next chunk of the state machine.
- **Go:** the netpoller is wired into the scheduler. Goroutines waiting on network IO sit off the run queues until epoll reports them ready.

## The gotchas this explains

- **Regular file IO doesn't fit the readiness model.** Disk files always report "ready", and `read()` can still block. So runtimes fall back to thread pools: Node's libuv pool, Go handing off its scheduler slot during a blocking syscall, Loom temporarily adding carrier threads. The alternative is io_uring.
- **Blocking calls inside async code stall everyone.** `Thread.sleep()` or a blocking JDBC call inside a coroutine on `Dispatchers.Default` blocks a real carrier thread. That's why `Dispatchers.IO` exists.
- **Pinning in Loom:** if a virtual thread can't be unmounted, it blocks its carrier. The classic cases were being inside `synchronized` (fixed in JDK 24) or inside native frames.
- **Preemption:** these schedulers are mostly cooperative. A CPU-bound loop with no suspension points hogs its carrier. Go is the exception: it added signal-based asynchronous preemption.

In one sentence: the device interrupts the kernel, the kernel wakes the poller sleeping in `epoll_wait` or `kevent`, the poller finds the parked task (a saved stack or a continuation) and puts it on a run queue, and a carrier thread resumes it.

The best way to make that sentence concrete is to build it. We'll write C, so nothing hides the syscalls, and start on macOS with kqueue. Each chapter also shows the Linux (epoll) equivalent, and chapter 9 ports everything to Linux.
