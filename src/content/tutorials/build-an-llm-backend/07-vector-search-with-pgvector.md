---
title: Vector search with pgvector
order: 7
---

Last chapter's in-memory index compared the query with every vector, and lost everything on restart. This chapter moves vectors into Postgres with the **pgvector** extension, then looks at the indexes that make search fast: what they trade away, and how to measure it.

Why Postgres and not a dedicated vector database? For most applications, the vectors belong next to the rest of the data: the documents they came from, the user who owns them, the dates you'll filter by. One database means one backup, one transaction, and joins. Dedicated vector databases earn their place at hundreds of millions of vectors; you'll know when you get there.

## The vector type

The Docker image from chapter 4 already has the extension; it just needs enabling. pgvector adds a column type, `vector(n)`, and three distance operators:

| Operator | Distance | Use with |
|---|---|---|
| `<=>` | cosine distance (1 − cosine similarity) | most text embedding models |
| `<->` | Euclidean (L2) distance | models trained for it |
| `<#>` | negative inner product | normalised vectors, when you want speed |

Everything sorts **ascending by distance**, so the nearest is first: `ORDER BY embedding <=> query LIMIT 5`. To show a similarity score, compute `1 - (embedding <=> query)`.

## Schema

Append to `schema.sql`. A document is one file; it's split into chunks (next chapter), and each chunk gets its own vector.

```sql
CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE IF NOT EXISTS documents (
    id         BIGSERIAL PRIMARY KEY,
    source     TEXT NOT NULL UNIQUE, -- file name or URL
    title      TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS chunks (
    id          BIGSERIAL PRIMARY KEY,
    document_id BIGINT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
    ordinal     INT NOT NULL,           -- position in the document
    content     TEXT NOT NULL,
    embedding   VECTOR(768) NOT NULL    -- must match the embedding model
);

CREATE INDEX IF NOT EXISTS chunks_embedding_idx ON chunks USING hnsw (embedding vector_cosine_ops);
```

`VECTOR(768)` ties the table to one embedding model. If you switch to a model with 1,024 dimensions, inserts fail, which is what you want: vectors from two different models can't be compared, even when their sizes match. Changing the embedding model means re-embedding everything.

The index's `vector_cosine_ops` must match the operator you query with (`<=>`). Query with `<->` and Postgres silently ignores the index and scans the table.

## Bit 1: the store

`rag/VectorStore.kt`. pgvector accepts a vector written as text, `'[0.1,0.2,...]'`, and a `?::vector` cast in the SQL converts the parameter. That's all the JDBC integration we need. (The `pgvector-java` library adds a typed `PGvector` class if you prefer.)

```kotlin
package rag

import db.Db
import kotlinx.serialization.Serializable

@Serializable
data class ChunkHit(
    val chunkId: Long,
    val documentTitle: String,
    val source: String,
    val content: String,
    val score: Double,
)

// pgvector accepts a vector as text: '[0.1,0.2,...]'
fun FloatArray.toPgVector(): String = joinToString(",", "[", "]")
```

Saving a document replaces any previous version of it, in one transaction, so a search never sees a half-updated document:

```kotlin
class VectorStore(private val db: Db) {

    // Replaces any previous version of the same source.
    suspend fun saveDocument(source: String, title: String, chunks: List<String>, vectors: List<FloatArray>): Long =
        db.query { c ->
            c.autoCommit = false
            try {
                c.prepareStatement("DELETE FROM documents WHERE source = ?").use {
                    it.setString(1, source)
                    it.executeUpdate()
                }
                val docId = c.prepareStatement("INSERT INTO documents (source, title) VALUES (?, ?) RETURNING id").use {
                    it.setString(1, source)
                    it.setString(2, title)
                    val rs = it.executeQuery()
                    rs.next()
                    rs.getLong(1)
                }
                c.prepareStatement(
                    "INSERT INTO chunks (document_id, ordinal, content, embedding) VALUES (?, ?, ?, ?::vector)"
                ).use { st ->
                    chunks.zip(vectors).forEachIndexed { i, (text, vector) ->
                        st.setLong(1, docId)
                        st.setInt(2, i)
                        st.setString(3, text)
                        st.setString(4, vector.toPgVector())
                        st.addBatch()
                    }
                    st.executeBatch()
                }
                c.commit()
                docId
            } catch (e: Exception) {
                c.rollback()
                throw e
            } finally {
                c.autoCommit = true // the connection goes back to the pool
            }
        }
```

`ON DELETE CASCADE` on `chunks.document_id` removes the old chunks with the old document. Resetting `autoCommit` in `finally` matters with a pool: the next borrower of this connection would otherwise find it in a surprising state.

Search is one query, with the score computed in SQL:

