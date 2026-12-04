---
title: Suspend functions
order: 2
---

A `suspend` function can pause and resume later. It can only be called from another suspend function or from a coroutine.

```kotlin
import kotlinx.coroutines.*

suspend fun fetchUser(id: Int): String {
    delay(500) // simulate a network call
    return "user-$id"
}

fun main() = runBlocking {
    val user = fetchUser(42)
    println(user)
}
```

The code reads sequentially, but while `fetchUser` is suspended the underlying thread is free to do other work.
