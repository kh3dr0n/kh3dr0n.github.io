---
title: Embeddings
order: 6
---

The rest of this tutorial is about one question: given a user's question, which pieces of your documents should go into the prompt? Keyword search answers part of it, but "why does my app pause to clean up objects?" doesn't share a single word with "The garbage collector frees memory that is no longer reachable", and that's the passage you want.

**Embeddings** solve this. An embedding model turns a piece of text into a list of numbers, a vector, such that texts with similar meaning get vectors that point in similar directions. Search then becomes geometry: embed the question, find the stored vectors closest to it.

## The endpoint

Embedding models have their own endpoint in the OpenAI-compatible API, and Ollama serves it:

```bash
curl -s localhost:11434/v1/embeddings -d '{"model":"nomic-embed-text","input":["hello world","second"]}'
```

```text
{"object":"list","model":"nomic-embed-text",
 "data":[{"object":"embedding","index":0,"embedding":[-0.0066833193,-0.00135071,-0.17149362,0.008405416, ...]},
         {"object":"embedding","index":1,"embedding":[...]}],
 "usage":{"prompt_tokens":7,"total_tokens":7}}
```

Each vector has 768 numbers for this model; that's its **dimension**, fixed per model. `input` takes a list, so you can embed many texts in one request, and each result carries the `index` of the input it belongs to.

An embedding model is much smaller and faster than a chat model, and it doesn't generate anything. It reads the text once and outputs one vector.

## Bit 1: the embedder

`rag/Embedder.kt`:

```kotlin
package rag

import io.ktor.client.call.*
import io.ktor.client.request.*
import io.ktor.client.statement.*
import io.ktor.http.*
import kotlinx.serialization.Serializable
import llm.LlmException
import llm.llmHttpClient

@Serializable
data class EmbeddingRequest(val model: String, val input: List<String>)

@Serializable
data class EmbeddingResponse(val data: List<EmbeddingData>)

@Serializable
data class EmbeddingData(val index: Int, val embedding: List<Float>)

interface Embedder {
    val dimensions: Int
    suspend fun embed(texts: List<String>): List<FloatArray>
}

class OpenAiCompatEmbedder(
    private val baseUrl: String,          // "http://localhost:11434/v1"
    private val model: String,            // "nomic-embed-text"
    override val dimensions: Int,         // 768 for nomic-embed-text
    private val apiKey: String? = null,
) : Embedder {
    private val http = llmHttpClient()

    override suspend fun embed(texts: List<String>): List<FloatArray> {
        val response = http.post("$baseUrl/embeddings") {
            contentType(ContentType.Application.Json)
            apiKey?.let { bearerAuth(it) }
            setBody(EmbeddingRequest(model, texts))
        }
        if (!response.status.isSuccess()) throw LlmException(response.status.value, response.bodyAsText())
        return response.body<EmbeddingResponse>().data
            .sortedBy { it.index } // match each vector to its input by index, not by position
            .map { it.embedding.toFloatArray() }
    }
}
```

`FloatArray` rather than `List<Float>`: a list of boxed `Float` objects costs about four times the memory and is much slower to loop over. With thousands of vectors, that matters.

## Bit 2: cosine similarity

Two vectors are "close" when they point the same way. The standard measure is **cosine similarity**: the cosine of the angle between them. 1 means the same direction, 0 means unrelated (at right angles), -1 means opposite.

```text
          ▲
          │   b  "garbage collector frees memory"
          │  ╱
          │ ╱  small angle: cosine ≈ 0.6
          │╱____________ a  "why does my app pause to clean up objects?"
          └──────────────▶
           ╲
            ╲  larger angle: lower cosine
             c  "boil the pasta"
```

It's the dot product divided by both lengths. `rag/VectorMath.kt`:

```kotlin
package rag

import kotlin.math.sqrt

fun dot(a: FloatArray, b: FloatArray): Float {
    require(a.size == b.size) { "dimension mismatch: ${a.size} vs ${b.size}" }
    var sum = 0f
    for (i in a.indices) sum += a[i] * b[i]
    return sum
}

fun norm(a: FloatArray): Float = sqrt(dot(a, a))

// 1.0 = same direction, 0 = unrelated, -1 = opposite.
fun cosine(a: FloatArray, b: FloatArray): Float = dot(a, b) / (norm(a) * norm(b))
```

`nomic-embed-text` returns vectors that are already **normalised**: their length is 1 (I measured 0.99999982 for "hello world"). For normalised vectors, cosine similarity *is* the dot product, and some vector databases use that shortcut. We'll keep the general formula.

## Bit 3: brute-force search

The simplest possible vector index: keep every vector in a list, and for each query compute the similarity to all of them and sort. `rag/InMemoryIndex.kt`:

