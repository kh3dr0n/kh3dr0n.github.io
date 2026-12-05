---
title: The big picture
order: 1
---

ClickHouse and New Relic's NRDB look very different from the outside, but they share one core loop. Once you see it, "infinite scaling" stops sounding like magic.

## The core loop

```text
 WRITE PATH
 ──────────
 rows ──▶ in-memory buffer ──flush──▶ immutable columnar segment (Parquet file)
                                              │
                                              ▼
                                    catalog: min/max time, hosts, metrics, path

 READ PATH
 ─────────
 query ──▶ catalog: which segments COULD match? ──▶ open only those files
                                                     ──▶ read only needed columns
```

That's it. Everything else in a production system is a refinement of these two paths:

- **Writes** land in memory first, because memory is fast. Every so often the buffer is written to disk as a new file. That file is never edited again.
- **Reads** first ask a small index, the catalog, which files could possibly contain the answer. Most files are skipped without being opened.

"Infinite scaling" really means three things working together:

1. Data is split into many small immutable segments.
2. Segments are spread across many machines.
3. The catalog is smart enough that a query only touches the segments that matter.

A query over one hour of data shouldn't get slower because you stored ten more years. If it only opens the files for that hour, it doesn't.

## Why columnar?

A row store keeps each record together. A column store keeps each field together.

```text
 row-oriented                         column-oriented
 ────────────                         ───────────────
 [ts=1, cpu, 42.1, host-a]            timestamp:  1    2    3    4
 [ts=2, cpu, 43.7, host-a]            metric:     cpu  cpu  mem  mem
 [ts=3, mem, 71.2, host-b]            value:      42.1 43.7 71.2 75.0
 [ts=4, mem, 75.0, host-b]            host:       a    a    b    b
```

Analytics queries read a few columns across many rows. For example, "average `value` per `host` over the last hour" needs three of the four columns. A column store reads only those. Repeated values like `host-a, host-a, host-a` also compress extremely well when they sit next to each other.

We'll use **Apache Parquet** as the file format. It's columnar, compressed, and readable by almost every data tool, so you can inspect your files with DuckDB or Python along the way.

## What we'll build

| Part | Chapters | You'll have |
|---|---|---|
| Storage engine | 2 to 5 | Parquet segments, a buffer, a catalog, and queries that prune |
| Making it a database | 6 to 10 | Crash-safe metadata, compaction, concurrency, aggregation, retention |
| Going distributed | 11 to 14 | HTTP nodes, sharding, replication, scatter-gather queries |

By the end, this works:

```bash
# three storage nodes and one coordinator
go run ./cmd/node -addr :7001 -data data/node1 &
go run ./cmd/node -addr :7002 -data data/node2 &
go run ./cmd/node -addr :7003 -data data/node3 &
go run ./cmd/coord &

go run ./cmd/load -points 100000
curl "localhost:7000/query?from=0&to=999999&group_by=metric"
```

You can kill a node and the query still returns the same numbers.

## Project layout

This is where every file ends up. Don't create them yet. Each chapter tells you when.

```text
columndb/
├── go.mod
├── row.go          the data model
├── segment.go      write and read Parquet segments
├── buffer.go       in-memory buffer with size and time flushing
├── catalog.go      segment metadata, pruning, crash-safe log
├── query.go        two-phase queries
├── compact.go      merging small segments
├── aggregate.go    COUNT / SUM / AVG / MIN / MAX pushdown
├── retention.go    dropping old data
├── store.go        one node's shards
├── node/           HTTP API of a storage node
├── cluster/        sharding, replication, distributed queries
└── cmd/            small programs to run each stage
```

## Setup

```bash
mkdir columndb && cd columndb
go mod init columndb
go get github.com/parquet-go/parquet-go
```

[`parquet-go`](https://github.com/parquet-go/parquet-go) lets you describe a Parquet schema as a plain Go struct with tags, which keeps the code short and readable.

The library code lives at the root of the module, in package `columndb`. The programs under `cmd/` import it as `"columndb"`.

Next, we write our first segment.
