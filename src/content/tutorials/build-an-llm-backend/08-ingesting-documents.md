---
title: Ingesting documents
order: 8
---

You can't embed a whole document as one vector and expect good search. A 5,000-word file about many things averages into a vector that's vaguely about all of them, and even if search finds it, it won't fit in the prompt next to a conversation. So documents get cut into **chunks**, each small enough to be about one thing and to fit several into a prompt, and each chunk gets its own vector.

How you cut matters more than it sounds. A chunk that ends mid-sentence, or mixes the end of one section with the start of another, embeds poorly and reads poorly to the model. This chapter builds the ingestion pipeline:

```text
 markdown file
      │ parse: strip front matter, find the title
      ▼
 sections (split at headings)
      │ chunk: recursive splitting, with overlap
      ▼
 chunks, each prefixed with "Title > Section"
      │ embed: 32 per request, "search_document: " prefix
      ▼
 documents + chunks tables (chapter 7)
```

## Bit 1: fixed-size chunks

The simplest chunker cuts every *n* characters. **Overlap** repeats the end of each chunk at the start of the next, so a sentence cut at a boundary appears whole in at least one chunk. `rag/Chunker.kt`:

```kotlin
package rag

interface Chunker {
    fun split(text: String): List<String>
}

// Cuts every `size` characters, each chunk repeating the last `overlap` characters
// of the previous one. Simple, but it cuts words and sentences in half.
class FixedSizeChunker(private val size: Int = 1000, private val overlap: Int = 200) : Chunker {
    init { require(overlap < size) }

    override fun split(text: String): List<String> {
        val chunks = mutableListOf<String>()
        var start = 0
        while (start < text.length) {
            val end = minOf(start + size, text.length)
            chunks += text.substring(start, end)
            if (end == text.length) break
            start = end - overlap
        }
        return chunks
    }
}
```

## Bit 2: recursive chunks

Better: split on the largest natural boundary that gives small enough pieces. Try paragraphs first; a paragraph that's still too long is split into lines, then sentences, then words. Then pack the pieces back together, up to the size limit. This is the idea behind LangChain's popular `RecursiveCharacterTextSplitter`, and it's short:

```kotlin
// Splits on the biggest boundary that works: paragraphs, then lines, then
// sentences, then words. Pieces are packed back together up to `size`.
class RecursiveChunker(
    private val size: Int = 1000,
    private val overlap: Int = 200,
    private val separators: List<String> = listOf("\n\n", "\n", ". ", " "),
) : Chunker {

    override fun split(text: String): List<String> = pack(pieces(text.trim(), 0))

    // Break text into pieces no longer than `size`, keeping the separators.
    private fun pieces(text: String, level: Int): List<String> {
        if (text.length <= size) return listOf(text)
        if (level == separators.size) return FixedSizeChunker(size, 0).split(text) // no boundary left
        val sep = separators[level]
        val parts = text.split(sep)
        return parts.flatMapIndexed { i, part ->
            val withSep = if (i < parts.lastIndex) part + sep else part
            pieces(withSep, level + 1)
        }
    }

    // Glue small pieces into chunks up to `size`. Each new chunk starts with
    // whole pieces from the end of the previous one, up to `overlap` characters.
    private fun pack(pieces: List<String>): List<String> {
        val chunks = mutableListOf<String>()
        val current = ArrayDeque<String>()
        var length = 0
        for (piece in pieces) {
            if (length + piece.length > size && current.isNotEmpty()) {
                chunks += current.joinToString("").trim()
                while (current.isNotEmpty() && (length > overlap || length + piece.length > size)) {
                    length -= current.removeFirst().length
                }
            }
            current.addLast(piece)
            length += piece.length
        }
        if (current.isNotEmpty()) chunks += current.joinToString("").trim()
        return chunks.filter { it.isNotBlank() }
    }
}
```

The overlap here is made of whole pieces: after closing a chunk, it drops pieces from the front until what's left fits within `overlap`, and those leftovers start the next chunk. If the last piece alone is longer than the overlap, there's no overlap at all, and that's on purpose: a whole sentence beats a fragment of one.

## Compare them

A tiny demo, `rag/ChunkDemo.kt`, with a deliberately small size of 80 characters:

```kotlin
package rag

fun main() {
    val text = """
        Kafka stores events in topics. Each topic is split into partitions.

        A partition is an append-only log. Producers add records to the end, and each record gets an offset.

        Consumers track their own offsets. That's why two consumer groups can read the same topic at different speeds.
    """.trimIndent()

    for (chunker in listOf(FixedSizeChunker(80, 20), RecursiveChunker(80, 20))) {
        println("\n${chunker::class.simpleName}")
        chunker.split(text).forEach { println("  [${it.replace("\n", "⏎")}]") }
    }
}
```

