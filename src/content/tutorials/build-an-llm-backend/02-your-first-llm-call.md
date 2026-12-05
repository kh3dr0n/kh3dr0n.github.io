---
title: Your first LLM call
order: 2
---

An LLM API is **stateless**. Every request sends the whole conversation as a list of messages, and every message has a role:

- `system`: instructions about how the model should behave
- `user`: what the human said
- `assistant`: what the model said earlier, which you send back yourself

The model remembers nothing between calls. Everything that feels like memory in ChatGPT or Open WebUI is the backend sending the history again. Keep that in mind, because it's the idea behind this whole tutorial: conversations (chapter 4) are about *which* old messages to resend, and RAG (chapter 9) is about which pieces of your documents to add to the list.

## What goes over the wire

Here's a real exchange with Ollama, using the OpenAI-compatible endpoint:

```bash
curl -s localhost:11434/v1/chat/completions -d '{
  "model": "llama3.2",
  "messages": [{"role": "user", "content": "Say hello in two words."}]
}'
```

```json
{
  "id": "chatcmpl-MOLMAFRDW53HMHD64NLWKO7SH5",
  "object": "chat.completion",
  "created": 1796488420,
  "model": "llama3.2",
  "system_fingerprint": "fp_ollama",
  "choices": [
    {
      "index": 0,
      "message": { "role": "assistant", "content": "Hello!" },
      "finish_reason": "stop"
    }
  ],
  "usage": {
    "prompt_tokens": 31,
    "prompt_tokens_details": { "cached_tokens": 15 },
    "completion_tokens": 3,
    "total_tokens": 34
  }
}
```

Three things to notice:

- **`choices` is a list.** You can ask for several alternative answers (`n` in the request). Almost nobody does, so we'll always take the first.
- **`finish_reason`** says why the model stopped: `stop` means it finished, `length` means it hit the token limit and the answer is cut off. Worth logging.
- **`usage` counts tokens**, not characters or words. A token is a chunk of text, roughly 4 characters of English. Prices, speed and context limits are all measured in tokens. The 31 prompt tokens are more than the 6 words we sent because the chat template adds markers around each message.

## Bit 1: the wire DTOs

Create `llm/OpenAiDtos.kt`. Model only the fields you use; real responses have many more, which is why the JSON config ignores unknown keys.

```kotlin
package llm

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json

val llmJson = Json {
    ignoreUnknownKeys = true // providers add fields all the time
    explicitNulls = false    // don't send "temperature": null
}

@Serializable
data class ChatMessage(val role: String, val content: String)

@Serializable
data class ChatCompletionRequest(
    val model: String,
    val messages: List<ChatMessage>,
    val stream: Boolean = false,
    val temperature: Double? = null,
)
```

Now the response side. JSON uses snake_case and Kotlin uses camelCase, so `@SerialName` maps between them. `usage` is nullable because some providers leave it out.

```kotlin
@Serializable
data class ChatCompletionResponse(
    val id: String,
    val choices: List<Choice>,
    val usage: Usage? = null, // some providers leave it out
)

@Serializable
data class Choice(
    val index: Int,
    val message: ChatMessage,
    @SerialName("finish_reason") val finishReason: String? = null,
)

@Serializable
data class Usage(
    @SerialName("prompt_tokens") val promptTokens: Int,
    @SerialName("completion_tokens") val completionTokens: Int,
    @SerialName("total_tokens") val totalTokens: Int,
)
```

## Bit 2: the client

Create `llm/OpenAiCompatClient.kt`. It's named after the protocol, not a vendor: the same class talks to Ollama today and to OpenAI in chapter 5.

```kotlin
package llm

import io.ktor.client.*
import io.ktor.client.call.*
import io.ktor.client.engine.cio.*
import io.ktor.client.plugins.*
import io.ktor.client.plugins.contentnegotiation.*
import io.ktor.client.request.*
import io.ktor.client.statement.*
import io.ktor.http.*
import io.ktor.serialization.kotlinx.json.*

class LlmException(val status: Int, message: String) : RuntimeException(message)

class OpenAiCompatClient(
    private val baseUrl: String,        // "http://localhost:11434/v1"
    private val apiKey: String? = null, // Ollama ignores it; OpenAI needs it
) {
    private val http = HttpClient(CIO) {
        install(ContentNegotiation) { json(llmJson) }
        install(HttpTimeout) { requestTimeoutMillis = 120_000 } // LLMs are slow
    }

    suspend fun complete(request: ChatCompletionRequest): ChatCompletionResponse {
        val response = http.post("$baseUrl/chat/completions") {
            contentType(ContentType.Application.Json)
            apiKey?.let { bearerAuth(it) }
            setBody(request)
        }
        if (!response.status.isSuccess()) {
            throw LlmException(response.status.value, "LLM call failed: ${response.status} ${response.bodyAsText()}")
        }
        return response.body()
    }
}
```

Two details matter here.

**The error body.** When a call fails, providers explain why in the response body: unknown model, context too long, invalid key. If you throw without reading it, you'll spend your debugging time guessing.

**The long timeout.** A model generates its answer one token at a time, so response time grows with the length of the answer. A long answer from a local model can easily take 30 seconds. Without streaming, the client sees nothing until the last token is done. Chapter 3 fixes that.

## Bit 3: the route

Create `api/ChatRoutes.kt`. The API your backend exposes uses its own types (`ChatRequest`, `ChatReply`), not the provider's. Your frontend shouldn't know or care which vendor answers.

