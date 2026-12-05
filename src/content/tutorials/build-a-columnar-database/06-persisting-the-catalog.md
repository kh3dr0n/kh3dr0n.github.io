---
title: A crash-safe catalog
order: 6
---

Right now the database has amnesia. Restart it and the catalog is empty, even though every Parquet file is sitting on disk. It also reuses file names, so the next flush overwrites old data. Persisting the catalog fixes both, and the next chapters (compaction, concurrency, retention) all depend on it.

## Two ways to persist

| Approach | How | Cost per write | After a crash |
|---|---|---|---|
| **Snapshot** | rewrite the whole catalog file on every change | O(number of segments), grows forever | a torn write can destroy the whole file |
| **Append-only log** | append one line per change; replay all lines on startup | O(1) | at most the last, half-written line is lost |

We'll build the append-only log. It's the same technique as a **write-ahead log** (WAL), which you'll find at the heart of Postgres, ClickHouse's metadata, every LSM-tree database, and Kafka. Learning it once pays off everywhere.

```text
 catalog.wal (one JSON object per line, append-only)
 ─────────────────────────────────────────────────────────────────
 {"type":"add","segment":{"id":1,"path":"data/seg-000001.parquet",...}}
 {"type":"add","segment":{"id":2,"path":"data/seg-000002.parquet",...}}
 {"type":"add","segment":{"id":3,"path":"data/seg-000003.parquet",...}}

 startup:  read every line in order, apply each one ──▶ in-memory catalog
```

Newline-delimited JSON is easy to append, easy to replay, and easy to read with `cat`. Production systems use compact binary records with checksums, but the shape is identical.

## On-disk records

JSON has no notion of a set, so on disk the metric and host sets become string slices. In `catalog.go`, add `"bufio"` and `"encoding/json"` to the imports, then add:

```go
// segmentJSON is the on-disk shape: sets become string slices.
type segmentJSON struct {
	ID       int      `json:"id"`
	Path     string   `json:"path"`
	MinTime  int64    `json:"min_time"`
	MaxTime  int64    `json:"max_time"`
	RowCount int      `json:"row_count"`
	Metrics  []string `json:"metrics"`
	Hosts    []string `json:"hosts"`
}

// walRecord is one line of the catalog log.
type walRecord struct {
	Type    string       `json:"type"` // "add"
	Segment *segmentJSON `json:"segment,omitempty"`
}

func keys(set map[string]struct{}) []string {
	out := make([]string, 0, len(set))
	for k := range set {
		out = append(out, k)
	}
	return out
}

func toSet(xs []string) map[string]struct{} {
	set := make(map[string]struct{}, len(xs))
	for _, x := range xs {
		set[x] = struct{}{}
	}
	return set
}

func toJSON(m SegmentMeta) *segmentJSON {
	return &segmentJSON{
		ID: m.ID, Path: m.Path, MinTime: m.MinTime, MaxTime: m.MaxTime,
		RowCount: m.RowCount, Metrics: keys(m.Metrics), Hosts: keys(m.Hosts),
	}
}

func fromJSON(j *segmentJSON) SegmentMeta {
	return SegmentMeta{
		ID: j.ID, Path: j.Path, MinTime: j.MinTime, MaxTime: j.MaxTime,
		RowCount: j.RowCount, Metrics: toSet(j.Metrics), Hosts: toSet(j.Hosts),
	}
}
```

The `Type` field looks pointless with only `"add"` records. In the next chapter compaction adds a second kind of record, and having the field from day one means old logs stay readable.

## Replay on open

Replace the `Catalog` struct and `OpenCatalog`:

```go
// Catalog tracks every live segment. Its state is rebuilt on startup by
// replaying an append-only log (catalog.wal) in the data directory.
type Catalog struct {
	mu       sync.Mutex
	dir      string
	segments []SegmentMeta
	wal      *os.File
	nextID   int
}

// OpenCatalog opens (or creates) the catalog in dir and replays its log.
func OpenCatalog(dir string) (*Catalog, error) {
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return nil, err
	}
	c := &Catalog{dir: dir, nextID: 1}
	walPath := filepath.Join(dir, "catalog.wal")

	if f, err := os.Open(walPath); err == nil {
		sc := bufio.NewScanner(f)
		for sc.Scan() {
			var rec walRecord
			if err := json.Unmarshal(sc.Bytes(), &rec); err != nil {
				f.Close()
				return nil, fmt.Errorf("corrupt catalog line: %w", err)
			}
			c.apply(rec)
		}
		f.Close()
		if err := sc.Err(); err != nil {
			return nil, err
		}
	} else if !os.IsNotExist(err) {
		return nil, err
	}

	wal, err := os.OpenFile(walPath, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o644)
	if err != nil {
		return nil, err
	}
	c.wal = wal
	return c, nil
}
```