```kotlin
    suspend fun search(query: FloatArray, k: Int = 5): List<ChunkHit> = db.query { c ->
        c.prepareStatement(
            """
            SELECT ch.id, d.title, d.source, ch.content, 1 - (ch.embedding <=> ?::vector) AS score
            FROM chunks ch JOIN documents d ON d.id = ch.document_id
            ORDER BY ch.embedding <=> ?::vector
            LIMIT ?
            """
        ).use {
            val v = query.toPgVector()
            it.setString(1, v)
            it.setString(2, v)
            it.setInt(3, k)
            val rs = it.executeQuery()
            buildList {
                while (rs.next()) add(ChunkHit(rs.getLong(1), rs.getString(2), rs.getString(3), rs.getString(4), rs.getDouble(5)))
            }
        }
    }
}
```

The `ORDER BY` uses the bare `embedding <=> ?` expression, not the `score` alias. pgvector's index can only serve an `ORDER BY` on the distance operator itself, ascending, with a `LIMIT`. Ordering by `score DESC` gives the same rows but forces a full scan.

## Bit 2: semantic search and a route

A small class that embeds the query with the right prefix and searches. `rag/SemanticSearch.kt`:

```kotlin
package rag

class SemanticSearch(private val embedder: Embedder, private val store: VectorStore) {
    suspend fun search(query: String, k: Int = 5): List<ChunkHit> =
        store.search(embedder.embed(listOf("search_query: $query")).single(), k)
}
```

And a route to try it, `api/SearchRoutes.kt`:

```kotlin
package api

import io.ktor.server.response.*
import io.ktor.server.routing.*
import rag.SemanticSearch

fun Route.searchRoutes(semantic: SemanticSearch) {
    get("/api/search") {
        val q = call.request.queryParameters["q"] ?: throw IllegalArgumentException("missing q")
        val k = call.request.queryParameters["k"]?.toInt() ?: 5
        call.respond(semantic.search(q, k))
    }
}
```

Wire them in `Application.kt`:

```kotlin
    val embedder = OpenAiCompatEmbedder("http://localhost:11434/v1", "nomic-embed-text", dimensions = 768)
    val vectors = VectorStore(db)
    val semantic = SemanticSearch(embedder, vectors)
```

```kotlin
        searchRoutes(semantic)
```

The table is empty until the next chapter fills it. Meanwhile, let's look at the index.

## Exact search vs approximate search

Without an index, `ORDER BY embedding <=> q LIMIT 5` computes the distance to every row and keeps the best five: **exact** k-nearest-neighbour search, like our in-memory version. It's always right, and it's linear in the number of rows.

Vector indexes are **approximate** (ANN, approximate nearest neighbour). They look at a small part of the data and usually, not always, find the true nearest neighbours. The fraction of true top-k results they return is called **recall**. Every ANN index trades recall for speed, and lets you choose the point on that trade-off.

pgvector has two index types.

**IVFFlat** clusters the vectors (k-means) into `lists` groups when you build the index. A query finds the closest cluster centres and scans only those clusters. `ivfflat.probes` sets how many clusters to scan: more probes, better recall, slower.

```text
 IVFFlat: scan only the nearest clusters

   cluster A          cluster B          cluster C
   ·  · ·             · ·· ·              · ·
    ·[A]·  ◀─ probe   · [B] ·   ◀─ probe   ·[C]·    (skipped)
   · ·  ·              · ·  ·             ·  ·
                ▲ query
```

**HNSW** builds a layered graph where each vector links to its near neighbours, with a few long-range links on the upper layers. A query starts at the top, greedily walks toward the query vector, and drops a layer each time it can't get closer. `hnsw.ef_search` sets how many candidates it keeps while walking: more, better recall, slower.

```text
 HNSW: walk a graph, coarse to fine

 layer 2   ●───────────────────●                  few nodes, long links
           │                   │
 layer 1   ●──────●──────●─────●──────●           more nodes
           │      │      │     │      │
 layer 0   ●─●─●──●─●─●──●─●─●─●──●─●─●─●         every vector, short links
                              ▲ query lands here
```

The practical differences:

| | IVFFlat | HNSW |
|---|---|---|
| Build | fast | slow, memory-hungry |
| Needs data before building | yes: clusters are computed from existing rows | no: works on an empty table |
| Inserts after building | fine, but clusters go stale as data drifts | fine, the graph stays good |
| Query knob | `ivfflat.probes` | `hnsw.ef_search` |

## Measuring recall

Numbers beat diagrams. This experiment runs entirely in `psql` (`docker exec -it kchat-pg psql -U kchat`). It creates 100,000 random 768-dimension vectors grouped around 200 "topics", like real embeddings cluster around subjects, plus 100 query vectors:

