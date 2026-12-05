---
title: Conversations and context windows
order: 4
---

So far the client sends the whole history with every request. A real chat app keeps the history on the server: the client sends only the new message, and the backend decides what the model sees. That decision is the interesting part, because history can't grow forever. Every model has a **context window**, a maximum number of tokens it can read at once, and the prompt plus the answer must fit inside it.

This chapter stores conversations in Postgres, shows what happens when one outgrows the window (it's worse than an error), and fixes it with a token budget and a running summary.

## Postgres

Start Postgres with the pgvector extension already installed. We won't need vectors until chapter 7, but it's the same database:

```bash
docker run -d --name kchat-pg -p 5432:5432 \
  -e POSTGRES_USER=kchat -e POSTGRES_PASSWORD=kchat -e POSTGRES_DB=kchat \
  pgvector/pgvector:pg17
```

Add the JDBC driver and a connection pool to `build.gradle.kts`:

```kotlin
    implementation("org.postgresql:postgresql:42.7.7")
    implementation("com.zaxxer:HikariCP:6.3.0")
```

The schema goes in `src/main/resources/schema.sql`. The app runs it at startup, and `IF NOT EXISTS` makes that safe to repeat. (A real project would use Flyway or Liquibase. Here, one file keeps the focus elsewhere.)

```sql
CREATE TABLE IF NOT EXISTS conversations (
    id                 UUID PRIMARY KEY,
    title              TEXT NOT NULL,
    summary            TEXT,              -- running summary of old messages
    summarized_through BIGINT NOT NULL DEFAULT 0, -- last message id folded into it
    created_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS messages (
    id              BIGSERIAL PRIMARY KEY,
    conversation_id UUID NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    role            TEXT NOT NULL,
    content         TEXT NOT NULL,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS messages_conversation_idx ON messages (conversation_id, id);
```

The `summary` and `summarized_through` columns are for later in this chapter. Ignore them for now.

## Bit 1: a tiny JDBC helper

`db/Db.kt`. We use plain JDBC rather than an ORM so the SQL stays visible; vector search in chapter 7 is easier to understand that way.

```kotlin
package db

import com.zaxxer.hikari.HikariConfig
import com.zaxxer.hikari.HikariDataSource
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import java.sql.Connection

class Db(url: String, user: String, password: String) {
    private val pool = HikariDataSource(HikariConfig().apply {
        jdbcUrl = url
        username = user
        this.password = password
        maximumPoolSize = 10
    })

    // JDBC blocks, so every query runs on the IO dispatcher, never on Ktor's event loop.
    suspend fun <T> query(block: (Connection) -> T): T =
        withContext(Dispatchers.IO) { pool.connection.use(block) }

    fun migrate() {
        val sql = javaClass.getResource("/schema.sql")!!.readText()
        pool.connection.use { it.createStatement().execute(sql) }
    }
}
```

The comment is the important line. Ktor serves requests on a handful of threads. A blocking JDBC call on one of them stalls every request that thread is serving. `Dispatchers.IO` is a thread pool meant for blocking calls, so the waiting happens there.

## Bit 2: the conversation store

`chat/ConversationStore.kt`:

```kotlin
package chat

import db.Db
import kotlinx.serialization.Serializable
import java.util.UUID

@Serializable
data class StoredMessage(val id: Long, val role: String, val content: String)

data class Conversation(val id: UUID, val title: String, val summary: String?, val summarizedThrough: Long)

class ConversationStore(private val db: Db) {

    suspend fun create(title: String): UUID = db.query { c ->
        val id = UUID.randomUUID()
        c.prepareStatement("INSERT INTO conversations (id, title) VALUES (?, ?)").use {
            it.setObject(1, id)
            it.setString(2, title)
            it.executeUpdate()
        }
        id
    }

    suspend fun find(id: UUID): Conversation? = db.query { c ->
        c.prepareStatement("SELECT title, summary, summarized_through FROM conversations WHERE id = ?").use {
            it.setObject(1, id)
            val rs = it.executeQuery()
            if (rs.next()) Conversation(id, rs.getString(1), rs.getString(2), rs.getLong(3)) else null
        }
    }

    suspend fun addMessage(conversationId: UUID, role: String, content: String): Long = db.query { c ->
        c.prepareStatement(
            "INSERT INTO messages (conversation_id, role, content) VALUES (?, ?, ?) RETURNING id"
        ).use {
            it.setObject(1, conversationId)
            it.setString(2, role)
            it.setString(3, content)
            val rs = it.executeQuery()
            rs.next()
            rs.getLong(1)
        }
    }

    // Messages with id > afterId, oldest first.
    suspend fun messages(conversationId: UUID, afterId: Long = 0): List<StoredMessage> = db.query { c ->
        c.prepareStatement(
            "SELECT id, role, content FROM messages WHERE conversation_id = ? AND id > ? ORDER BY id"
        ).use {
            it.setObject(1, conversationId)
            it.setLong(2, afterId)
            val rs = it.executeQuery()
            buildList { while (rs.next()) add(StoredMessage(rs.getLong(1), rs.getString(2), rs.getString(3))) }
        }
    }

    suspend fun saveSummary(conversationId: UUID, summary: String, throughId: Long) = db.query { c ->
        c.prepareStatement("UPDATE conversations SET summary = ?, summarized_through = ? WHERE id = ?").use {
            it.setString(1, summary)
            it.setLong(2, throughId)
            it.setObject(3, conversationId)
            it.executeUpdate()
        }
    }
}
```

## What happens when history doesn't fit

Before writing the context logic, it's worth seeing the problem. `ollama ps` shows the context window a loaded model got on your machine (Ollama picks it from available memory):

```text
NAME               ID              SIZE      PROCESSOR    CONTEXT    RUNNER
llama3.2:latest    a80c4f17acd5    6.0 GB    100% GPU     32768      llamacpp
```

32,768 tokens here. I sent a conversation that starts with a name and a rule, followed by rounds of about 7,000 tokens of filler each, and asked for the name at the end:

```text
system:    The secret word is PAPAYA. Always end every answer with the secret word.
user:      My name is Marwen.
assistant: Nice to meet you, Marwen. PAPAYA
user:      Remember this text: Line 0: the quick brown fox ... (×N rounds)
assistant: OK. PAPAYA
user:      What is my name?
```

| Filler rounds | prompt_tokens | Answer |
|---|---|---|
| 0 | 76 | Your name is Marwen. PAPAYA |
| 3 | 21,136 | Your name is Marwen. PAPAYA |
| 5 | 28,139 | I don't have any information about your name. Our conversation just started ... |

Look at the last row. The conversation was about 35,000 tokens, but `prompt_tokens` says 28,139. Ollama **silently cut the oldest part** to make it fit. No error, no warning; the model simply lost the name. Other servers behave differently: OpenAI and Anthropic return an error when the prompt is too long. Either way, it's the backend's job to decide what to drop before that happens.

## Bit 3: a token budget

The fix has two parts:

1. **Budget.** Give history a fixed token budget, well under the window, leaving room for the system prompt, the answer, and (from chapter 9) retrieved documents.
2. **Summarise what falls out.** When history exceeds the budget, fold the oldest messages into a running summary, and send the summary instead of those messages.

Counting tokens exactly needs the model's tokenizer. For a budget, an estimate is enough: about 4 characters per token for English. The filler above was 27,500 characters per round and cost about 7,000 tokens, so the estimate is close.

`chat/ContextBuilder.kt`:

```kotlin
package chat

import llm.ChatCompletionRequest
import llm.ChatMessage
import llm.OpenAiCompatClient

// About 4 characters per token for English text. Good enough for a budget.
fun estimateTokens(text: String): Int = text.length / 4 + 4 // +4 for the role and formatting

class ContextBuilder(
    private val llm: OpenAiCompatClient,
    private val store: ConversationStore,
    private val model: String,
    private val budgetTokens: Int = 6_000, // history budget, well under the model's window
) {
    suspend fun build(conversation: Conversation, systemPrompt: String): List<ChatMessage> {
        var summary = conversation.summary
        var history = store.messages(conversation.id, afterId = conversation.summarizedThrough)

        if (history.sumOf { estimateTokens(it.content) } > budgetTokens) {
            val keep = newestThatFit(history, budgetTokens / 2)
            val old = history.dropLast(keep.size)
            summary = summarize(summary, old)
            store.saveSummary(conversation.id, summary, throughId = old.last().id)
            history = keep
        }

        return buildList {
            add(ChatMessage("system", systemPrompt))
            if (summary != null) add(ChatMessage("system", "Summary of the earlier conversation:\n$summary"))
            history.forEach { add(ChatMessage(it.role, it.content)) }
        }
    }

    // Walk back from the newest message until the budget is used. Always keep the last one.
    private fun newestThatFit(history: List<StoredMessage>, budget: Int): List<StoredMessage> {
        var used = 0
        val fit = history.asReversed().takeWhile { m ->
            used += estimateTokens(m.content)
            used <= budget
        }
        return history.takeLast(maxOf(fit.size, 1))
    }
```

Two design choices to notice:

- **When it summarises, it keeps only half the budget.** If it trimmed to exactly the budget, the very next message would push it over again, and every turn would cost an extra LLM call to re-summarise. Dropping to half leaves room for several turns before the next summary.
- **The summary is stored.** `summarized_through` records the last message folded in, so the next request loads only newer messages and reuses the summary. The full history stays in `messages` for the UI; only what the *model* sees is shortened.

The summary itself is one more LLM call, at temperature 0:

```kotlin
    private suspend fun summarize(previous: String?, messages: List<StoredMessage>): String {
        val transcript = messages.joinToString("\n") { "${it.role}: ${it.content}" }
        val prompt = buildString {
            appendLine("Summarize this conversation so you can continue it later.")
            appendLine("Keep names, facts, decisions and open questions. At most 150 words.")
            if (previous != null) appendLine("\nSummary so far:\n$previous")
            appendLine("\nNew messages:\n$transcript")
        }
        val reply = llm.complete(
            ChatCompletionRequest(model = model, messages = listOf(ChatMessage("user", prompt)), temperature = 0.0)
        )
        return reply.choices.first().message.content
    }
}
```

Passing the previous summary in makes this a **rolling** summary: old facts survive each round because the new summary is written from the old one plus the new messages.

## Bit 4: conversation routes

`api/ConversationRoutes.kt` has three endpoints: create a conversation, list its messages, and send a message (which streams the answer, like chapter 3).

```kotlin
package api

import chat.ContextBuilder
import chat.ConversationStore
import io.ktor.http.*
import io.ktor.server.request.*
import io.ktor.server.response.*
import io.ktor.server.routing.*
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.withContext
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import llm.ChatCompletionRequest
import llm.LlmException
import llm.OpenAiCompatClient
import java.util.UUID

@Serializable
data class NewConversation(val title: String = "New chat")

@Serializable
data class ConversationCreated(val id: String)

@Serializable
data class UserMessage(val content: String)

fun Route.conversationRoutes(
    llm: OpenAiCompatClient,
    store: ConversationStore,
    context: ContextBuilder,
    defaultModel: String,
) {
    post("/api/conversations") {
        val req = call.receive<NewConversation>()
        call.respond(ConversationCreated(store.create(req.title).toString()))
    }

    get("/api/conversations/{id}/messages") {
        val id = UUID.fromString(call.parameters["id"])
        call.respond(store.messages(id))
    }

    post("/api/conversations/{id}/messages") {
        val id = UUID.fromString(call.parameters["id"])
        val conversation = store.find(id) ?: return@post call.respond(HttpStatusCode.NotFound)
        val content = call.receive<UserMessage>().content

        store.addMessage(id, "user", content)
        val messages = context.build(conversation, SYSTEM_PROMPT)

        call.response.header(HttpHeaders.CacheControl, "no-cache")
        call.respondTextWriter(contentType = ContentType.Text.EventStream) {
            val answer = StringBuilder()
            try {
                llm.stream(ChatCompletionRequest(model = defaultModel, messages = messages)).collect { delta ->
                    answer.append(delta)
                    write("data: ${Json.encodeToString(StreamDelta(delta))}\n\n")
                    flush()
                }
                write("event: done\ndata: {}\n\n")
            } catch (e: LlmException) {
                write("event: error\ndata: ${Json.encodeToString(StreamError(e.message ?: "error"))}\n\n")
            } finally {
                // Runs even if the client disconnected and this coroutine was cancelled.
                // NonCancellable lets the suspend call finish anyway.
                if (answer.isNotEmpty()) withContext(NonCancellable) {
                    store.addMessage(id, "assistant", answer.toString())
                }
            }
            flush()
        }
    }
}
```

The `finally` block deserves a closer look. If the user closes the tab mid-answer, the coroutine is cancelled (chapter 3). We still want to save the partial answer, or the next turn's history won't match what the user saw. But inside a cancelled coroutine, any suspending call (like our database write) immediately throws `CancellationException`. `withContext(NonCancellable)` runs the block in a context that ignores the cancellation, just long enough to save.

## Wiring

In `Application.kt`, create the database and the new pieces, and add the route:

```kotlin
    val model = "llama3.2"
    val llm = OpenAiCompatClient("http://localhost:11434/v1")
    val db = Db("jdbc:postgresql://localhost:5432/kchat", "kchat", "kchat").also { it.migrate() }
    val store = ConversationStore(db)
    val context = ContextBuilder(llm, store, model)
    routing {
        chatRoutes(llm, defaultModel = model)
        conversationRoutes(llm, store, context, defaultModel = model)
    }
```

HikariCP logs a lot at `DEBUG`. If your project has no `logback.xml` yet, add `src/main/resources/logback.xml`:

```xml
<configuration>
    <appender name="STDOUT" class="ch.qos.logback.core.ConsoleAppender">
        <encoder><pattern>%d{HH:mm:ss.SSS} %-5level %logger{20} - %msg%n</pattern></encoder>
    </appender>
    <root level="INFO"><appender-ref ref="STDOUT"/></root>
    <logger name="com.zaxxer.hikari" level="WARN"/>
</configuration>
```

## Try it

Create a conversation and talk to it:

```bash
curl -s localhost:8090/api/conversations -H 'Content-Type: application/json' -d '{"title":"test"}'
```

```json
{"id":"367ae100-6f14-4190-bd93-c98656ff718a"}
```

```bash
ID=367ae100-6f14-4190-bd93-c98656ff718a
curl -sN localhost:8090/api/conversations/$ID/messages -H 'Content-Type: application/json' \
  -d '{"content":"My name is Marwen and I work on payment systems."}'
curl -sN localhost:8090/api/conversations/$ID/messages -H 'Content-Type: application/json' \
  -d '{"content":"What is my name and what do I work on?"}'
```

The second answer streams as `Your name is Marwen, and you work on payment systems.` The client sent one message; the server supplied the history. Restart the server and ask again: it still knows, because the history is in Postgres.

Now push it past the budget. I sent three messages of about 3,000 tokens of log lines each (`Here are some logs, just reply OK: Log line 0: GET /health 200 3ms. ...`), then asked the question again:

```text
Your name is Marwen, and you work on payment systems.
```

The first messages are no longer in what the model sees. Here's what is, from the database:

```bash
docker exec kchat-pg psql -U kchat -c "select summarized_through, summary from conversations"
```

```text
 summarized_through | summary
--------------------+------------------------------------------------------------------------
                  8 | Here is a summary of our conversation so far:
                    |
                    | * I introduced myself as Marwen and mentioned that I work on payment systems.
                    | * You confirmed my name and job title, and offered to help with any
                    |   payment system-related queries or concerns.
                    | * I provided a large number of log lines with the same GET /health
                    |   request, all returning a 200 status code with a 3ms response time.
                    | * You responded with "OK" to acknowledge receipt of the logs.
                    | * You provided the log lines again, and I will continue the
                    |   conversation from here.
```

Thousands of tokens of logs became one line, and the name survived.

## Other strategies

Trimming plus a rolling summary is the common default. Others you'll meet:

- **Sliding window only**: keep the last N messages, no summary. Cheap and predictable; forgets everything older.
- **Pinned messages**: always keep certain messages (the first user message, or ones the user marked important) whatever their age.
- **Memory as retrieval**: store old messages as vectors and fetch only the relevant ones for each new question. That's RAG over your own history, and it uses exactly the tools of chapters 6 to 9.
- **Provider-side compaction**: some APIs can summarise long conversations on the server for you. Convenient, but it's another thing that differs per provider.

## Exercises

1. **Use real counts.** The response's `usage.prompt_tokens` is the exact size of what you sent. Log it next to your estimate for a few turns and see how far off 4 characters per token is. (Code is denser: try pasting a stack trace.)
2. **List conversations.** Add `GET /api/conversations`, newest first. Then have the server name new conversations: after the first answer, ask the model for a 5-word title. Open WebUI does exactly this.
3. **Break the summary.** Set `budgetTokens` to 200 and have a long chat. How many rounds of summarising until a detail gets lost? That's why the summary prompt names what to keep.

Next: putting all of this behind one interface, so the same code can talk to Ollama, OpenAI and Anthropic.
