---
title: The plan and the setup
order: 1
---

This tutorial is for backend engineers who want to learn AI engineering by building. The goal is an app like Open WebUI: a chat interface over several models that can also answer questions about your own documents. We'll build only the backend, since that's where the AI engineering happens. There are no users and no auth, and the frontend is `curl`.

Underneath, every "AI feature" here is a backend feature: HTTP calls, streaming, a database, an index, and a bit of careful string building. By the end you'll have written each of those yourself.

## The stack

- **Kotlin and Ktor**, for both the server and the HTTP client. Ktor is built on coroutines, which makes the streaming chapters much simpler than they would be with blocking IO.
- **Ollama** to run models locally. It's free, has no rate limits, and speaks the **OpenAI-compatible API**. Most of the industry speaks that same API: OpenAI itself, vLLM, LM Studio, OpenRouter, Groq. Learn it once and it works everywhere.
- **No LangChain4j or Spring AI.** You'll write the LLM client, the chunker, vector search and RAG yourself, so you know what each step sends and receives. The last chapter rebuilds the RAG part with LangChain4j and compares.
- **Postgres with pgvector** for conversations, vectors and full-text search. One database covers the whole tutorial.

## The plan

| Chapter | What you build | What you learn |
|---|---|---|
| 2 | First LLM call | The chat completions protocol, roles, tokens, statelessness |
| 3 | Streaming | Server-Sent Events, token deltas, `Flow`, cancellation |
| 4 | Conversations | History in Postgres, context windows, trimming and summarising |
| 5 | Many providers | One interface, Ollama/OpenAI/Anthropic, retries, timeouts |
| 6 | Embeddings | What vectors are, cosine similarity, brute-force search |
| 7 | Vector search | pgvector, distance operators, HNSW vs IVFFlat, recall vs speed |
| 8 | Ingestion | Parsing, chunking with overlap, headings as context |
| 9 | RAG | Retrieve, augment, generate; citations; "I don't know"; follow-ups |
| 10 | Hybrid search | Postgres full-text search, Reciprocal Rank Fusion, reranking |
| 11 | Tool calling | Function calling, the agent loop |
| 12 | Evaluation | Hit rate, MRR, answer checks, comparing models |
| 13 | Where to go next | The same RAG in LangChain4j, and what production adds |

## Ollama

Install Ollama from ollama.com, then pull one chat model, one bigger chat model and one embedding model:

```bash
ollama pull llama3.2           # 3B chat model, fast on a laptop
ollama pull qwen2.5:7b         # 7B, slower but much better at RAG and tools
ollama pull nomic-embed-text   # embeddings, 768 dimensions, from chapter 6
curl http://localhost:11434/v1/models
```

The last line is a sanity check: it's the OpenAI-compatible model list, served by Ollama on port 11434. We'll use `llama3.2` for chat because it's quick, and switch to `qwen2.5:7b` where a 3B model isn't good enough. You'll see exactly where that happens and why.

## The Ktor project

Create a project at start.ktor.io or with IntelliJ's Ktor wizard (Gradle, Kotlin DSL). Pick these server plugins:

- Routing
- Content Negotiation with kotlinx.serialization
- Status Pages
- Call Logging

Then make sure `build.gradle.kts` has the client dependencies too. Here's the whole file I used; keep whichever Ktor and Kotlin versions the wizard chose:

```kotlin
val ktor_version = "3.6.1"

plugins {
    kotlin("jvm") version "2.4.21"
    kotlin("plugin.serialization") version "2.4.21"
    application
}

application { mainClass.set("io.ktor.server.netty.EngineMain") }

repositories { mavenCentral() }

kotlin { jvmToolchain(21) }

dependencies {
    implementation("io.ktor:ktor-server-core:$ktor_version")
    implementation("io.ktor:ktor-server-netty:$ktor_version")
    implementation("io.ktor:ktor-server-content-negotiation:$ktor_version")
    implementation("io.ktor:ktor-server-status-pages:$ktor_version")
    implementation("io.ktor:ktor-server-call-logging:$ktor_version")
    implementation("io.ktor:ktor-server-config-yaml:$ktor_version")
    implementation("io.ktor:ktor-serialization-kotlinx-json:$ktor_version")
    implementation("io.ktor:ktor-client-core:$ktor_version")
    implementation("io.ktor:ktor-client-cio:$ktor_version")
    implementation("io.ktor:ktor-client-content-negotiation:$ktor_version")
    implementation("ch.qos.logback:logback-classic:1.5.18")
}
```

`src/main/resources/application.yaml` sets the port and names the module function we'll write next chapter:

```yaml
ktor:
  deployment:
    port: 8090
  application:
    modules:
      - ApplicationKt.module
```

Ktor's default port is 8080, which on many machines is already taken by some other dev server. Every example in this tutorial uses 8090.

## Package layout

The code lives in four packages that grow with the course:

```text
src/main/kotlin/
├── Application.kt   wiring: creates everything, installs routes
├── llm/             provider clients and their wire formats
├── chat/            conversations, history, context windows
├── rag/             embeddings, chunking, search, RAG
├── db/              a small JDBC helper (chapter 4)
└── api/             Ktor routes
```

Keep one rule from the start: **the `api` package never sees a vendor's JSON**. Routes speak your own types, and only `llm` knows what OpenAI's or Anthropic's wire format looks like. That rule is what makes chapter 5 (switching providers) a small change instead of a rewrite.

Postgres arrives in chapter 4, so you don't need Docker yet. Next chapter: your first call to a model, and why it remembers nothing.