```text
FixedSizeChunker
  [Kafka stores events in topics. Each topic is split into partitions.⏎⏎A partition]
  [itions.⏎⏎A partition is an append-only log. Producers add records to the end, an]
  [cords to the end, and each record gets an offset.⏎⏎Consumers track their own off]
  [ track their own offsets. That's why two consumer groups can read the same topic]
  [ read the same topic at different speeds.]

RecursiveChunker
  [Kafka stores events in topics. Each topic is split into partitions.]
  [A partition is an append-only log.]
  [Producers add records to the end, and each record gets an offset.]
  [Consumers track their own offsets.]
  [That's why two consumer groups can read the same topic at different speeds.]
```

Fixed-size chunks start with `itions.` and `cords to the end`. The recursive ones are each a complete thought.

## Bit 3: structure and context

Documents have structure that a character splitter ignores: headings. A chunk should never span two sections, and it should know which section it came from. Look at a chunk from a chapter called "Write buffering and backpressure", in a section called "The fix". On its own, its text might start "Give each connection an output buffer." Which tutorial? Which problem? The embedding can't know, and neither can the model reading it later.

So the ingestor splits markdown at headings first, then chunks each section, and puts a short header into every chunk's text: `Write buffering and backpressure > The fix`. It's embedded with the chunk (so a search for "backpressure" can find it) and shown to the model with it (so its answer can say where the information came from). This trick has several names, *contextual chunk headers* among them, and it's one of the cheapest quality improvements in RAG.

`rag/Ingestor.kt`, the markdown helpers first:

```kotlin
package rag

import kotlinx.serialization.Serializable

@Serializable
data class IngestResult(val documentId: Long, val title: String, val chunks: Int)

data class Section(val heading: String, val body: String)

// Splits markdown at headings, so a chunk never mixes two sections.
fun markdownSections(markdown: String): List<Section> {
    val sections = mutableListOf<Section>()
    var heading = ""
    val body = StringBuilder()
    var inCode = false
    fun flush() {
        if (body.isNotBlank()) sections += Section(heading, body.toString().trim())
        body.clear()
    }
    for (line in markdown.lines()) {
        if (line.trimStart().startsWith("```")) inCode = !inCode // '#' in code is not a heading
        if (!inCode && line.startsWith("#")) {
            flush()
            heading = line.trimStart('#').trim()
        } else {
            body.appendLine(line)
        }
    }
    flush()
    return sections
}

// Front matter title, else the first "# " heading, else the file name.
fun extractTitle(markdown: String, source: String): String =
    Regex("""(?m)^title:\s*(.+)$""").find(markdown)?.groupValues?.get(1)?.trim()
        ?: Regex("""(?m)^# (.+)$""").find(markdown)?.groupValues?.get(1)?.trim()
        ?: source.substringAfterLast('/')

fun stripFrontMatter(markdown: String): String =
    if (markdown.startsWith("---")) markdown.substringAfter("\n---", markdown).trimStart() else markdown
```

The `inCode` flag matters more than it looks: a `# comment` inside a shell or Python code block would otherwise start a new "section".

Then the pipeline:

```kotlin
class Ingestor(
    private val embedder: Embedder,
    private val store: VectorStore,
    private val chunker: Chunker = RecursiveChunker(size = 1200, overlap = 200),
) {
    suspend fun ingest(source: String, markdown: String): IngestResult {
        val title = extractTitle(markdown, source)
        val chunks = markdownSections(stripFrontMatter(markdown)).flatMap { section ->
            // The header goes into the chunk text itself, so it is embedded and
            // shown to the LLM: "Write buffering" alone says little; with its
            // title and section it says where it came from.
            val header = listOf(title, section.heading).filter { it.isNotEmpty() }.joinToString(" > ")
            chunker.split(section.body).map { "$header\n\n$it" }
        }
        val vectors = chunks.chunked(32).flatMap { batch -> // one request per 32 chunks
            embedder.embed(batch.map { "search_document: $it" })
        }
        val id = store.saveDocument(source, title, chunks, vectors)
        return IngestResult(id, title, chunks.size)
    }
}
```

## Choosing a chunk size

There's no universal right size, but there are forces:

