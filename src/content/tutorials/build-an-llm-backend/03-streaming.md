---
title: Streaming tokens
order: 3
---

A model produces its answer one token at a time. Without streaming, your user stares at a spinner until the last token exists. With streaming, the first words show up after a few hundred milliseconds, and the total time stays the same. Every chat app streams; this chapter makes ours stream end to end: from Ollama to our server, and from our server to the client.

## Server-Sent Events

Add `"stream": true` to the request and the response changes shape. It becomes a **Server-Sent Events** (SSE) stream: plain text over a normal HTTP response that stays open, where each event is a `data:` line followed by a blank line. Here's the raw stream from Ollama for a three-word answer:

```bash
curl -sN localhost:11434/v1/chat/completions -d '{"model":"llama3.2","stream":true,
  "messages":[{"role":"user","content":"Say hi in 3 words"}]}'
```

```text
data: {"id":"chatcmpl-N2DO...","object":"chat.completion.chunk","created":1796486797,"model":"llama3.2","system_fingerprint":"fp_ollama","choices":[{"index":0,"delta":{"role":"assistant","content":"Hello"},"finish_reason":null}]}

data: {"id":"chatcmpl-N2DO...","object":"chat.completion.chunk",...,"choices":[{"index":0,"delta":{"content":" from"},"finish_reason":null}]}

data: {"id":"chatcmpl-N2DO...","object":"chat.completion.chunk",...,"choices":[{"index":0,"delta":{"content":" me"},"finish_reason":null}]}

data: {"id":"chatcmpl-N2DO...","object":"chat.completion.chunk",...,"choices":[{"index":0,"delta":{"content":"!"},"finish_reason":null}]}

data: {"id":"chatcmpl-N2DO...","object":"chat.completion.chunk",...,"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}

data: [DONE]
```

Each chunk carries a `delta`: only the new text, not the answer so far. The last real chunk has an empty delta and the `finish_reason`. Then `[DONE]`, which isn't JSON, marks the end. (`-N` tells curl not to buffer, so you see the events arrive.)

## Bit 1: chunk DTOs

Add these to `llm/OpenAiDtos.kt`. Everything defaults to empty or null, because some chunks carry only a role, or only a finish reason, or no choices at all.

```kotlin
@Serializable
data class ChatCompletionChunk(val choices: List<ChunkChoice> = emptyList())

@Serializable
data class ChunkChoice(
    val delta: Delta,
    @SerialName("finish_reason") val finishReason: String? = null,
)

@Serializable
data class Delta(val content: String? = null)
```

## Bit 2: parsing the stream into a Flow

A Kotlin `Flow<String>` is the natural type for "text arriving over time": the caller collects it, and each emitted value is one delta. Add this to `OpenAiCompatClient`, with the imports `io.ktor.utils.io.*`, `kotlinx.coroutines.flow.Flow` and `kotlinx.coroutines.flow.flow`:

```kotlin
    fun stream(request: ChatCompletionRequest): Flow<String> = flow {
        http.preparePost("$baseUrl/chat/completions") {
            contentType(ContentType.Application.Json)
            apiKey?.let { bearerAuth(it) }
            setBody(request.copy(stream = true))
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
```

Why `preparePost(...).execute { }` instead of `post()`? `post()` reads the whole body into memory before returning, which would defeat the point. `execute` hands you the response as soon as the headers arrive, and keeps the connection open while the block runs. When the block ends, normally or by exception, Ktor closes the connection.

The flow is **cold**: nothing is sent to Ollama until someone collects it. That matters for the next part.

## Bit 3: re-streaming to our client

Now our own endpoint. It also speaks SSE, so any client that understands SSE can read it. Add to `chatRoutes` in `api/ChatRoutes.kt`:

```kotlin
    post("/api/chat/stream") {
        val req = call.receive<ChatRequest>()
        val messages = listOf(ChatMessage("system", SYSTEM_PROMPT)) + req.messages
        val request = ChatCompletionRequest(model = req.model ?: defaultModel, messages = messages, temperature = req.temperature)

        call.response.header(HttpHeaders.CacheControl, "no-cache")
        call.respondTextWriter(contentType = ContentType.Text.EventStream) {
            try {
                llm.stream(request).collect { delta ->
                    write("data: ${Json.encodeToString(StreamDelta(delta))}\n\n")
                    flush() // without this, tokens sit in a buffer
                }
                write("event: done\ndata: {}\n\n")
            } catch (e: LlmException) {
                write("event: error\ndata: ${Json.encodeToString(StreamError(e.message ?: "error"))}\n\n")
            }
            flush()
        }
    }
```

