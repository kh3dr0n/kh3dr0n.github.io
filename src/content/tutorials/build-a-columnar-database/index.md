---
title: Build a Columnar Database in Go
description: Learn how databases like ClickHouse and New Relic's NRDB scale by building a small one yourself, starting from one Parquet file and ending with a sharded, replicated cluster.
level: intermediate
tags: [go, databases, parquet, distributed-systems]
---

Databases like ClickHouse and New Relic's NRDB query billions of rows in a second or two, and keep doing it as the data grows. The idea behind them is short enough to explain in a paragraph, and this tutorial builds it in Go, one small step at a time.

You start with a single immutable Parquet file and finish with a three-node cluster that shards data, keeps replicas, survives a node going down, and answers aggregate queries by fanning them out to every machine.

Each chapter adds one idea and shows the code and where it goes, so you have something running at the end of every chapter. You need Go 1.22 or newer and a terminal.
