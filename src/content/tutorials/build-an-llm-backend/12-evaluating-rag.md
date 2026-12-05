---
title: Evaluating RAG
order: 12
---

Every chapter so far ended with a few hand-picked questions that looked right. That's how everyone starts, and it stops working quickly. Change the chunk size and three questions get better while two you didn't try get worse. Switch the model and the answers *read* better; are they more correct? Without numbers, every change is a matter of taste.

An evaluation suite for RAG is the same idea as a test suite: a fixed set of questions with known good answers, a script that runs them, and a score you compare before and after a change. It doesn't have to be big or clever to be useful. Ours is 14 questions, and it found a real bug.

## What to measure

RAG has two stages, and they fail differently, so measure them separately:

```text
 question ──▶ retrieval ──▶ chunks ──▶ generation ──▶ answer
              ▲                         ▲
              did the right chunk       given the chunks, is
              come back, and how high?  the answer correct?
```

**Retrieval**, for each question with a known source:

- **Hit rate@k**: the share of questions where a chunk from the right document is in the top *k*. If it isn't there, no prompt can save the answer.
- **MRR** (mean reciprocal rank): for each question, 1 / the rank of the first right result (1 for first place, 0.5 for second, 0 if missing), averaged. It rewards ranking the right chunk high, not just somewhere.

**Generation**: is the answer correct? This is harder to automate. The simplest check, which we'll use, is whether the answer contains a key phrase. It's crude, and we'll look at exactly how crude.

## The test set

`src/main/resources/eval.json`. Each case has a question, the title of the document that answers it, and phrases a correct answer must contain (any one of them). The last two have no document: the right answer is to decline.

```json
[
  {"question": "Why did the chat server exit with status 141?", "document": "A chat server", "answer": ["SIGPIPE"]},
  {"question": "Which port does the tiny HTTP server listen on?", "document": "A tiny HTTP server", "answer": ["9080"]},
  {"question": "Why was the HTTP server slow under ab until keep-alive was handled?", "document": "A tiny HTTP server", "answer": ["1.0", "new connection"]},
  {"question": "What is hinted handoff?", "document": "Replication", "answer": ["hint"]},
  {"question": "What does a query do when a shard has no live replica?", "document": "Distributed queries", "answer": ["fail", "error", "refuse"]},
  {"question": "Which file holds the catalog's write-ahead log?", "document": "A crash-safe catalog", "answer": ["catalog.wal"]},
  {"question": "How many shards does the cluster use?", "document": "Sharding", "answer": ["12", "twelve"]},
  {"question": "What is the difference between level-triggered and edge-triggered notification?", "document": "A kqueue event loop", "answer": ["edge"]},
  {"question": "Why are closed connections freed later instead of right away?", "document": "Callbacks and continuations", "answer": ["use-after-free", "still"]},
  {"question": "Why doesn't io_uring work in a default Docker container?", "document": "Completion-based IO with io_uring", "answer": ["seccomp"]},
  {"question": "How does retention delete old data?", "document": "Retention", "answer": ["segment"]},
  {"question": "What does read() return on a non-blocking socket with no data?", "document": "Non-blocking sockets", "answer": ["EAGAIN", "EWOULDBLOCK"]},
  {"question": "What is the capital of Australia?", "document": null, "answer": ["don't know"]},
  {"question": "How do I configure Kafka consumer groups?", "document": null, "answer": ["don't know"]}
]
```

Write questions the way users ask them, not the way the documents phrase them. "What does read() return on a non-blocking socket with no data?" is a good test precisely because the answer, `EAGAIN`, isn't in the question. Include the questions that failed during development, and the ones users actually asked, once you have users.

## The runner

`rag/Eval.kt`, a `main` you run from the IDE against the database you ingested in chapter 8:

```kotlin
package rag

import db.Db
import kotlinx.coroutines.flow.toList
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import llm.OpenAiCompatClient

@Serializable
data class EvalCase(val question: String, val document: String?, val answer: List<String>)

fun main() = runBlocking {
    val cases = Json.decodeFromString<List<EvalCase>>(EvalCase::class.java.getResource("/eval.json")!!.readText())
    val db = Db("jdbc:postgresql://localhost:5432/kchat", "kchat", "kchat")
    val store = VectorStore(db)
    val semantic = SemanticSearch(OpenAiCompatEmbedder("http://localhost:11434/v1", "nomic-embed-text", 768), store)
    val hybrid = HybridSearch(semantic, store)
    val retrievers = mapOf<String, suspend (String, Int) -> List<ChunkHit>>(
        "semantic" to { q, k -> semantic.search(q, k) },
        "keyword" to { q, k -> store.keywordSearch(q, k) },
        "hybrid" to { q, k -> hybrid.search(q, k) },
    )
```

Retrieval first, for each search method:

```kotlin
    // 1. Retrieval: is a chunk from the right document in the top 5, and how high?
    val answerable = cases.filter { it.document != null }
    println("retrieval over ${answerable.size} questions, k = 5")
    for ((name, search) in retrievers) {
        var hits = 0
        var reciprocalRanks = 0.0
        for (case in answerable) {
            val rank = search(case.question, 5).indexOfFirst { it.documentTitle == case.document }
            if (rank >= 0) { hits++; reciprocalRanks += 1.0 / (rank + 1) }
        }
        println("  %-8s  hit rate %5.1f%%   MRR %.2f".format(name, 100.0 * hits / answerable.size, reciprocalRanks / answerable.size))
    }
```

Then the full RAG pipeline, answers included, for each chat model. Failures print with the start of the answer, because the misses are where you learn things:

