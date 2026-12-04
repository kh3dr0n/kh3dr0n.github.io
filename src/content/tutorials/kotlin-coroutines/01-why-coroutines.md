---
title: Why coroutines
order: 1
---

Threads are expensive. A blocking call holds a thread hostage while it waits for I/O. Coroutines let a function pause without blocking its thread, so a small thread pool can serve many concurrent tasks.

```kotlin
import kotlinx.coroutines.*

fun main() = runBlocking {
    repeat(10_000) {
        launch {
            delay(1000)
        }
    }
    println("Launched 10,000 coroutines")
}
```

Doing this with 10,000 threads would be heavy. With coroutines it is cheap, because `delay` suspends instead of blocking.
