---
title: Hybrid search
order: 10
---

Embeddings are good at meaning and bad at exact strings. Ask for `SO_NOSIGPIPE` or the number `1048180` and an embedding model sees a vaguely technical token soup; the chunk that contains exactly that string may not rank at all. Engineers search for exact strings all the time: error codes, function names, config keys, ticket numbers.

Old-fashioned keyword search is the opposite: it matches strings exactly and knows nothing about meaning. **Hybrid search** runs both and merges the results. This chapter adds Postgres full-text search, merges with Reciprocal Rank Fusion, and takes a short look at reranking.

## Postgres full-text search

Postgres turns text into a `tsvector`: a sorted list of normalised words (*lexemes*), with stop words like "the" removed and words reduced to their stem, so "flushes", "flushed" and "flushing" all match `flush`:

```sql
SELECT to_tsvector('english', 'The server flushes buffered writes');
```

```text
'buffer':4 'flush':3 'server':2 'write':5
```

A query becomes a `tsquery`, and `@@` tests whether they match. Append to `schema.sql`:

```sql
-- Full-text search: Postgres keeps this column up to date on every insert/update.
ALTER TABLE chunks ADD COLUMN IF NOT EXISTS tsv TSVECTOR
    GENERATED ALWAYS AS (to_tsvector('english', content)) STORED;

CREATE INDEX IF NOT EXISTS chunks_tsv_idx ON chunks USING gin (tsv);
```

A generated column means the application never has to remember to update it. The GIN index is an inverted index: for each lexeme, the list of rows that contain it, which is the same structure Elasticsearch and Lucene use.

## Bit 1: keyword search

Add to `VectorStore`:

```kotlin
    // Keyword search. Any of the query's words may match (OR); chunks with more
    // of them, closer together, rank higher. Stop words like "the" are dropped.
    suspend fun keywordSearch(query: String, k: Int = 5): List<ChunkHit> = db.query { c ->
        c.prepareStatement(
            """
            SELECT ch.id, d.title, d.source, ch.content, ts_rank_cd(ch.tsv, q) AS score
            FROM chunks ch JOIN documents d ON d.id = ch.document_id,
                 to_tsquery('english', replace(plainto_tsquery('english', ?)::text, '&', '|')) q
            WHERE ch.tsv @@ q
            ORDER BY score DESC
            LIMIT ?
            """
        ).use {
            it.setString(1, query)
            it.setInt(2, k)
            val rs = it.executeQuery()
            buildList {
                while (rs.next()) add(ChunkHit(rs.getLong(1), rs.getString(2), rs.getString(3), rs.getString(4), rs.getDouble(5)))
            }
        }
    }
```

That `replace(... '&', '|')` line needs explaining, because I got it wrong first. Postgres's query parsers (`plainto_tsquery`, `websearch_to_tsquery`) **AND** all the words together:

```sql
SELECT plainto_tsquery('english', 'Which file holds the catalog''s write-ahead log?');
```

```text
'file' & 'hold' & 'catalog' & 'write-ahead' & 'write' & 'ahead' & 'log'
```

That's right for a search box where users type two keywords. For a full question, it means a chunk must contain *every* word, and most questions use a word or two the answer doesn't. My first version used `websearch_to_tsquery`, and on the test set of chapter 12 keyword search found the right document for only **50%** of the questions. Rewriting the `&`s into `|`s turns it into "any of these words", and `ts_rank_cd` still ranks chunks with more of the words, closer together, higher. Same test set: **92%**.