```kotlin
    // 2. Answers: does the generated answer contain an expected phrase?
    val llm = OpenAiCompatClient("http://localhost:11434/v1")
    for (model in listOf("llama3.2", "qwen2.5:7b")) {
        val rag = RagService(hybrid::search, llm, model)
        var correct = 0
        for (case in cases) {
            val answer = rag.answer(case.question, rag.retrieve(case.question)).toList().joinToString("")
            val ok = case.answer.any { answer.contains(it, ignoreCase = true) }
            if (ok) correct++ else println("  [$model] MISS: ${case.question}\n      ${answer.take(160).replace("\n", " ")}")
        }
        println("answers, $model: $correct / ${cases.size}")
    }
}
```

The three retrievers are wrapped in lambdas because `hybrid.search` has a third parameter with a default, and a bare `hybrid::search` reference only adapts to a two-argument function type when it's passed straight to a parameter of that type, as in `RagService(hybrid::search, ...)`.

## The first run found a bug

This is the output of my first run, with chapter 10's keyword search as I first wrote it, using `websearch_to_tsquery`:

```text
retrieval over 12 questions, k = 5
  semantic  hit rate 100.0%   MRR 0.94
  keyword   hit rate  50.0%   MRR 0.50
  hybrid    hit rate 100.0%   MRR 0.94
```

Keyword search found the right document for half the questions. On my hand-picked one-word tests (`SO_NOSIGPIPE`, `fsync`) it had worked perfectly, so I'd never have noticed. A question like "Which file holds the catalog's write-ahead log?" requires *every* word to appear in a chunk, and none has them all. Switching to OR semantics (the version in chapter 10) gave:

```text
retrieval over 12 questions, k = 5
  semantic  hit rate 100.0%   MRR 0.94
  keyword   hit rate  91.7%   MRR 0.74
  hybrid    hit rate 100.0%   MRR 0.92
```

That's what an eval is for. It also says something less flattering: on natural-language questions, hybrid search isn't better than semantic search here (MRR 0.92 vs 0.94). Its value is on the exact-term queries this set doesn't contain. Which suggests the next thing to add to the test set.

## Models compared

Same retrieval (hybrid), two models:

```text
  [llama3.2] MISS: Why was the HTTP server slow under ab until keep-alive was handled?
      I don't know based on these documents.
  [llama3.2] MISS: Which file holds the catalog's write-ahead log?
      [1]
  [llama3.2] MISS: How many shards does the cluster use?
      I don't know based on these documents.
  [llama3.2] MISS: Why are closed connections freed later instead of right away?
      According to [1], closed connections are freed later instead of right away because if handling the first closes and frees the connection, the second event's `ud
  [llama3.2] MISS: What does read() return on a non-blocking socket with no data?
      I don't know based on these documents.
answers, llama3.2: 9 / 14
answers, qwen2.5:7b: 14 / 14
```

Retrieval had found the right document for every one of these questions, so every `llama3.2` miss is a generation failure: the answer was in the prompt and the 3B model didn't use it. Three times it said "I don't know" with the answer in front of it; once it replied with just `[1]`. The 7B model answered all 14. On a laptop, that's the difference between a demo and something useful, and it's why chapter 11's agent uses `qwen2.5:7b`.

Now read the fourth miss again. "If handling the first closes and frees the connection, the second event's `udata`..." is the *right* answer, describing a use-after-free without using that word. My check was too strict. Keyword checks give false failures (a correct answer phrased differently) and false passes ("hint" appears in plenty of wrong answers about hinted handoff). They're still worth having, because they're free, fast and deterministic, but read the failures before believing the score.

## LLM-as-judge

The usual next step is to let a model grade the answers: give it the question, a reference answer, the generated answer, and a rubric, and ask for a verdict.

```text
Question: Why are closed connections freed later instead of right away?
Reference: A second event in the same batch may still point at the connection;
           freeing it immediately causes a use-after-free.
Answer: <generated answer>

Does the answer state the same facts as the reference? It may use different words.
Reply PASS or FAIL, then one sentence explaining why.
```

A judge handles paraphrase, and it can check things a string match can't, like **faithfulness**: whether every claim in the answer is supported by the retrieved sources, which is how you catch a model mixing in what it "knows". Libraries like Ragas and DeepEval package these metrics. The cautions: use a judge at least as strong as the model being judged, keep its temperature at 0, and check its verdicts by hand on a sample before trusting it. A judge is a model too.

## Run it every time

Some practical notes from running this:

- **Results vary a little between runs**, even at temperature 0. Across my runs, `llama3.2` scored 8 and 9 out of 14 with the same setup. Small differences on a small set are noise. Grow the set before trusting a 1-point change.
- **It's slow and that's fine.** Retrieval-only evaluation takes seconds; run it on every change to chunking or search. The full answer run takes minutes; run it before switching models or prompts.
- **Keep the failures.** Every bug a user reports becomes a new case. After a few months the eval set is the most valuable artifact in the project: it's your definition of "working".

## Exercises

1. **Exact-term cases.** Add five questions that hinge on an identifier (`SO_NOSIGPIPE`, `EV_CLEAR`, `catalog.wal`) and re-run the retrieval comparison. Does hybrid pull ahead?
2. **Chunk-size sweep.** Re-ingest with chunk sizes 400 and 3000 (chapter 8's exercise) and compare hit rate and MRR. Then compare *answer* accuracy too; they don't always move together.
3. **A judge.** Implement the judge prompt above with `qwen2.5:7b`, run it on the 14 answers from `llama3.2`, and compare its verdicts with the keyword check and with your own reading.
4. **Abstention rate.** Add five more questions the documents can't answer. A model that says "I don't know" too rarely makes things up; one that says it too often (like `llama3.2` above) is useless. Track both.

Next, the last chapter: the same pipeline in LangChain4j, and what production systems add.
