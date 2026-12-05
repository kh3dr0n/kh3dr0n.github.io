---
title: One interface, many providers
order: 5
---

Open WebUI lets you pick a model from a dropdown that mixes local Ollama models with OpenAI and Anthropic ones. Behind that dropdown is a design problem every LLM backend has: providers speak different protocols, fail in different ways, and change their models every few months. Your app shouldn't care.

This chapter puts every provider behind one small interface, adds Anthropic (which does *not* speak the OpenAI protocol), routes requests by model name, and makes the HTTP layer survive the two things remote LLM APIs do a lot: rate-limit you and take a long time.

## Bit 1: the interface

`llm/LlmProvider.kt`. The request and reply are our own types. Nothing in them is named after a vendor's JSON field.

```kotlin
package llm

import io.ktor.client.*
import io.ktor.client.engine.cio.*
import io.ktor.client.plugins.*
import io.ktor.client.plugins.contentnegotiation.*
import io.ktor.serialization.kotlinx.json.*
import kotlinx.coroutines.flow.Flow

// Our own request/reply types. No vendor's field names leak past this file.
data class LlmRequest(
    val model: String,
    val messages: List<ChatMessage>,
    val temperature: Double? = null,
    val maxTokens: Int = 4096,
)

data class LlmReply(val content: String, val promptTokens: Int?, val completionTokens: Int?)

interface LlmProvider {
    suspend fun complete(request: LlmRequest): LlmReply
    fun stream(request: LlmRequest): Flow<String>
    suspend fun models(): List<String>
}
```

Three operations cover a chat app: one answer, a streamed answer, and the list of models for the dropdown. `ChatMessage` (role plus text) is the one shape every provider agrees on, so we keep using it.

## Bit 2: one HTTP client, with retries and timeouts

In the same file, a factory every provider uses:

```kotlin
// One HTTP client setup for every provider.
fun llmHttpClient() = HttpClient(CIO) {
    install(ContentNegotiation) { json(llmJson) }
    install(HttpTimeout) {
        connectTimeoutMillis = 5_000
        requestTimeoutMillis = 120_000 // until the response starts: all of it, for non-streaming calls
        socketTimeoutMillis = 60_000   // longest silence between two packets, mid-stream too
    }
    install(HttpRequestRetry) {
        maxRetries = 3
        retryIf { _, response -> response.status.value == 429 || response.status.value >= 500 }
        retryOnExceptionIf { _, cause -> cause is java.io.IOException } // refused, reset
        exponentialDelay() // ~1s, 2s, 4s plus jitter; honours Retry-After
    }
}
```

**Retries.** Hosted APIs return `429 Too Many Requests` when you exceed your rate limit and `5xx` (Anthropic uses `529` for "overloaded") when they're busy. Both usually succeed a moment later. Exponential backoff waits longer after each failure, and the jitter keeps many clients from retrying in lockstep. When the server sends a `Retry-After` header, the plugin waits that long instead. A `400` is never retried: the request itself is wrong, and sending it again won't help.

**Timeouts.** Ktor has three, and they mean different things for streaming. I measured this rather than trusting my reading of the docs, by setting `requestTimeoutMillis` to 3 seconds:

| Call | Result with a 3-second request timeout |
|---|---|
| Non-streaming, long answer | Failed after 3.1 s: `Request timeout has expired` |
| Streaming, 1,391 tokens over 63 s | Completed normally |

The request timeout stops counting once the response starts arriving. Ollama sends a non-streaming response only when the whole answer is done, so for those calls it bounds the whole generation. A stream starts at once, so the request timeout says nothing about how long it runs. That's what `socketTimeoutMillis` is for: if no bytes arrive for 60 seconds mid-stream, the model or the network is stuck, and we give up.

## Bit 3: the OpenAI-compatible client, behind the interface

Rewrite `llm/OpenAiCompatClient.kt` to implement `LlmProvider`. The parsing code is the same as before; what changes is the types at the edges, and a new `models()`:

