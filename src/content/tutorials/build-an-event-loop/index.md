---
title: Build an Event Loop in C
description: Find out how a green thread knows its IO has finished by building the machinery yourself, from a blocking echo server to a kqueue/epoll event loop, a chat server, an HTTP server, io_uring and hand-made coroutines.
level: intermediate
tags: [c, networking, concurrency, systems]
---

Go goroutines, Java virtual threads, Kotlin coroutines, Node.js and Netty all promise thousands of concurrent connections on a handful of OS threads, and they all sit on the same few system calls. This tutorial builds that machinery in plain C, where you can see every syscall.

You start with a server that can only talk to one client at a time and grow it, one idea per chapter, into an event loop that serves thousands: non-blocking sockets, kqueue and epoll, write buffers and backpressure, timers, per-connection state machines, a portable poller, a small HTTP server doing 200,000 requests a second on one thread, io_uring, and finally coroutines written by hand, to see what `async`/`await` compiles to.

You type the code in yourself, in small pieces, and each chapter ends with an experiment. You need a C compiler and a terminal. macOS is the easiest start (kqueue is built in); for the Linux chapters, a Docker container or a VM is enough.
