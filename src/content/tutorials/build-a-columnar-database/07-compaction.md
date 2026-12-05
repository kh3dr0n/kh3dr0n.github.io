---
title: Compaction
order: 7
---

Our buffer flushes often so data becomes queryable quickly. That's good for freshness and bad for everything else. Many small files mean more files to open per query, more catalog entries to check, and worse compression, since a small file has less repetition to exploit.

**Compaction** resolves the tension: write small segments fast, then merge them in the background into fewer, bigger ones. ClickHouse's MergeTree is named after exactly this, and NRDB, Cassandra, RocksDB and every LSM tree do the same.

```text
 time ─────────────────────────────────────────────────▶

 flushes:     [s1][s2][s3][s4][s5][s6][s7][s8]      many small, recent segments
                 \   |   |  /     \   |   |  /
 compaction:      [   s9   ]       [  s10   ]       fewer, bigger, older segments
                         \           /
 later:                 [    s11     ]
```

## The algorithm, and the order that keeps it safe

1. Read every row of the segments to merge.
2. Sort them by time.
3. Write one new segment.
4. **Register** the new segment in the catalog.
5. **Retire** the old segments, and delete their files.

The crash-safety argument is all about steps 4 and 5.

| Crash happens... | After restart | Data |
|---|---|---|
| before step 4 | old segments only; the new file is an unregistered orphan | correct |
| between 4 and 5 | old *and* new segments both registered | rows counted **twice** |
| after step 5 | new segment only | correct |

Doing step 5 before step 4 would make the middle case "neither old nor new": **missing** data. Duplicates are detectable and repairable. A real system would notice that the new segment's log entry records which segments it replaced, and retire them on startup. Missing data is gone. When you have to pick a failure mode, pick the one you can recover from.

## Retiring segments

The log needs a second kind of record. In `catalog.go`, extend `walRecord`:

```go
// walRecord is one line of the catalog log: a segment was added, or
// some segments were retired (replaced by compaction or expired).
type walRecord struct {
	Type    string       `json:"type"` // "add" or "retire"
	Segment *segmentJSON `json:"segment,omitempty"`
	Paths   []string     `json:"paths,omitempty"`
}
```

Teach `apply` about it. Because replay uses the same function, restarts automatically respect retirements:

```go
func (c *Catalog) apply(rec walRecord) {
	switch rec.Type {
	case "add":
		m := fromJSON(rec.Segment)
		c.segments = append(c.segments, m)
		c.nextID = max(c.nextID, m.ID+1)
	case "retire":
		dead := toSet(rec.Paths)
		kept := c.segments[:0]
		for _, s := range c.segments {
			if _, gone := dead[s.Path]; !gone {
				kept = append(kept, s)
			}
		}
		c.segments = kept
	}
}
```

And add `Retire`:

```go
// Retire durably removes segments from the index, then deletes their files.
func (c *Catalog) Retire(paths []string) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	if err := c.commit(walRecord{Type: "retire", Paths: paths}); err != nil {
		return err
	}
	for _, p := range paths {
		os.Remove(p)
	}
	return nil
}
```

The log record comes before the file deletion, for the same reason as before. If we crash after the record but before `os.Remove`, we're left with an unreferenced file, which a startup cleanup can delete.

## Compact

Create `compact.go`:

```go
package columndb

import "sort"

// Compact merges segments into one new segment. Order matters for crash
// safety: write the new file, register it, and only then retire the old
// ones. A crash in between leaves duplicates, never missing data.
func Compact(c *Catalog, toMerge []SegmentMeta) error {
	if len(toMerge) < 2 {
		return nil
	}

	var rows []Row
	for _, s := range toMerge {
		if err := scanSegment(s.Path, func(r Row) { rows = append(rows, r) }); err != nil {
			return err
		}
	}
	// Sorted by time, segments get tight [min,max] ranges and compress better.
	sort.Slice(rows, func(i, j int) bool { return rows[i].Timestamp < rows[j].Timestamp })

	id, path := c.NewSegmentPath()
	if err := WriteSegment(path, rows); err != nil {
		return err
	}
	if err := c.Register(statsFor(id, path, rows)); err != nil {
		return err
	}

	old := make([]string, len(toMerge))
	for i, s := range toMerge {
		old[i] = s.Path
	}
	return c.Retire(old)
}
```

Sorting is more than tidiness. In a sorted segment, neighbouring rows have similar timestamps and often the same metric and host, so delta and dictionary encodings shrink them dramatically. Parquet also stores min/max statistics per **row group** (a chunk of rows inside the file), and sorted data makes those ranges tight, so readers can skip parts of a file, not just whole files. ClickHouse takes this further: its `ORDER BY` key defines the sort order of every part, and its sparse index points into that order.

## Try it

Replace `cmd/tryit/main.go`:

```go
package main

import (
	"fmt"
	"os"
	"time"

	"columndb"
)

func main() {
	os.RemoveAll("data")
	catalog, err := columndb.OpenCatalog("data")
	if err != nil {
		panic(err)
	}
	defer catalog.Close()

	buf := columndb.NewBuffer(catalog, 2, time.Minute)
	for i := range 8 {
		buf.Add(columndb.Row{Timestamp: int64(100 + i), MetricName: "cpu.usage", Value: float64(i), Host: "host-a"})
	}
	buf.Close()

	all := columndb.Filter{From: 0, To: 1000}
	before := catalog.Prune(all)
	fmt.Printf("before: %d segments\n", len(before))

	if err := columndb.Compact(catalog, before); err != nil {
		panic(err)
	}

	rows, _ := columndb.Query(catalog, all)
	fmt.Printf("after:  %d segment(s), %d rows\n", catalog.SegmentCount(), len(rows))
}
```

```text
before: 4 segments
after:  1 segment(s), 8 rows
```

Segment count down, row count unchanged. `ls data` shows a single `seg-000005.parquet`, and the log tells the whole story:

```text
{"type":"add","segment":{"id":1,"path":"data/seg-000001.parquet",...}}
{"type":"add","segment":{"id":2,"path":"data/seg-000002.parquet",...}}
{"type":"add","segment":{"id":3,"path":"data/seg-000003.parquet",...}}
{"type":"add","segment":{"id":4,"path":"data/seg-000004.parquet",...}}
{"type":"add","segment":{"id":5,"path":"data/seg-000005.parquet",...}}
{"type":"retire","paths":["data/seg-000001.parquet","data/seg-000002.parquet",...]}
```

Notice the new segment is number 5, not 2. That's the never-reuse-a-name rule from the last chapter doing its job.

## Choosing what to merge

We merged everything, which is fine for a demo. Real compaction policies decide which segments go together:

- **Size-tiered**: merge segments of similar size, so data moves up through tiers (small to medium to large). Cheap to run, used by Cassandra and ClickHouse.
- **Time-windowed**: only merge segments from the same time window (say, the same hour). Every segment then covers a narrow time range, which keeps pruning sharp and makes retention trivial (chapter 10).
- **Leveled**: keep each level's key ranges non-overlapping. Better reads, more write amplification. Used by RocksDB.

Compaction is a background job, so it will run *while* queries read the very segments it's deleting. That's a concurrency problem, and it's next.

## The log keeps growing

One more thing: `catalog.wal` only ever grows. Every add and retire stays forever, so startup replay gets slower over time. The standard fix is a **checkpoint**: write the current state to a fresh file, then atomically rename it over the old log. Try building it yourself. Write `catalog.wal.tmp` containing one `add` per live segment, `fsync` it, then `os.Rename` it over `catalog.wal`.