- **Too small** (a sentence): chunks lose context. "It was fixed by ignoring the signal" is useless without the paragraph before it.
- **Too big** (pages): the vector blurs several topics, search gets vaguer, and fewer chunks fit in the prompt.
- **The embedding model has a limit.** `nomic-embed-text` reads up to 2,048 tokens, and how much of that a server allows varies. Some servers silently truncate longer input, so the end of an oversized chunk simply isn't in its vector. Stay well under.

1,200 characters (about 300 tokens) with 200 of overlap is a reasonable start for prose and documentation. Chapter 12 shows how to compare settings on your own data instead of guessing.

## Bit 4: the route

`api/DocumentRoutes.kt`. The body is the raw markdown; the source (a path or URL) comes as a query parameter:

```kotlin
package api

import io.ktor.server.request.*
import io.ktor.server.response.*
import io.ktor.server.routing.*
import rag.Ingestor

fun Route.documentRoutes(ingestor: Ingestor) {
    // curl --data-binary @notes.md 'localhost:8090/api/documents?source=notes.md'
    post("/api/documents") {
        val source = call.request.queryParameters["source"] ?: throw IllegalArgumentException("missing source")
        call.respond(ingestor.ingest(source, call.receiveText()))
    }
}
```

In `Application.kt`:

```kotlin
    val ingestor = Ingestor(embedder, vectors)
```

```kotlin
        documentRoutes(ingestor)
```

## Try it

You need documents the model has never seen, or you can't tell whether answers come from your documents or from its training. I used the 30 markdown chapters of the other two tutorials on this site, [Build a Columnar Database in Go](/tutorials/build-a-columnar-database/) and [Build an Event Loop in C](/tutorials/build-an-event-loop/). Any folder of markdown works: your team's docs, a project's `docs/` directory, your notes.

```bash
for f in docs/*.md; do
  curl -s --data-binary @"$f" "localhost:8090/api/documents?source=$f"; echo
done
```

```text
...
{"documentId":26,"title":"A tiny HTTP server","chunks":13}
{"documentId":27,"title":"Completion-based IO with io_uring","chunks":11}
{"documentId":28,"title":"Coroutines by hand","chunks":13}
{"documentId":29,"title":"Where to go next","chunks":6}
{"documentId":30,"title":"Build an Event Loop in C","chunks":1}
```

30 documents, 298 chunks, about 6 seconds, most of it embedding. Use `--data-binary`, not `-d`: `-d` strips newlines, and newlines are what the chunker splits on.

```bash
docker exec kchat-pg psql -U kchat -c "select count(*), round(avg(length(content))), max(length(content)) from chunks"
```

```text
 count | round | max
-------+-------+------
   298 |   827 | 1241
```

The maximum is a bit over 1,200 because the header is added after chunking. Run the same loop again and the counts stay the same: each document replaces its previous version.

Now search, with the route from chapter 7:

```bash
curl -s -G localhost:8090/api/search --data-urlencode 'q=how does hinted handoff work' --data-urlencode k=3
```

| Query | Top results (score, chapter) |
|---|---|
| why did the server exit with status 141 | 0.674 A chat server · 0.642 A chat server · 0.624 A chat server |
| what port does the HTTP server listen on | 0.767 A blocking echo server · 0.732 A tiny HTTP server · 0.705 A tiny HTTP server |
| how does hinted handoff work | 0.757 Replication · 0.606 A chat server · 0.604 Replication |

Mostly right, with an instructive miss: for the port question, the top hit is the *echo server's* code that binds a port. It's semantically close (it's about ports and servers), but the answer, 9080, is in the second result. Retrieval doesn't have to be perfect if we send the model several chunks, which is exactly what RAG does next.

## Beyond markdown

Real documents are PDFs, Word files, HTML and slides. Parsing them well is a project of its own: PDFs have no paragraphs, only positioned text, and tables come out as soup. On the JVM, Apache Tika extracts text from almost anything, and PDFBox handles PDFs specifically. The pipeline above doesn't change: get text, find structure where you can, chunk, embed, store.

## Exercises

1. **Chunk-size sweep.** Ingest the same documents with sizes 400, 1200 and 3000 into three separate databases (or tables), and compare the search results for a handful of questions. Keep the questions: chapter 12 turns them into a test set.
2. **Skip unchanged files.** Store a SHA-256 of the content in `documents`, and skip re-embedding when it hasn't changed. Re-ingesting a big folder becomes nearly free.
3. **Neighbours.** When a chunk is retrieved, also fetch the chunk before and after it (same `document_id`, `ordinal ± 1`). Often called *sentence window* or *parent document* retrieval: search with small chunks, read with bigger ones.

Next: RAG. Putting retrieved chunks into the prompt, citing them, and admitting when the answer isn't there.
