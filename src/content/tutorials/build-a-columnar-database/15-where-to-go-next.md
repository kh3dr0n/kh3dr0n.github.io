---
title: Where to go next
order: 15
---

Look at what we've built:

```text
                         clients
                            │
                     ┌──────▼──────┐   series ─hash─▶ shard ─▶ replicas
                     │ coordinator │   quorum writes + hinted handoff
                     └──┬───┬───┬──┘   scatter-gather with failover
               ┌────────┘   │   └────────┐
          ┌────▼───┐   ┌────▼───┐   ┌────▼───┐
          │ node 1 │   │ node 2 │   │ node 3 │   HTTP: /write /aggregate /health
          └────┬───┘   └────┬───┘   └────┬───┘
               │  per shard, on every node:
               ▼
   buffer ──flush──▶ Parquet segments ──▶ catalog (WAL, min/max, sets)
                         │                    │
                     compaction           pruning, refcounts,
                  (time-windowed)         retention by file
```

About 1,200 lines of Go, and every box is a real idea that production systems use. This last chapter maps each piece to how the big systems do it, and suggests where to dig if you want to keep building.

## The core loop, at scale

| Our version | In production |
|---|---|
| Parquet segment | ClickHouse *part*, NRDB *segment*, Druid *segment*, Pinot *segment*. Often a custom format tuned for one engine. |
| Buffer with size/time flush | Same idea everywhere. ClickHouse's async inserts, Prometheus's head block. |
| Catalog with min/max and sets | ClickHouse's sparse primary index, min/max and skipping indexes; Parquet's own row-group statistics; bloom filters for high-cardinality columns. |
| NDJSON write-ahead log | Binary records with checksums, batched `fsync`, and periodic checkpoints. |
| Merge small segments | ClickHouse's MergeTree, LSM-tree compaction in RocksDB and Cassandra. |
| Time-windowed compaction | `PARTITION BY toDate(ts)` in ClickHouse, Cassandra's TWCS, Prometheus's 2-hour blocks. |
| Partial aggregates | Every distributed engine. Sketches (HyperLogLog, t-digest) for distinct counts and percentiles. |

## Separating storage from compute

Our nodes store data on their own disks. That means a node holds both the data and the CPU to query it, and adding query capacity means copying data around.

Most modern systems put segments in **object storage** (S3, GCS) instead, and treat local disks as a cache:

```text
 ours                                     storage/compute separation

 node = CPU + disk with segments          query nodes = CPU + cache (stateless)
                                                    │
                                                    ▼
                                          object storage: every segment, forever
```

Segments being immutable is what makes this work. A file in S3 is never modified, so any number of query nodes can cache it without coordination. Scaling queries becomes adding stateless machines; durability becomes S3's problem. Snowflake, NRDB, ClickHouse Cloud's SharedMergeTree, Druid's deep storage and Grafana Mimir all work this way.

Try it: make `WriteSegment` upload to an S3-compatible store (MinIO runs locally) and have `scan` download on a cache miss. The catalog log can go to object storage too.

## Rebalancing and membership

Our ring is a formula over a fixed node list. A real cluster needs:

- **A metadata service** that stores the shard-to-node table and who's alive: ZooKeeper, etcd, ClickHouse Keeper, or Raft built into the database itself (CockroachDB, TiDB).
- **Shard moves.** To add a fourth node, pick some shards, copy their directories to the new node, start dual-writing, then flip the table. Because a shard is a self-contained directory of immutable files plus one log, the copy is straightforward. The cut-over is the hard part.
- **Consistent hashing** if you don't want a table at all. Nodes and keys are hashed onto a circle, and adding a node only moves the keys between it and its neighbour. Cassandra and DynamoDB use it, usually with many virtual nodes per machine to keep load even.

## Consistency, more seriously

We used W = 1 and R = 1 with hinted handoff. That's a reasonable choice for metrics, and a weak one for most other data. Things to read about:

- **Quorums**: R + W > N, and why "sloppy" quorums break it.
- **Read repair**: when a query reads several replicas and they disagree, fix the stale one on the spot.
- **Anti-entropy with Merkle trees**: replicas compare hash trees of their data and copy only the differences.
- **Consensus (Raft)**: when you need every replica to agree on the order of writes. Overkill for append-only metrics, essential for metadata.

## Exercises

If you want to keep going with this codebase, in rough order of difficulty:

1. **Query the buffer.** Make `Store.Aggregate` include rows that haven't been flushed yet, so data is visible the moment it's written.
2. **Atomic compaction.** Add a `"replace"` log record that registers the new segment and retires the old ones in one `commit`, closing the duplicate window from chapter 8.
3. **Checkpoint the log.** Rewrite `catalog.wal` as one `add` per live segment, then `os.Rename` it into place.
4. **Idempotent writes.** Give each batch an ID and have nodes skip IDs they've already applied, so hint replays can't duplicate rows.
5. **Persistent hints.** Store hints on disk so a coordinator restart doesn't lose them.
6. **Health checks and hedged requests** in the coordinator's planner.
7. **Percentiles.** Add a mergeable sketch (t-digest or DDSketch) to `Agg` and expose `p95` and `p99`.
8. **Object storage.** Move segments to MinIO and turn nodes into stateless query workers with a local cache.

## Further reading

- *Designing Data-Intensive Applications* by Martin Kleppmann. Chapters 3 (storage), 5 (replication) and 6 (partitioning) cover this whole tutorial in more depth.
- The ClickHouse documentation on MergeTree, especially "data skipping indexes" and "partitions".
- The Dremel paper (Google, 2010), the origin of nested columnar storage and tree-structured query execution.
- The Dynamo paper (Amazon, 2007): quorums, hinted handoff, consistent hashing and anti-entropy, all in one place.
- The Apache Parquet format specification, to see what's really inside the files you've been writing.

The secret behind "infinite scaling" turned out not to be one clever trick. It's a stack of simple ones: immutable files, a small index that skips most of them, results that can be merged, and data split into pieces small enough to spread, copy and move. You've now built every one of them.