```kotlin
package llm

import io.ktor.client.call.*
import io.ktor.client.request.*
import io.ktor.client.statement.*
import io.ktor.http.*
import io.ktor.utils.io.*
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.flow
import kotlinx.serialization.Serializable

class LlmException(val status: Int, message: String) : RuntimeException(message)

@Serializable
data class ModelList(val data: List<ModelInfo>)

@Serializable
data class ModelInfo(val id: String)

class OpenAiCompatClient(
    private val baseUrl: String,        // "http://localhost:11434/v1"
    private val apiKey: String? = null, // Ollama ignores it; OpenAI needs it
) : LlmProvider {
    private val http = llmHttpClient()

    private fun LlmRequest.toWire(stream: Boolean) = ChatCompletionRequest(
        model = model, messages = messages, stream = stream, temperature = temperature,
    )

    override suspend fun complete(request: LlmRequest): LlmReply {
        val response = http.post("$baseUrl/chat/completions") {
            contentType(ContentType.Application.Json)
            apiKey?.let { bearerAuth(it) }
            setBody(request.toWire(stream = false))
        }
        if (!response.status.isSuccess()) {
            throw LlmException(response.status.value, "LLM call failed: ${response.status} ${response.bodyAsText()}")
        }
        val body = response.body<ChatCompletionResponse>()
        return LlmReply(body.choices.first().message.content, body.usage?.promptTokens, body.usage?.completionTokens)
    }

    override fun stream(request: LlmRequest): Flow<String> = flow {
        http.preparePost("$baseUrl/chat/completions") {
            contentType(ContentType.Application.Json)
            apiKey?.let { bearerAuth(it) }
            setBody(request.toWire(stream = true))
        }.execute { response ->
            if (!response.status.isSuccess()) {
                throw LlmException(response.status.value, "LLM call failed: ${response.status} ${response.bodyAsText()}")
            }
            val channel = response.bodyAsChannel()
            while (true) {
                val line = channel.readUTF8Line() ?: break // null: server closed the stream
                if (!line.startsWith("data:")) continue      // blank separators, comments
                val data = line.removePrefix("data:").trim()
                if (data == "[DONE]") break
                val chunk = llmJson.decodeFromString<ChatCompletionChunk>(data)
                val text = chunk.choices.firstOrNull()?.delta?.content
                if (!text.isNullOrEmpty()) emit(text)
            }
        }
    }

    override suspend fun models(): List<String> {
        val response = http.get("$baseUrl/models") { apiKey?.let { bearerAuth(it) } }
        if (!response.status.isSuccess()) throw LlmException(response.status.value, response.bodyAsText())
        return response.body<ModelList>().data.map { it.id }
    }
}
```

This one class already covers Ollama, OpenAI, vLLM, LM Studio, Groq and OpenRouter. Only the base URL and the key change.

## Bit 4: Anthropic

Anthropic's Messages API is the main one that differs, and the differences are instructive:

| | OpenAI-compatible | Anthropic Messages API |
|---|---|---|
| Endpoint | `POST /v1/chat/completions` | `POST /v1/messages` |
| Auth | `Authorization: Bearer <key>` | `x-api-key: <key>` plus an `anthropic-version` header |
| System prompt | a message with `role: system` | a separate top-level `system` field |
| `max_tokens` | optional | required |
| Answer | `choices[0].message.content` | a list of content blocks; text is in blocks of `type: text` |
| Stream | `data:` lines, ends with `[DONE]` | typed events: `content_block_delta`, `message_stop`, ... |