Replay goes through `apply`, the same function live writes will use:

```go
// apply changes in-memory state for one log record. Used by replay and
// by live writes, so both paths always agree.
func (c *Catalog) apply(rec walRecord) {
	switch rec.Type {
	case "add":
		m := fromJSON(rec.Segment)
		c.segments = append(c.segments, m)
		c.nextID = max(c.nextID, m.ID+1)
	}
}
```

Having exactly one function that mutates state from a record is the most important rule of log-based systems. If replay and live writes took different code paths, they would eventually disagree, and you'd get a database that behaves differently after a restart.

## Never reuse a file name

Look at `c.nextID = max(c.nextID, m.ID+1)`. It's the fix for a bug that's easy to write.

The obvious way to resume numbering after a restart is "next ID = number of segments + 1". That works until the next chapter, where compaction merges segments and *removes* entries. With segments 1, 2 and 3 merged into segment 4, the count is 1, so the next file would be `seg-000002.parquet`. If that old file hasn't been deleted yet, it gets overwritten, and the catalog now describes a file that holds something else.

Tracking the highest ID ever seen can't go backwards, so a name is never reused.

## Durable writes

Replace `Register`, and add `commit`, `SegmentCount` and `Close`:

```go
// commit makes a record durable (write + fsync) before applying it.
func (c *Catalog) commit(rec walRecord) error {
	line, err := json.Marshal(rec)
	if err != nil {
		return err
	}
	if _, err := c.wal.Write(append(line, '\n')); err != nil {
		return err
	}
	if err := c.wal.Sync(); err != nil {
		return err
	}
	c.apply(rec)
	return nil
}

// Register durably records a new segment.
func (c *Catalog) Register(m SegmentMeta) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.commit(walRecord{Type: "add", Segment: toJSON(m)})
}

// SegmentCount is handy for tests and logging.
func (c *Catalog) SegmentCount() int {
	c.mu.Lock()
	defer c.mu.Unlock()
	return len(c.segments)
}

func (c *Catalog) Close() error { return c.wal.Close() }
```

The order in `commit` is the whole point: **disk first, memory second.**

- Crash after the disk write but before `apply`: on restart, replay applies the record. Same end state.
- If we updated memory first and crashed before the write, a query could have seen a segment that a restart then forgets.

`c.wal.Sync()` is `fsync`. Without it, `Write` returns as soon as the bytes are in the OS page cache, and a power cut could lose lines we already reported as saved. `fsync` is slow (often a millisecond or more), which is why real systems batch many records per `fsync`. Correctness first, though.

## Try it

Replace `cmd/tryit/main.go`. Don't delete `data/` between runs this time:

```go
package main

import (
	"fmt"
	"time"

	"columndb"
)

func main() {
	catalog, err := columndb.OpenCatalog("data")
	if err != nil {
		panic(err)
	}
	defer catalog.Close()
	fmt.Printf("recovered %d segment(s) from disk\n", catalog.SegmentCount())

	buf := columndb.NewBuffer(catalog, 2, time.Minute)
	buf.Add(columndb.Row{Timestamp: 100, MetricName: "cpu.usage", Value: 1, Host: "host-a"})
	buf.Add(columndb.Row{Timestamp: 101, MetricName: "cpu.usage", Value: 2, Host: "host-a"})
	buf.Close()

	rows, _ := columndb.Query(catalog, columndb.Filter{From: 0, To: 1000})
	fmt.Printf("now %d segment(s), query sees %d rows\n", catalog.SegmentCount(), len(rows))
}
```

```bash
rm -rf data
go run ./cmd/tryit
go run ./cmd/tryit
go run ./cmd/tryit
cat data/catalog.wal
```

```text
recovered 0 segment(s) from disk
now 1 segment(s), query sees 2 rows
recovered 1 segment(s) from disk
now 2 segment(s), query sees 4 rows
recovered 2 segment(s) from disk
now 3 segment(s), query sees 6 rows
```

Each run sees what the previous runs wrote, and `data/` holds three distinct files. The catalog file has one line per segment.

## Catalog and data can drift

Try this: delete `data/seg-000001.parquet` but leave the log alone, then run again. The query fails on `os.Open`.

That's correct behavior for us, but it shows a real problem: the catalog and the data files are two separate things on disk, and a crash, a bug or a person can make them disagree. Production systems run a consistency check at startup. It finds segments listed but missing (repair from a replica, or fail loudly) and files present but not listed (orphans from a crash between write and register, safe to delete).

Next we use the log to safely *replace* segments: compaction.
