---
title: Tool calling
order: 11
---

In the RAG route, *our code* decides to search, every time, before the model sees the question. That's wasteful for "what's 2 + 2?" and too rigid for "compare how the two tutorials handle a client that falls behind", which needs two searches. **Tool calling** (also called function calling) turns it around: you describe tools to the model, and the model decides when to call one and with what arguments. Your backend runs the call and sends back the result.

The model never runs anything. It only writes a structured request, "please call `search_documents` with `{"query": "..."}`", and your code chooses whether and how to fulfil it. That's the basis of everything called an "agent".

## The protocol

A request lists the tools, each with a name, a description and a JSON Schema for its arguments:

```json
{
  "model": "qwen2.5:7b",
  "messages": [{"role": "user", "content": "What day of the week is it today?"}],
  "tools": [{
    "type": "function",
    "function": {
      "name": "current_time",
      "description": "Returns the current date and time.",
      "parameters": {"type": "object", "properties": {}}
    }
  }]
}
```

If the model wants a tool, the answer has no text, only `tool_calls`, and `finish_reason` says so:

```json
{
  "index": 0,
  "message": {
    "role": "assistant",
    "content": "",
    "tool_calls": [{
      "id": "call_3iccgwf6",
      "index": 0,
      "type": "function",
      "function": {"name": "current_time", "arguments": "{}"}
    }]
  },
  "finish_reason": "tool_calls"
}
```

Note that `arguments` is a JSON object *encoded as a string*. The model generates it as text, so it can be malformed; you parse it and handle the failure.

You then send the whole conversation back, plus that assistant message, plus one `tool` message per call with the result and the `tool_call_id` it answers. The model reads the result and either answers or calls more tools. That's the loop:

```text
          ┌─────────────────────────────────────────────────┐
          ▼                                                 │
 messages + tools ──▶ model ──▶ tool_calls? ──yes──▶ run each tool,
                                    │                append results
                                    no
                                    ▼
                                 answer
```

## Bit 1: the wire types

The tool messages don't fit our simple `ChatMessage(role, content)`: content can be null, and there are new fields. Rather than complicate every route, the agent gets its own types. `llm/ToolCalling.kt`:

```kotlin
package llm

import io.ktor.client.call.*
import io.ktor.client.request.*
import io.ktor.client.statement.*
import io.ktor.http.*
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonObject
import org.slf4j.LoggerFactory

// ---- wire format -------------------------------------------------------

@Serializable
data class AgentMessage(
    val role: String,                  // system, user, assistant or tool
    val content: String? = null,       // null on an assistant message that only calls tools
    @SerialName("tool_calls") val toolCalls: List<ToolCall>? = null,
    @SerialName("tool_call_id") val toolCallId: String? = null, // on role=tool: which call this answers
)

@Serializable
data class ToolCall(val id: String, val type: String, val function: FunctionCall)

@Serializable
data class FunctionCall(val name: String, val arguments: String) // arguments is a JSON *string*

@Serializable
data class ToolSpec(val type: String, val function: FunctionSpec)

@Serializable
data class FunctionSpec(val name: String, val description: String, val parameters: JsonObject)

@Serializable
data class ToolRequest(
    val model: String,
    val messages: List<AgentMessage>,
    val tools: List<ToolSpec>,
    val temperature: Double? = null,
)

@Serializable
data class ToolResponse(val choices: List<ToolChoice>)

@Serializable
data class ToolChoice(val message: AgentMessage, @SerialName("finish_reason") val finishReason: String? = null)
```

A kotlinx.serialization trap is hiding in `ToolSpec`: it's tempting to write `val type: String = "function"`. But by default, kotlinx.serialization **doesn't encode properties that equal their default value**, so `"type"` would silently vanish from the JSON, and the API needs it. Without a default, the field is always sent.

## Bit 2: tools

A tool is a name, a description, a schema, and a function. The description is a prompt: it's all the model knows about when to use the tool.

```kotlin
// ---- tools -------------------------------------------------------------

interface Tool {
    val name: String
    val description: String     // the model reads this to decide when to call the tool
    val parameters: JsonObject  // JSON Schema of the arguments
    suspend fun call(arguments: JsonObject): String
}

fun Tool.spec() = ToolSpec(type = "function", function = FunctionSpec(name, description, parameters))
```

## Bit 3: the loop

