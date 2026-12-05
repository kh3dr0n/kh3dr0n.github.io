---
title: Learning in the age of AI
description: Claude can do everything for you, but that's no reason to stop learning.
date: 2026-12-04
tags: [learning, ai]
draft: false
---

I enjoy understanding what's under the hood. It's the old way of learning how things work, and in my opinion you build better solutions when you know how your tools work underneath.

Besides reading about how something works, I like to build a toy version of it. And with AI, that has become much easier.

What I do now is simple. In Claude Desktop (not Claude Code), I give it a prompt like this one:

```text
I want to learn how databases like NRDB
(https://docs.newrelic.com/docs/data-apis/get-started/nrdb-horsepower-under-hood/)
or ClickHouse (https://github.com/ClickHouse/ClickHouse), which scale almost
infinitely, work. I want to start from a simple architecture and build a small POC.

Treat this as a tutorial. Don't create files. Give me code snippets, tell me
where they go, and explain each step.

Let's use Go and Apache Parquet.
```

What comes back is a course tailored to exactly what I want to build, step by step, with an assistant on hand when I get stuck or have a question. It's also cheaper than a book or a paid tutorial.

When I follow one of these guides, I retype the code instead of copying it whenever I can. Rewriting has always been the best way for me to understand something and make it stick.