`ts_rank_cd` isn't BM25, the ranking function search engines use. It doesn't know that "catalog" is rarer, and so more telling, than "file". For BM25 inside Postgres there are extensions (ParadeDB's `pg_search`, for one); for an introduction, `ts_rank_cd` is enough.

## Bit 2: Reciprocal Rank Fusion

Now we have two ranked lists and need one. You can't just add the scores: cosine similarity sits between 0.5 and 0.8 for this model, and `ts_rank_cd` between 0.001 and 0.3. They're not on the same scale and not even the same kind of number.

**Reciprocal Rank Fusion** (RRF) ignores the scores and uses only the ranks. Every list gives each of its results `1 / (k + rank)` points; a chunk's total is the sum over the lists it appears in.

```text
                      semantic rank   keyword rank   RRF score (k = 60)
 chunk A                    1              -          1/61         = 0.0164
 chunk B                    2              1          1/62 + 1/61  = 0.0325
 chunk C                    -              2                 1/62  = 0.0161
```

Chunk B wins: second by meaning and first by keyword beats first in just one list. `k = 60` comes from the original paper and damps the difference between rank 1 and rank 2, so agreement between lists counts for more than winning one of them.

`rag/HybridSearch.kt`:

```kotlin
package rag

import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope

// Reciprocal Rank Fusion: each list votes 1 / (k + rank) for every chunk it returned.
// Ranks only, never raw scores, so cosine and ts_rank never have to be compared.
fun reciprocalRankFusion(lists: List<List<ChunkHit>>, k: Int = 60): List<ChunkHit> {
    val scores = mutableMapOf<Long, Double>()
    val hits = mutableMapOf<Long, ChunkHit>()
    for (list in lists) {
        list.forEachIndexed { rank, hit ->
            scores.merge(hit.chunkId, 1.0 / (k + rank + 1), Double::plus) // rank is 0-based
            hits.putIfAbsent(hit.chunkId, hit)
        }
    }
    return scores.entries
        .sortedByDescending { it.value }
        .map { (id, score) -> hits.getValue(id).copy(score = score) }
}

class HybridSearch(private val semantic: SemanticSearch, private val store: VectorStore) {
    suspend fun search(query: String, k: Int = 5, candidates: Int = 20): List<ChunkHit> = coroutineScope {
        val byMeaning = async { semantic.search(query, candidates) }
        val byKeyword = async { store.keywordSearch(query, candidates) }
        reciprocalRankFusion(listOf(byMeaning.await(), byKeyword.await())).take(k)
    }
}
```

Each search fetches 20 candidates, more than the final 5, so a chunk ranked 8th by meaning and 1st by keyword still makes it into the fusion. The two searches run in parallel with `async`: one waits for the embedding model, the other for Postgres.

## Bit 3: compare all three

Give the search route a `mode` parameter. `api/SearchRoutes.kt`:

```kotlin
package api

import io.ktor.server.response.*
import io.ktor.server.routing.*
import rag.HybridSearch
import rag.SemanticSearch
import rag.VectorStore

fun Route.searchRoutes(semantic: SemanticSearch, vectors: VectorStore, hybrid: HybridSearch) {
    get("/api/search") {
        val q = call.request.queryParameters["q"] ?: throw IllegalArgumentException("missing q")
        val k = call.request.queryParameters["k"]?.toInt() ?: 5
        val hits = when (call.request.queryParameters["mode"] ?: "semantic") {
            "semantic" -> semantic.search(q, k)
            "keyword" -> vectors.keywordSearch(q, k)
            "hybrid" -> hybrid.search(q, k)
            else -> throw IllegalArgumentException("mode must be semantic, keyword or hybrid")
        }
        call.respond(hits)
    }
}
```

And in `Application.kt`, hybrid search also becomes the retriever for RAG. That's the one-line change promised last chapter:

```kotlin
    val semantic = SemanticSearch(embedder, vectors)
    val hybrid = HybridSearch(semantic, vectors)
    val rag = RagService(hybrid::search, llm, model)
```

```kotlin
        searchRoutes(semantic, vectors, hybrid)
```

## Try it

```bash
curl -s -G localhost:8090/api/search --data-urlencode 'q=SO_NOSIGPIPE' --data-urlencode mode=hybrid --data-urlencode k=3
```

I searched for exact terms from the documents and counted how many of the top 5 results actually contain the term, and where the first one ranked:

| Query | Semantic | Keyword | Hybrid |
|---|---|---|---|
| `1048180` (bytes queued when a slow client was dropped) | 0 of 5 | 1, ranked 1st | 1, ranked 1st |
| `reap` (the function that frees closed connections) | 0 of 5 | 2, ranked 1st | 2, ranked 2nd |
| `SO_NOSIGPIPE` | 1, ranked 2nd | 1, ranked 1st | 1, ranked 1st |
| `fsync` | 1, ranked 1st | 5, ranked 1st | 4, ranked 1st |

For exact terms, semantic search alone often finds nothing at all, and hybrid finds what keyword search finds.

The other direction has a cost, though. For a question in ordinary words, "how do I keep a slow reader from eating all my memory":

| Rank | Semantic | Hybrid |
|---|---|---|
| 1 | Write buffering and backpressure: "Backpressure: stop reading from a client that doesn't read..." | A chat server (intro) |
| 2 | Compaction | A chat server (demo session) |
| 3 | Write buffering and backpressure: "Give each connection an output buffer..." | Buffering writes |
| 4 | The catalog and pruning | Write buffering and backpressure: "Give each connection an output buffer..." |

Semantic search nailed it. Keyword search, matching any of the words, loved the chat-server chapter, which says "slow" and "client" many times, and fusion let those chunks push the best answer out of the top 5. On the whole test set of chapter 12, hybrid and semantic search both found the right document for 12 of 12 questions, with hybrid ranking it slightly lower on average.

So the honest summary: **hybrid search rescues the exact-term queries that semantic search fails completely, and it can cost a little on natural-language questions.** Whether that trade is worth it depends on what your users type, which is exactly what chapter 12 teaches you to measure. A reranker, next, is the usual way to get the recall of hybrid search without its ordering mistakes.

## A short look at reranking

Both our searches are fast because they never look at the query and a document *together*. The embedding of each chunk was computed at ingestion time, without knowing the question. A **reranker** (a *cross-encoder*) reads the question and one candidate together and scores how well that candidate answers it. That's slower, and noticeably better at ordering. The standard pipeline:

```text
 hybrid search: 20 candidates (fast, rough)  ──▶  reranker: best 5 (slow, precise)  ──▶  prompt
```

Dedicated reranker models (Cohere Rerank, the `bge-reranker` family, Jina) do this in tens of milliseconds for 20 candidates. Ollama has no rerank endpoint, so to see the idea, we can use the chat model as a crude reranker: ask it to rate each candidate from 0 to 10. `rag/LlmReranker.kt`:

```kotlin
package rag

import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import llm.ChatMessage
import llm.LlmProvider
import llm.LlmRequest

// A poor man's cross-encoder: the LLM reads the question and one passage
// together and rates how well the passage answers it.
class LlmReranker(private val llm: LlmProvider, private val model: String) {

    suspend fun rerank(question: String, hits: List<ChunkHit>, k: Int = 5): List<ChunkHit> = coroutineScope {
        hits.map { hit -> async { hit.copy(score = score(question, hit.content)) } }
            .awaitAll()
            .sortedByDescending { it.score }
            .take(k)
    }

    private suspend fun score(question: String, passage: String): Double {
        val prompt = """Question: $question
            |
            |Passage:
            |$passage
            |
            |How well does the passage answer the question? Reply with one number from 0 (not at all) to 10 (fully).""".trimMargin()
        val reply = llm.complete(LlmRequest(model = model, messages = listOf(ChatMessage("user", prompt)), temperature = 0.0, maxTokens = 5))
        return Regex("""\d+""").find(reply.content)?.value?.toDouble() ?: 0.0
    }
}
```

On "Why did the chat server suddenly exit with status 141?", with `qwen2.5:7b` reranking 20 hybrid candidates:

```text
hybrid top 3:
  0.0328  At this point my test went like this: three clients chat, a slow clien
  0.0315  An echo server only ever talks to the client in front of it. A **chat
  0.0300  Run the 20 MB test again, this time printing the server's memory while
reranked top 3:
   8.0  At this point my test went like this: three clients chat, a slow clien
   6.0  ```c
   4.0  Run the server and open two `nc` sessions. Type in the first one: it e
rerank took 53656 ms for 20 candidates
```

It agreed with hybrid search on the best chunk, and it took **54 seconds**: 20 full LLM calls on a laptop. That's why real systems use small dedicated reranker models instead. The idea is the same; the cost is a thousand times lower. Rerank when your evaluation shows the right chunk is usually *in* the top 20 but not in the top 5.

## Exercises

1. **Weighted fusion.** Give the keyword list a weight: `w / (k + rank)`. Try 0.5 and 2.0 on the queries above. When would you want each?
2. **Phrase search.** `websearch_to_tsquery` supports `"quoted phrases"` and `-exclusions`. Add a `mode=advanced` that passes the user's query to it unchanged, for people who type search syntax.
3. **Another language.** `'english'` sets the stemmer and stop words. If your documents are in French, use `'french'`, and think about what happens with a mix.

Next: letting the model decide when to search, by giving it tools.