```kotlin
// ---- the loop ----------------------------------------------------------

@Serializable
data class AgentStep(val tool: String, val arguments: String, val result: String)

@Serializable
data class AgentResult(val answer: String, val steps: List<AgentStep>)

class ToolAgent(
    private val baseUrl: String,
    private val model: String,
    private val tools: List<Tool>,
    private val maxSteps: Int = 5,
) {
    private val http = llmHttpClient()
    private val log = LoggerFactory.getLogger(ToolAgent::class.java)
    private val byName = tools.associateBy { it.name }

    suspend fun run(system: String, question: String): AgentResult {
        val messages = mutableListOf(AgentMessage("system", system), AgentMessage("user", question))
        val steps = mutableListOf<AgentStep>()

        repeat(maxSteps) {
            val reply = send(messages).choices.first().message
            messages += reply // the assistant's tool calls go back into the history
            val calls = reply.toolCalls.orEmpty()
            if (calls.isEmpty()) return AgentResult(reply.content.orEmpty(), steps)

            for (call in calls) {
                val result = execute(call)
                log.info("tool ${call.function.name}(${call.function.arguments}) -> ${result.take(80)}")
                steps += AgentStep(call.function.name, call.function.arguments, result)
                messages += AgentMessage("tool", content = result, toolCallId = call.id)
            }
        }
        return AgentResult("Stopped after $maxSteps steps without an answer.", steps)
    }

    // Errors go back to the model as text, so it can fix its call or give up.
    private suspend fun execute(call: ToolCall): String {
        val tool = byName[call.function.name] ?: return "Error: unknown tool ${call.function.name}"
        return try {
            val args = llmJson.parseToJsonElement(call.function.arguments.ifBlank { "{}" }).jsonObject
            tool.call(args)
        } catch (e: Exception) {
            "Error: ${e.message}"
        }
    }

    private suspend fun send(messages: List<AgentMessage>): ToolResponse {
        val response = http.post("$baseUrl/chat/completions") {
            contentType(ContentType.Application.Json)
            setBody(ToolRequest(model, messages, tools.map { it.spec() }, temperature = 0.0))
        }
        if (!response.status.isSuccess()) throw LlmException(response.status.value, response.bodyAsText())
        return response.body()
    }
}
```

The design decisions:

- **`maxSteps`.** A model can loop: call a tool, not like the result, call it again, forever. Every iteration costs a full LLM call. Always cap it.
- **Errors become tool results.** If the model invents a tool or sends broken JSON, throwing would end the conversation. Returning `"Error: ..."` lets the model read what went wrong and try again, which models handle surprisingly well.
- **Every step is returned.** For debugging, and for a UI that shows "Searched documents for ...", like Open WebUI does.
- **The model can call several tools at once.** `tool_calls` is a list. We run them one after another; running them in parallel with `async` is an easy improvement.

## Bit 4: two tools

`rag/Tools.kt`. Document search wraps chapter 10's hybrid search, so the model decides when and what to search. This is often called *agentic RAG*:

```kotlin
package rag

import kotlinx.serialization.json.*
import llm.Tool
import java.time.ZonedDateTime
import java.time.format.DateTimeFormatter

class SearchDocumentsTool(private val search: HybridSearch) : Tool {
    override val name = "search_documents"
    override val description =
        "Search the user's documents (tutorials about a columnar database in Go and an event loop in C). " +
        "Returns the most relevant passages."
    override val parameters = buildJsonObject {
        put("type", "object")
        putJsonObject("properties") {
            putJsonObject("query") {
                put("type", "string")
                put("description", "What to search for, as a standalone search query")
            }
        }
        putJsonArray("required") { add("query") }
    }

    override suspend fun call(arguments: JsonObject): String {
        val query = arguments["query"]?.jsonPrimitive?.content ?: error("missing query")
        return search.search(query, k = 4).joinToString("\n\n---\n\n") { "[${it.documentTitle}]\n${it.content}" }
    }
}
```

The description says what's *in* the documents. Without that, the model can't know whether "how does compaction work?" is a question for the search tool or for its own knowledge.

The second tool is the classic example, the current time, because a model can't know it:

```kotlin
class CurrentTimeTool : Tool {
    override val name = "current_time"
    override val description = "Returns the current date and time."
    override val parameters = buildJsonObject {
        put("type", "object")
        putJsonObject("properties") {}
    }

    // Spell out the weekday: models are bad at working it out from a date.
    override suspend fun call(arguments: JsonObject): String =
        ZonedDateTime.now().format(DateTimeFormatter.ofPattern("EEEE, d MMMM yyyy, HH:mm (VV)"))
}
```

That comment comes from a real bug, below.

## Bit 5: the route

