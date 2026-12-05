---
title: Build a Columnar Database in Go
description: From one Parquet file to a sharded, replicated cluster. Learn how databases like ClickHouse and New Relic's NRDB scale by building a small one yourself.
level: intermediate
tags: [go, databases, parquet, distributed-systems]
---

Databases like ClickHouse and New Relic's NRDB query billions of rows in a second or two and keep doing it as data grows. The core idea behind them fits in a paragraph. This tutorial turns that paragraph into working Go code, one small step at a time.

You start with a single immutable Parquet file and finish with a three-node cluster that shards data, keeps replicas, survives a node going down, and answers aggregate queries by fanning them out to every machine.

Every chapter adds one idea, shows the code and where it goes, and ends with something you can run. You need Go 1.22 or newer and a terminal.