```kotlin
package api

import io.ktor.server.application.*
import io.ktor.server.request.*
import io.ktor.server.response.*
import io.ktor.server.routing.*
import kotlinx.serialization.Serializable
import llm.ChatCompletionRequest
import llm.ChatMessage
import llm.OpenAiCompatClient

@Serializable
data class ChatRequest(val messages: List<ChatMessage>, val model: String? = null, val temperature: Double? = null)

@Serializable
data class ChatReply(val content: String, val promptTokens: Int?, val completionTokens: Int?)

const val SYSTEM_PROMPT = "You are a concise senior backend engineer. Answer in at most 3 sentences."

fun Route.chatRoutes(llm: OpenAiCompatClient, defaultModel: String) {
    post("/api/chat") {
        val req = call.receive<ChatRequest>()
        val messages = listOf(ChatMessage("system", SYSTEM_PROMPT)) + req.messages
        val completion = llm.complete(
            ChatCompletionRequest(model = req.model ?: defaultModel, messages = messages, temperature = req.temperature)
        )
        val choice = completion.choices.first()
        call.application.log.info("tokens: prompt=${completion.usage?.promptTokens} completion=${completion.usage?.completionTokens}")
        call.respond(ChatReply(choice.message.content, completion.usage?.promptTokens, completion.usage?.completionTokens))
    }
}
```

The server adds the system prompt itself, first in the list. Don't let the client send it: the system prompt is where your product's rules live, and anything the client sends, a user can change.

## Bit 4: wiring

`Application.kt`, in the root package:

```kotlin
import api.chatRoutes
import io.ktor.http.*
import io.ktor.serialization.kotlinx.json.*
import io.ktor.server.application.*
import io.ktor.server.plugins.calllogging.*
import io.ktor.server.plugins.contentnegotiation.*
import io.ktor.server.plugins.statuspages.*
import io.ktor.server.response.*
import io.ktor.server.routing.*
import llm.LlmException
import llm.OpenAiCompatClient

fun Application.module() {
    install(ContentNegotiation) { json() }
    install(CallLogging)
    install(StatusPages) {
        exception<LlmException> { call, e ->
            call.respondText(e.message ?: "LLM error", status = HttpStatusCode.BadGateway)
        }
    }
    val llm = OpenAiCompatClient("http://localhost:11434/v1")
    routing {
        chatRoutes(llm, defaultModel = "llama3.2")
    }
}
```

A failure from the model becomes `502 Bad Gateway`: the problem is upstream, not in the client's request.

## Try it

Run the app (`./gradlew run`) and ask something:

```bash
curl -s localhost:8090/api/chat -H 'Content-Type: application/json' -d '{
  "messages": [{"role": "user", "content": "Explain a JVM safepoint in two sentences."}]
}'
```

```json
{"content":"A JVM safepoint is a specific point in the execution of a program where the JVM ensures that all threads are in a consistent state, allowing it to safely perform certain operations. At these points, the JVM pauses the execution of all threads, allowing it to perform garbage collection, thread scheduling, and other essential tasks without risk of interference or inconsistencies.","promptTokens":52,"completionTokens":71}
```

And a model that doesn't exist, to see the error path:

```bash
curl -s localhost:8090/api/chat -H 'Content-Type: application/json' \
  -d '{"model":"nope","messages":[{"role":"user","content":"hi"}]}'
```

```text
LLM call failed: 404 Not Found {"error":{"message":"model 'nope' not found","type":"not_found_error","param":null,"code":null}}
```

## Experiments

**The model is stateless.** Send `My name is Marwen.` in one request, then `What is my name?` in a second:

```text
{"content":"Nice to meet you, Marwen. How can I assist you today ...","promptTokens":47,"completionTokens":40}
{"content":"I don't have any information about your identity. This is the start of our conversation ...","promptTokens":46,"completionTokens":37}
```

Now send all three turns in one list, the way a chat app does:

```bash
curl -s localhost:8090/api/chat -H 'Content-Type: application/json' -d '{"messages":[
  {"role":"user","content":"My name is Marwen."},
  {"role":"assistant","content":"Nice to meet you, Marwen."},
  {"role":"user","content":"What is my name?"}]}'
```

```text
{"content":"Your name is Marwen.","promptTokens":70,"completionTokens":7}
```

The "memory" was the history you sent. Look at `promptTokens`, too: 46 for the lone question, 70 with history. Every turn you keep makes every later request bigger, slower and more expensive. Chapter 4 is about that growth.

**Temperature.** The model picks each token by sampling from a probability distribution. Temperature reshapes it: near 0, the most likely token almost always wins; above 1, unlikely tokens get a real chance. Ask the same question twice at each setting:

```bash
curl -s localhost:8090/api/chat -H 'Content-Type: application/json' -d '{"temperature":0.0,
  "messages":[{"role":"user","content":"Invent a name for a Kotlin logging library. Reply with the name only."}]}'
```

| Temperature | Run 1 | Run 2 |
|---|---|---|
| 0.0 | LogiX | LogiX |
| 1.2 | Kalogi | Logix |

Low temperature for extraction, classification and RAG, where you want the same answer every time. Higher for brainstorming. Note that 0 makes answers repeatable on one machine, but not guaranteed identical across hardware or model versions.

**Exercise.** Add a `finishReason` field to `ChatReply` and ask for a long essay with `"max_tokens": 20` added to `ChatCompletionRequest`. You'll see `length`, and an answer cut mid-sentence. A UI that ignores `finish_reason` shows that truncated answer as if it were complete.

Next: making the wait disappear with streaming.