And two small types at the bottom of the file (imports: `io.ktor.http.*`, `kotlinx.serialization.json.Json`, `llm.LlmException`):

```kotlin
@Serializable
data class StreamDelta(val delta: String)

@Serializable
data class StreamError(val error: String)
```

Some choices worth explaining:

- **Each delta is JSON, not raw text.** A token can be `"\n"`, and a newline inside a `data:` line ends the line, which corrupts the SSE framing. Wrapping it in JSON escapes it. You'll see this happen below.
- **`flush()` after every write.** `respondTextWriter` buffers output. Without the flush, the client gets tokens in bursts of a few kilobytes, which looks like no streaming at all.
- **Named events for the end and for errors.** SSE has an optional `event:` line. Plain `data:` events are deltas; `done` and `error` are separate types, so a client can tell "finished" from "the connection dropped". Errors can't be an HTTP status any more: by the time the model fails, we've already sent `200 OK` and some tokens.

## Try it

```bash
curl -sN localhost:8090/api/chat/stream -H 'Content-Type: application/json' -d '{
  "messages":[{"role":"user","content":"Write a two-line poem about the JVM, with a line break."}]}'
```

```text
data: {"delta":"Gar"}

data: {"delta":"bage"}

data: {"delta":" collection"}

data: {"delta":"'s"}

data: {"delta":" gentle"}

data: {"delta":" hand"}

data: {"delta":"\n"}

data: {"delta":"Man"}

data: {"delta":"ages"}

data: {"delta":" memory"}

...

event: done
data: {}
```

There's the `"\n"` delta, safely escaped. Notice the token boundaries too: `Gar` + `bage`. Tokens are not words.

An unknown model now fails inside the stream:

```text
event: error
data: {"error":"LLM call failed: 404 Not Found {\"error\":{\"message\":\"model 'nope' not found\",...}}\n"}
```

## Cancellation for free

What happens when the user closes the tab halfway through a long answer? The model keeps generating, and you keep paying for tokens nobody reads, unless the cancellation travels all the way back to the model.

With coroutines it does, without extra code. When the client disconnects, Ktor's next `write` or `flush` fails, which cancels the handler's coroutine. Cancellation propagates into `collect`, into the `flow`, into `execute`, which closes the HTTP connection to Ollama, and Ollama stops generating when its client goes away.

I checked by logging every token the server received, then asking for a long answer and killing curl after 2 seconds:

```bash
timeout 2 curl -sN localhost:8090/api/chat/stream -H 'Content-Type: application/json' \
  -d '{"messages":[{"role":"user","content":"Count from 1 to 500, one number per line."}]}'
```

```text
tokens received when curl was killed: 85
tokens received 3 seconds later:      85
```

No more tokens after the disconnect. In a thread-per-request server you'd have to detect the closed socket and interrupt the upstream call yourself.

## Reading it from a browser

The browser's built-in `EventSource` only does `GET`, and we need to `POST` the messages. A frontend reads this endpoint with `fetch()` and `response.body.getReader()`, splitting the bytes on blank lines itself. That's what Open WebUI and most chat UIs do. Since this tutorial is about the backend, curl stays our UI.

## Exercises

1. **Time to first token.** Log how long it takes from receiving the request to emitting the first delta, and the total time. The first number is what your users feel. Compare `llama3.2` and `qwen2.5:7b`.
2. **Usage while streaming.** Send `"stream_options": {"include_usage": true}`. Ollama then sends one last chunk with an empty `choices` list and a `usage` object. Add a `usage` field to `ChatCompletionChunk` and log the counts.
3. **Finish reason.** Forward the last chunk's `finish_reason` in the `done` event, so a client knows when an answer was cut off.

Next: conversations that survive a restart, and what to do when they no longer fit.
