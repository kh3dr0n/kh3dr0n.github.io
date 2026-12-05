---
title: Where to go next
order: 13
---

You've built, by hand, everything an LLM framework does for a RAG app: a client for the chat API, streaming, conversation memory, embeddings, a vector store, a chunker, retrieval, prompt assembly, tool calling and an eval. Now it's worth seeing what a framework gives you, because in a real project you'll often use one. This chapter rebuilds the RAG pipeline with **LangChain4j**, a widely used Java/Kotlin LLM library, and compares.

## The same RAG in LangChain4j

Add the core library and its Ollama module to `build.gradle.kts`:

```kotlin
    implementation("dev.langchain4j:langchain4j:1.24.1")
    implementation("dev.langchain4j:langchain4j-ollama:1.24.1")
```

`compare/LangChainRag.kt`. The interface is the whole API: LangChain4j generates an implementation that builds the prompt, retrieves, calls the model and returns the text.

```kotlin
package compare

import dev.langchain4j.data.document.loader.FileSystemDocumentLoader
import dev.langchain4j.data.document.splitter.DocumentSplitters
import dev.langchain4j.data.segment.TextSegment
import dev.langchain4j.model.ollama.OllamaChatModel
import dev.langchain4j.model.ollama.OllamaEmbeddingModel
import dev.langchain4j.rag.content.retriever.EmbeddingStoreContentRetriever
import dev.langchain4j.service.AiServices
import dev.langchain4j.service.SystemMessage
import dev.langchain4j.store.embedding.EmbeddingStoreIngestor
import dev.langchain4j.store.embedding.inmemory.InMemoryEmbeddingStore
import java.nio.file.Path

interface Assistant {
    @SystemMessage("Answer only from the provided information. If it isn't there, say you don't know.")
    fun answer(question: String): String
}
```

The models and an in-memory vector store:

```kotlin
fun main(args: Array<String>) {
    val chat = OllamaChatModel.builder()
        .baseUrl("http://localhost:11434").modelName("qwen2.5:7b").temperature(0.0).build()
    val embeddings = OllamaEmbeddingModel.builder()
        .baseUrl("http://localhost:11434").modelName("nomic-embed-text").build()
    val store = InMemoryEmbeddingStore<TextSegment>()
```

Ingestion, with the same chunk size and overlap as chapter 8:

```kotlin
    // Load, split, embed, store: chapters 6 to 8 in one call.
    EmbeddingStoreIngestor.builder()
        .documentSplitter(DocumentSplitters.recursive(1200, 200))
        .embeddingModel(embeddings)
        .embeddingStore(store)
        .build()
        .ingest(FileSystemDocumentLoader.loadDocumentsRecursively(Path.of(args[0])))
```

And RAG:

```kotlin
    // Retrieve, augment, generate: chapter 9.
    val assistant = AiServices.builder(Assistant::class.java)
        .chatModel(chat)
        .contentRetriever(
            EmbeddingStoreContentRetriever.builder()
                .embeddingStore(store).embeddingModel(embeddings).maxResults(5).build()
        )
        .build()

    println(assistant.answer("Why did the chat server exit with status 141?"))
}
```

About 40 lines, against the several hundred you wrote. Run it with the folder of markdown files as the argument (I used the same tutorials folder as chapter 8). It took about 11 seconds, ingestion included, and answered:

> From the provided information, the chat server exits with status 141 due to a client being too slow. The server handles slow clients by disconnecting them when their output buffer exceeds a certain limit [...]

Wrong. Status 141 is `SIGPIPE`, which your version answered correctly with the *smaller* model back in chapter 9. Same documents, same embedding model, same chunk size, a better chat model, and a worse answer.

## What the framework hid

I didn't test each difference separately (that's exercise 1), but these are the suspects, and each is something you now know to look for:

- **No task prefixes.** `nomic-embed-text` expects `search_document:` and `search_query:` (chapter 6). LangChain4j sends the text as it is, so questions and passages land less close together than they should.
- **No chunk headers.** Your chunks start with `A chat server > ...` (chapter 8). Here a chunk is a bare slice of text that doesn't say which document or section it came from.
- **A different prompt.** LangChain4j appends the sources *after* the question, under "Answer using the following information:", without numbers, so there are no citations to check. You can see the template in its `DefaultContentInjector`.
- **Markdown read as plain text.** The splitter knows paragraphs and sentences, not headings or code blocks.

None of this is a flaw you can't fix. Every piece is replaceable: a custom `DocumentSplitter`, a `ContentInjector` with your own prompt, a `PgVectorEmbeddingStore` instead of the in-memory one, a `QueryTransformer` for follow-up questions (chapter 9), and so on. But you have to know that each piece is there and matters, and the defaults won't tell you. That's the real payoff of building it by hand once: when the framework's answer is wrong, you know where to look.

So which should you use? A reasonable rule: use a framework when its defaults fit and you want its integrations (dozens of model providers, vector stores and document loaders), and write the pipeline yourself when retrieval quality is the product, which for a documentation assistant it usually is. Either way, keep chapter 12's eval and run it on both.

## What production adds

What you built is the core. A production system adds a ring of the usual backend work around it, plus some things specific to LLMs:

- **Users and permissions.** Every chunk needs an owner or an access list, and every search must filter on it. Filtering *after* retrieving the top 5 can leave nothing; filter in the SQL.
- **Ingestion as a pipeline.** Real documents are PDFs, HTML, slides and wikis. Parsing them well is a project of its own. Ingest in a background job queue, re-ingest when a document changes (hash the content), and delete chunks when it's removed.
- **Caching.** Identical embeddings are free to cache by text hash. Some providers also cache long prompt prefixes for you (prompt caching), which helps when the system prompt and sources repeat.
- **Cost and limits.** Count tokens per request and per user, set budgets, and expect 429s (chapter 5's retries). Log the model, tokens and latency of every call.
- **Observability.** Log what was retrieved and what prompt was sent for every answer. When a user says an answer was wrong, that log is the only way to tell a retrieval problem from a generation problem (chapter 9). Tools like Langfuse and OpenTelemetry's GenAI conventions standardise this.
- **Safety.** Prompt injection through documents (chapter 9) and tools that act (chapter 11) need limits: least-privilege tools, confirmation before anything irreversible, and output checks.
- **Evaluation in CI.** Chapter 12's suite, run on every change to the prompt, the chunker or the model, with the results stored so you can compare over time.

## Exercises

1. **Fix the LangChain4j version.** Add the nomic prefixes (a small `EmbeddingModel` wrapper), headers on each segment, and a `ContentInjector` with chapter 9's prompt. Does the status-141 answer become correct? Which change mattered most?
2. **Run the eval on it.** Wrap the `Assistant` in a `suspend (String) -> String` and run chapter 12's answer check against it.
3. **Streaming with LangChain4j.** Switch to `OllamaStreamingChatModel` and a `TokenStream` return type, and serve it through chapter 3's SSE route.
4. **Rerank properly.** Replace chapter 10's slow LLM reranker with a cross-encoder model (for example through a small Python service or a hosted rerank API), and measure the eval before and after.
5. **A UI.** Point Open WebUI, or any OpenAI-compatible chat client, at your server. Which endpoint shapes from chapter 2 would you need to expose?

That's the course. You started with one HTTP request to a model on your laptop, and you now have a backend that streams, remembers, searches by meaning and by keyword, cites its sources, uses tools, and can tell you with numbers whether a change made it better. That last part is what makes the rest improvable.