`api/AgentRoutes.kt`, reusing the `Question` type from the RAG route:

```kotlin
package api

import io.ktor.server.request.*
import io.ktor.server.response.*
import io.ktor.server.routing.*
import llm.ToolAgent

const val AGENT_SYSTEM_PROMPT =
    "You are a helpful assistant. Use the tools when they help. " +
    "When you use search results, mention which document they came from."

fun Route.agentRoutes(agent: ToolAgent) {
    post("/api/agent") {
        val question = call.receive<Question>().question
        call.respond(agent.run(AGENT_SYSTEM_PROMPT, question))
    }
}
```

In `Application.kt`:

```kotlin
    val agent = ToolAgent(
        baseUrl = "http://localhost:11434/v1",
        model = "qwen2.5:7b", // small models are unreliable at choosing tools
        tools = listOf(SearchDocumentsTool(hybrid), CurrentTimeTool()),
    )
```

```kotlin
        agentRoutes(agent)
```

The model choice matters more here than anywhere else. Deciding *whether* to call a tool, picking the right one, and writing valid JSON arguments is hard for small models. `qwen2.5:7b` does it reliably; with 3B models, expect tools called for no reason or not called when needed.

## Try it

```bash
curl -s localhost:8090/api/agent -H 'Content-Type: application/json' \
  -d '{"question":"In the event loop tutorial, why did the chat server exit with status 141?"}'
```

```text
steps:  search_documents({"query":"event loop tutorial chat server exit status 141"})
answer: The chat server exited with status 141 because the server was terminated due to a `SIGPIPE`
        signal. This happened when one client's departure was broadcast to another client that had
        also just closed its socket. [...]
```

The model wrote its own search query and answered from the results. A question that needs no tools:

```text
question: What is 2 + 2?
steps:    (none)
answer:   The answer to 2 + 2 is 4. If you need any more calculations or have other questions, feel free to ask!
```

No search, no wasted retrieval. Now the bug. My first `CurrentTimeTool` returned `ZonedDateTime.now().toString()`:

```text
question: What day of the week is it today?
steps:    current_time({}) -> 2026-12-05T17:26:09.046426+01:00[Europe/Berlin]
answer:   Today is December 5, 2026, which is a Friday.
```

5 December 2026 was a Saturday. The tool was right; the model got the weekday wrong while turning the date into a day, because working out a weekday is arithmetic, and language models are bad at arithmetic. The fix isn't a better prompt. It's a better tool, one that returns what the model needs instead of what it would have to compute:

```text
steps:  current_time({}) -> Saturday, 5 December 2026, 17:26 (Europe/Berlin)
answer: Today is Saturday. The current date and time is 5 December 2026, 17:26 (in Europe/Berlin).
```

That's the general lesson of tool design: **do the work in code, hand the model facts.** Dates, sums, unit conversions, lookups: if code can compute it, the tool should return the computed result.

## Tools with side effects

Our tools only read. The moment a tool *does* something (sends an email, deletes a file, runs SQL), everything from chapter 9 about prompt injection gets serious: a retrieved document can now tell the model to call a tool. The rules people converge on:

- **Treat every tool call as untrusted input.** Validate the arguments in code; the JSON Schema is a hint to the model, not a guarantee.
- **Least privilege.** A tool that "runs SQL" should run as a read-only database user, on the tables it needs.
- **Ask before acting.** For anything irreversible, return the planned call to the user for confirmation, and run it only after they approve.
- **Keep the cap.** `maxSteps` limits cost and limits damage.

## The same idea elsewhere

Anthropic's Messages API has the same loop with different names: tools have an `input_schema`, the model answers with `tool_use` content blocks (with `input` already parsed as JSON), and you reply with `tool_result` blocks inside a user message. **MCP** (Model Context Protocol) standardises the other side: tools served by separate processes or servers that any compatible app can discover and call. Under all of it is the loop you just wrote.

## Exercises

1. **Stream the agent.** Send an SSE event for each tool call as it happens ("Searching for ..."), then stream the final answer. The last iteration can use the streaming endpoint.
2. **A calculator tool.** Add `calculate(expression)` using a small expression parser (not `eval` on a script engine!). Ask "what's 17.5% of 2,380?" with and without it.
3. **Two searches.** Ask "Compare how the two tutorials handle a node or client that falls behind." With my setup, the model searched once with a query mixing both ideas, and the answer covered only the database tutorial. Change the tool's description or the system prompt so that it searches once per tutorial, and check the steps.

Next: the question every change in this tutorial has raised. Did it actually make things better?