A streamed Anthropic response looks like this. Only `content_block_delta` events with a `text_delta` carry text; the rest is bookkeeping (and blocks of other types, such as the model's thinking, which we skip):

```text
event: message_start
data: {"type":"message_start","message":{"id":"msg_1","role":"assistant","content":[],...}}

event: content_block_start
data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}

event: content_block_delta
data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Hello"}}

event: content_block_stop
data: {"type":"content_block_stop","index":0}

event: message_delta
data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":12}}

event: message_stop
data: {"type":"message_stop"}
```

`llm/AnthropicClient.kt`:

```kotlin
package llm

import io.ktor.client.call.*
import io.ktor.client.request.*
import io.ktor.client.statement.*
import io.ktor.http.*
import io.ktor.utils.io.*
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.flow
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable

@Serializable
data class AnthropicRequest(
    val model: String,
    @SerialName("max_tokens") val maxTokens: Int, // required by this API
    val messages: List<ChatMessage>,               // user/assistant only
    val system: String? = null,                    // system prompt is a separate field
    val stream: Boolean = false,
)

@Serializable
data class AnthropicResponse(val content: List<ContentBlock>, val usage: AnthropicUsage)

@Serializable
data class ContentBlock(val type: String, val text: String? = null)

@Serializable
data class AnthropicUsage(
    @SerialName("input_tokens") val inputTokens: Int,
    @SerialName("output_tokens") val outputTokens: Int,
)

@Serializable
data class AnthropicEvent(val type: String, val delta: AnthropicDelta? = null)

@Serializable
data class AnthropicDelta(val type: String? = null, val text: String? = null)
```

The client maps our `LlmRequest` onto that shape. All system messages (we have up to two, the prompt and a conversation summary) are joined into the `system` field:

```kotlin
class AnthropicClient(
    private val apiKey: String,
    private val baseUrl: String = "https://api.anthropic.com/v1",
) : LlmProvider {
    private val http = llmHttpClient()

    private fun LlmRequest.toWire(stream: Boolean): AnthropicRequest {
        val (system, chat) = messages.partition { it.role == "system" }
        return AnthropicRequest(
            model = model,
            maxTokens = maxTokens,
            messages = chat,
            system = system.joinToString("\n\n") { it.content }.ifEmpty { null },
            stream = stream,
        ) // temperature isn't sent: this API version always uses the model's defaults
    }

    private fun HttpRequestBuilder.headers() {
        header("x-api-key", apiKey)
        header("anthropic-version", "2026-10-21")
        contentType(ContentType.Application.Json)
    }

    override suspend fun complete(request: LlmRequest): LlmReply {
        val response = http.post("$baseUrl/messages") {
            headers()
            setBody(request.toWire(stream = false))
        }
        if (!response.status.isSuccess()) {
            throw LlmException(response.status.value, "LLM call failed: ${response.status} ${response.bodyAsText()}")
        }
        val body = response.body<AnthropicResponse>()
        val text = body.content.filter { it.type == "text" }.joinToString("") { it.text.orEmpty() }
        return LlmReply(text, body.usage.inputTokens, body.usage.outputTokens)
    }

    override fun stream(request: LlmRequest): Flow<String> = flow {
        http.preparePost("$baseUrl/messages") {
            headers()
            setBody(request.toWire(stream = true))
        }.execute { response ->
            if (!response.status.isSuccess()) {
                throw LlmException(response.status.value, "LLM call failed: ${response.status} ${response.bodyAsText()}")
            }
            val channel = response.bodyAsChannel()
            while (true) {
                val line = channel.readUTF8Line() ?: break
                if (!line.startsWith("data:")) continue // skip the "event:" lines, the type is in the JSON too
                val event = llmJson.decodeFromString<AnthropicEvent>(line.removePrefix("data:").trim())
                when (event.type) {
                    "content_block_delta" -> if (event.delta?.type == "text_delta") emit(event.delta.text.orEmpty())
                    "message_stop" -> break
                    "error" -> throw LlmException(500, "stream error: $line")
                }
            }
        }
    }

    override suspend fun models(): List<String> {
        val response = http.get("$baseUrl/models") { headers() }
        if (!response.status.isSuccess()) throw LlmException(response.status.value, response.bodyAsText())
        return response.body<ModelList>().data.map { it.id }
    }
}
```

A note on `temperature`: in API version `2026-10-21`, Anthropic's Messages API rejects `temperature`, `top_p` and `top_k` and always samples with the model's defaults. That's why the mapping drops it. It's a good example of why the interface is yours: callers keep passing `temperature`, and each provider decides what it can honour.

## Bit 5: routing by model name

Model names get a provider prefix: `ollama/llama3.2`, `openai/gpt-5`, `anthropic/claude-opus-5-5`. A router picks the provider from the prefix and passes the rest on. And the router is an `LlmProvider` itself, so the rest of the app holds one `LlmProvider` and never learns there are several.

`llm/ProviderRouter.kt`:

```kotlin
package llm

import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.flow.Flow
import org.slf4j.LoggerFactory

// Routes "ollama/llama3.2" to the "ollama" provider with model "llama3.2".
// It's an LlmProvider itself, so nothing else in the app knows there are several.
class ProviderRouter(private val providers: Map<String, LlmProvider>) : LlmProvider {
    private val log = LoggerFactory.getLogger(ProviderRouter::class.java)

    private fun route(request: LlmRequest): Pair<LlmProvider, LlmRequest> {
        val name = request.model.substringBefore("/")
        val provider = providers[name]
            ?: throw IllegalArgumentException("unknown provider '$name' in model '${request.model}'")
        return provider to request.copy(model = request.model.substringAfter("/"))
    }

    override suspend fun complete(request: LlmRequest): LlmReply {
        val (provider, req) = route(request)
        return provider.complete(req)
    }

    override fun stream(request: LlmRequest): Flow<String> {
        val (provider, req) = route(request)
        return provider.stream(req)
    }

    // Ask every provider in parallel. One being down shouldn't hide the others.
    override suspend fun models(): List<String> = coroutineScope {
        providers.map { (name, provider) ->
            async {
                runCatching { provider.models().map { "$name/$it" } }
                    .onFailure { log.warn("listing models from $name failed: ${it.message}") }
                    .getOrDefault(emptyList())
            }
        }.awaitAll().flatten()
    }
}
```

`substringAfter("/")` takes everything after the *first* slash, so Ollama models that contain a slash themselves (`someuser/model:tag`) still work.

## Bit 6: switching the callers over

Now replace `OpenAiCompatClient` with `LlmProvider` in the rest of the code:

- `ChatRoutes.kt`, `ConversationRoutes.kt` and `ContextBuilder.kt` take an `llm: LlmProvider`.
- Every `ChatCompletionRequest(...)` becomes `LlmRequest(...)` with the same arguments.
- Every `choices.first().message.content` read from a completion becomes `reply.content`, and the token counts come from `reply.promptTokens` and `reply.completionTokens`.

For example, the non-streaming chat route becomes:

```kotlin
    post("/api/chat") {
        val req = call.receive<ChatRequest>()
        val messages = listOf(ChatMessage("system", SYSTEM_PROMPT)) + req.messages
        val reply = llm.complete(LlmRequest(model = req.model ?: defaultModel, messages = messages, temperature = req.temperature))
        call.application.log.info("tokens: prompt=${reply.promptTokens} completion=${reply.completionTokens}")
        call.respond(ChatReply(reply.content, reply.promptTokens, reply.completionTokens))
    }
```

In `Application.kt`, build the providers from whatever keys are set, and add two error mappings and the models route:

```kotlin
    install(StatusPages) {
        exception<LlmException> { call, e ->
            call.respondText(e.message ?: "LLM error", status = HttpStatusCode.BadGateway)
        }
        exception<HttpRequestTimeoutException> { call, e ->
            call.respondText(e.message ?: "LLM timeout", status = HttpStatusCode.GatewayTimeout)
        }
        exception<IllegalArgumentException> { call, e ->
            call.respondText(e.message ?: "bad request", status = HttpStatusCode.BadRequest)
        }
    }
    val model = "ollama/llama3.2"
    val providers = buildMap<String, LlmProvider> {
        put("ollama", OpenAiCompatClient("http://localhost:11434/v1"))
        System.getenv("OPENAI_API_KEY")?.let { put("openai", OpenAiCompatClient("https://api.openai.com/v1", it)) }
        System.getenv("ANTHROPIC_API_KEY")?.let { put("anthropic", AnthropicClient(it)) }
    }
    val llm = ProviderRouter(providers)
```

```kotlin
        get("/api/models") { call.respond(llm.models()) }
```

`HttpRequestTimeoutException` comes from `io.ktor.client.plugins.*`. Mapping it to `504 Gateway Timeout` tells the client the upstream was slow, not that our server broke. The `IllegalArgumentException` mapping also covers bad UUIDs in the conversation routes, which used to come back as `500`.

## Try it

```bash
curl -s localhost:8090/api/models
```

```json
["ollama/nomic-embed-text:latest","ollama/llama3.2:latest","ollama/qwen2.5:7b"]
```

That's the dropdown. Pick a model per request:

```bash
curl -s localhost:8090/api/chat -H 'Content-Type: application/json' \
  -d '{"model":"ollama/qwen2.5:7b","messages":[{"role":"user","content":"Say hello in 4 words."}]}'
```

```json
{"content":"Hello, how are you?","promptTokens":36,"completionTokens":7}
```

A provider with no key configured is a client error, not a crash:

```bash
curl -s -w ' %{http_code}' localhost:8090/api/chat -H 'Content-Type: application/json' \
  -d '{"model":"openai/gpt-5","messages":[{"role":"user","content":"x"}]}'
```

```text
unknown provider 'openai' in model 'openai/gpt-5' 400
```

## Testing without a key

I don't have an Anthropic key on the machine I wrote this on, so I tested `AnthropicClient` against a small local server that answers with the documented response shapes, including the streamed events above and a thinking block that must be skipped. It's 50 lines of Python's `http.server`, and it's a habit worth keeping: you can test streaming parsers, error bodies and retries without spending money. Point the client at it with the `baseUrl` parameter.

What the fake server received for one streamed request (pretty-printed):

```json
{
  "model": "claude-opus-5-5",
  "max_tokens": 4096,
  "messages": [{"role": "user", "content": "hi"}],
  "system": "You are a concise senior backend engineer. Answer in at most 3 sentences.",
  "stream": true
}
```

The system prompt moved out of `messages`, `max_tokens` is there, and `temperature` isn't.

Then I made it answer the first two requests with `529 Overloaded`:

```text
POST /v1/messages attempt 1   -> 529
POST /v1/messages attempt 2   -> 529
POST /v1/messages attempt 3   -> 200
```

```json
{"content":"Hello from Claude!","promptTokens":20,"completionTokens":5}
```

The client got its answer 3.3 seconds later (two backoffs, about 1 and 2 seconds), without knowing anything failed.

## A warning about retrying streams

The retry plugin decides based on the response status, before any of the body is read. That's safe. Once tokens are flowing to your user, though, retrying from scratch would show them a second, different answer glued onto the first. If a stream dies halfway, report the error (our `event: error`) and let the user retry.

## Exercises

1. **Fallback.** Write a `FallbackProvider(primary, secondary)` that implements `LlmProvider` and tries `secondary` when `primary` throws, but for `stream` only if no token was emitted yet.
2. **Per-provider defaults.** Anthropic needs `max_tokens`; OpenAI's newer models call it `max_completion_tokens`. Where would you put such differences so callers never see them?
3. **A real key.** If you have an OpenAI or Anthropic key, export it and restart. The models route now lists them, and your conversations from chapter 4 can switch models mid-chat. Notice what that means: the history is just text, so any model can pick it up.

Next: the first step toward RAG. Turning text into vectors.