```sql
-- 200 random "topics"
CREATE TABLE centers AS
SELECT c, array(SELECT random() - 0.5 FROM generate_series(1, 768) WHERE c >= 0) AS center
FROM generate_series(0, 199) c;
-- 100,000 vectors, each a topic plus noise
CREATE TABLE items (id bigint PRIMARY KEY, embedding vector(768));
INSERT INTO items
SELECT i, (SELECT array_agg(center[d] + (random() - 0.5) * 0.6 ORDER BY d) FROM generate_series(1, 768) d)::vector
FROM generate_series(1, 100000) i JOIN centers ON c = i % 200;
-- 100 queries: also topic plus noise
CREATE TABLE queries AS
SELECT q, (SELECT array_agg(center[d] + (random() - 0.5) * 0.6 ORDER BY d) FROM generate_series(1, 768) d)::vector AS embedding
FROM generate_series(1, 100) q JOIN centers ON c = (q * 7) % 200;
```

(The odd `WHERE c >= 0` makes the subquery depend on the outer row, so Postgres computes a new random array per topic instead of one shared array.) That's about a minute and 403 MB.

First, the exact answers, with no index yet. Turn on `\timing`:

```sql
CREATE TABLE truth AS
SELECT q, array(SELECT id FROM items i ORDER BY i.embedding <=> qs.embedding LIMIT 10) AS ids FROM queries qs;
```

Then build an index and measure recall@10: for each query, how many of the true top 10 the index returns:

```sql
CREATE INDEX items_hnsw ON items USING hnsw (embedding vector_cosine_ops);
SET hnsw.ef_search = 40;
SELECT avg((SELECT count(*) FROM unnest(array(SELECT id FROM items i ORDER BY i.embedding <=> qs.embedding LIMIT 10)) x
            WHERE x = ANY(t.ids))) / 10.0 AS recall
FROM queries qs JOIN truth t USING (q);
```

My results (with `maintenance_work_mem` raised to 1 GB for the builds):

| Method | Setting | Recall@10 | Time per query |
|---|---|---|---|
| exact scan | | 1.00 | 219 ms |
| HNSW (build 24 s, 391 MB) | `ef_search = 10` | 0.68 | ~1 ms |
| | `ef_search = 40` (default) | 0.86 | ~1 ms |
| | `ef_search = 100` | 0.88 | ~1 ms |
| | `ef_search = 200` | 0.92 | ~1 ms |
| IVFFlat, 316 lists (build 5.5 s, 392 MB) | `probes = 1` (default) | 0.92 | 0.4 ms |
| | `probes = 10` | 1.00 | 1.6 ms |
| | `probes = 40` | 1.00 | 6.8 ms |

Both indexes are about 200 times faster than the exact scan, and neither is perfect at its default setting. At the default `ef_search`, HNSW missed about one result in seven.

Don't conclude "IVFFlat wins" from this table. My data is 200 tight, well-separated clusters, built for IVFFlat's strategy; real embeddings are far messier, and the clusters an IVFFlat index learned go stale as you add documents about new subjects. HNSW is the usual default because it needs no data up front and keeps its quality as data changes. What to take away:

- **Recall below 1.0 is normal, and invisible.** Nothing tells you a better chunk existed. The only way to know is to measure against exact search, like this.
- **The knobs are per query.** `SET hnsw.ef_search` and `SET ivfflat.probes` apply to the session, so you can spend more on important queries.
- **At our scale, it doesn't matter yet.** A few thousand chunks scan exactly in a few milliseconds. Postgres's planner may even skip the index on a small table, which is fine.

Clean up with `DROP TABLE items, centers, queries, truth;`.

## Filtering

Real queries have conditions: only this user's documents, only this folder, only the last year. With SQL that's a `WHERE` clause and a join, which is the main reason to keep vectors in your database. One trap: an approximate index finds the nearest *k* first, and the filter then removes some of them, so you can get fewer than *k* rows back. pgvector 0.8 added *iterative index scans* (`SET hnsw.iterative_scan = relaxed_order`) that keep scanning until enough rows pass the filter.

## Exercises

1. **`EXPLAIN`.** Run `EXPLAIN ANALYZE` on the search query with the HNSW index, then change the `ORDER BY` to `score DESC`. Find the difference in the plan.
2. **The size of a vector.** 768 floats are 3 KB per chunk, more than most chunks' text. pgvector's `halfvec` type stores 16-bit floats. Convert the column and the index to `halfvec(768)` and measure recall and size again.
3. **Distance and operator mismatch.** Query the HNSW-indexed table with `<->` instead of `<=>` and look at the plan.

Next: filling the table. Parsing documents and cutting them into chunks.
