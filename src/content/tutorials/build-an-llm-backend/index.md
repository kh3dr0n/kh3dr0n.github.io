---
title: Build an LLM Backend in Kotlin
description: "For backend engineers moving into AI engineering. Build the server side of an Open WebUI-style chat app by hand in Kotlin and Ktor: streaming, conversations, several providers, embeddings, pgvector, RAG, hybrid search, tool calling and evaluation."
level: intermediate
tags: [kotlin, ai, llm, rag]
---

Chat apps like Open WebUI look like a frontend, but most of the interesting work happens on the server: talking to models, streaming tokens, keeping conversations inside a context window, and finding the right pieces of your documents to show the model. This tutorial builds that backend in Kotlin, one piece at a time, with no framework in between, so you see every request that goes over the wire.

You start with a single HTTP call to a local model and end with a server that streams answers, remembers conversations in Postgres, switches between Ollama, OpenAI and Anthropic, searches your documents by meaning and by keyword, answers questions about them with citations, calls tools, and comes with a small evaluation suite so you can tell whether a change helped.

You type the code into your own project in small pieces, with the reasons it's shaped that way, and try an experiment at the end of each chapter. Everything runs on a laptop: Ollama for the models, Postgres with pgvector in Docker for storage. You need a JDK (21 or newer), Docker and a few GB of disk for models. The UI is `curl`.
