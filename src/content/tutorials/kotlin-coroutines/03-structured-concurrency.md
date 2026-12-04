---
title: Structured concurrency
order: 3
---

Every coroutine runs inside a scope. A scope does not finish until all its children finish, and if one child fails, the others are cancelled.

```kotlin
import kotlinx.coroutines.*

suspend fun loadBoth(): Pair<String, String> = coroutineScope {
    val a = async { delay(300); "profile" }
    val b = async { delay(300); "orders" }
    a.await() to b.await()
}

fun main() = runBlocking {
    println(loadBoth())
}
```

Both calls run concurrently, so this takes about 300 ms rather than 600 ms. If either `async` throws, the scope cancels the other and rethrows, so no work is leaked.