```kotlin
package rag

data class Hit(val id: String, val text: String, val score: Float)

// Brute force: compare the query with every stored vector. O(n) per search.
class InMemoryIndex(private val embedder: Embedder) {
    private class Entry(val id: String, val text: String, val vector: FloatArray)
    private val entries = mutableListOf<Entry>()

    suspend fun add(items: Map<String, String>) {
        val vectors = embedder.embed(items.values.map { "search_document: $it" })
        items.entries.zip(vectors).forEach { (item, v) -> entries += Entry(item.key, item.value, v) }
    }

    suspend fun search(query: String, k: Int = 3): List<Hit> {
        val q = embedder.embed(listOf("search_query: $query")).single()
        return entries
            .map { Hit(it.id, it.text, cosine(q, it.vector)) }
            .sortedByDescending { it.score }
            .take(k)
    }
}
```

What are `search_document:` and `search_query:`? `nomic-embed-text` was trained with these task prefixes, so that questions and the passages that answer them land near each other even though they're phrased differently. Other models have their own conventions (some need none). Check the model card of any embedding model you use, and use the same convention at indexing and query time, or the vectors won't line up.

## Try it

A small demo with a `main` function you can run from IntelliJ. `rag/EmbedDemo.kt`:

```kotlin
package rag

import kotlinx.coroutines.runBlocking

fun main() = runBlocking {
    val embedder = OpenAiCompatEmbedder("http://localhost:11434/v1", "nomic-embed-text", 768)
    val index = InMemoryIndex(embedder)
    index.add(mapOf(
        "gc"      to "The garbage collector frees memory that is no longer reachable.",
        "jit"     to "The JIT compiler turns hot bytecode into native machine code.",
        "pool"    to "A connection pool keeps database connections open for reuse.",
        "pasta"   to "Boil the pasta in salted water for nine minutes.",
        "kafka"   to "Kafka stores events in partitioned, append-only logs.",
        "retry"   to "Retry failed HTTP calls with exponential backoff and jitter.",
    ))
    for (q in listOf("why does my app pause to clean up objects?", "how do I cook spaghetti?", "my service gets 503 errors sometimes")) {
        println("\n$q")
        index.search(q).forEach { println("  %.3f  %s".format(it.score, it.id)) }
    }
}
```

```text
why does my app pause to clean up objects?
  0.598  gc
  0.529  kafka
  0.517  retry

how do I cook spaghetti?
  0.751  pasta
  0.507  jit
  0.460  retry

my service gets 503 errors sometimes
  0.538  retry
  0.502  pool
  0.462  gc
```

All three right, and not one of the winning pairs shares a keyword. "Spaghetti" found "pasta"; "503 errors" found "retry failed HTTP calls".

Now look at the scores, because they surprise everyone the first time. JIT compilation has nothing to do with cooking spaghetti, and it still scores 0.507. With this model, unrelated texts score around 0.45 to 0.55, not 0, and a good match is maybe 0.6 to 0.75. Two lessons:

- **Scores are for ranking, not for meaning.** 0.6 isn't "60% relevant". The useful information is the order, and how far the top result stands above the rest.
- **Fixed thresholds are fragile.** "Only use results above 0.5" would have kept everything here. If you want a threshold, pick it by measuring on your own data with your own model (chapter 12), and expect to change it when you change models.

## How far does brute force go?

Every search compares the query with every vector. I measured one query against random 768-dimension vectors on a laptop:

```kotlin
package rag

import kotlin.random.Random
import kotlin.system.measureTimeMillis

fun main() {
    val dims = 768
    for (n in listOf(10_000, 100_000, 1_000_000)) {
        val vectors = Array(n) { FloatArray(dims) { Random.nextFloat() - 0.5f } }
        val q = FloatArray(dims) { Random.nextFloat() - 0.5f }
        repeat(3) { vectors.maxBy { dot(q, it) } } // warm up the JIT
        val ms = measureTimeMillis { vectors.maxBy { dot(q, it) } }
        println("%,9d vectors: %4d ms per query, %,d MB".format(n, ms, n.toLong() * dims * 4 / 1_000_000))
    }
}
```

```text
   10,000 vectors:    3 ms per query, 30 MB
  100,000 vectors:   37 ms per query, 307 MB
1,000,000 vectors:  404 ms per query, 3,072 MB
```

(Run it with `-Xmx6g`.) Linear, as expected. Up to tens of thousands of chunks, brute force in memory is genuinely fine, and simpler than anything else. Beyond that you want two things this class doesn't have: vectors that live on disk next to the rest of your data, and an index that avoids comparing against everything. That's the next chapter.

## Exercises

1. **Without prefixes.** Remove `search_document: ` and `search_query: ` and rerun the demo. On these six sentences, the ranking stayed the same for me and the scores dropped (the gc match went from 0.598 to 0.575). Try harder pairs: a question and its answer phrased very differently.
2. **Dot instead of cosine.** Since these vectors are normalised, replace `cosine` with `dot` and check the scores barely change. Then explain why that breaks for a model whose vectors aren't normalised.
3. **Batching.** Time embedding 1,000 sentences one request at a time against 32 per request. That's why `embed` takes a list.

Next: vectors in Postgres, and the indexes that make search fast without comparing everything.
