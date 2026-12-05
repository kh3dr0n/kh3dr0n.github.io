---
title: The catalog and pruning
order: 4
---

This is the piece people underestimate, and it's the real secret behind "infinite scaling".

Without a catalog, every query has to open every segment ever written. That's O(all data) per query, forever. With a catalog, a query only opens the segments that could contain an answer, which is O(relevant data).

## The idea

Each time we flush a segment, we already have all its rows in memory. While they're there, we record a few cheap facts about them:

- the smallest and largest timestamp
- the row count
- the distinct metric names and hosts

At query time, we check these facts *before opening any file*. If a segment can't possibly contain a matching row, we skip it.

```text
 query: time 90..110, host = host-b

 catalog                                         decision
 ───────────────────────────────────────────     ────────
 seg-000001  [100..101]  hosts {host-a}          skip: no host-b
 seg-000002  [102..103]  hosts {host-b}          OPEN
 seg-000003  [500..501]  hosts {host-a}          skip: time doesn't overlap
```

This is what ClickHouse does with its sparse primary index and per-part min/max indexes, and what NRDB does with its segment index, just at a much bigger scale.

## Segment metadata

Create `catalog.go`:

```go
package columndb

import (
	"fmt"
	"os"
	"path/filepath"
	"sync"
)

// SegmentMeta is the cheap, in-memory summary of one segment file.
// It answers "could this file contain what I need?" without opening it.
type SegmentMeta struct {
	ID       int
	Path     string
	MinTime  int64
	MaxTime  int64
	RowCount int
	Metrics  map[string]struct{} // distinct metric_name values
	Hosts    map[string]struct{} // distinct host values
}

// statsFor builds the metadata for a batch of rows.
func statsFor(id int, path string, rows []Row) SegmentMeta {
	m := SegmentMeta{
		ID: id, Path: path, RowCount: len(rows),
		MinTime: rows[0].Timestamp, MaxTime: rows[0].Timestamp,
		Metrics: map[string]struct{}{}, Hosts: map[string]struct{}{},
	}
	for _, r := range rows {
		m.MinTime = min(m.MinTime, r.Timestamp)
		m.MaxTime = max(m.MaxTime, r.Timestamp)
		m.Metrics[r.MetricName] = struct{}{}
		m.Hosts[r.Host] = struct{}{}
	}
	return m
}
```

`map[string]struct{}` is Go's idiomatic set: the empty struct takes no memory, so only the keys matter.

## The catalog

The catalog also takes over naming segment files, since it's the one place that knows which names are taken. Add to `catalog.go`:

```go
// Catalog tracks every live segment of one data directory.
type Catalog struct {
	mu       sync.Mutex
	dir      string
	segments []SegmentMeta
	nextID   int
}

func OpenCatalog(dir string) (*Catalog, error) {
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return nil, err
	}
	return &Catalog{dir: dir, nextID: 1}, nil
}

// NewSegmentPath reserves a fresh segment file name.
func (c *Catalog) NewSegmentPath() (int, string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	id := c.nextID
	c.nextID++
	return id, filepath.Join(c.dir, fmt.Sprintf("seg-%06d.parquet", id))
}

// Register records a new segment.
func (c *Catalog) Register(m SegmentMeta) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.segments = append(c.segments, m)
	return nil
}
```

`Register` returns an error it never produces yet. In chapter 6 it will write to disk, and then it can fail.

## Pruning

A query's conditions go in one `Filter` value. We'll reuse it for pruning, row filtering, and later for sending queries over the network (hence the JSON tags). Add to `catalog.go`:

```go
func (m SegmentMeta) hasMetric(name string) bool {
	if name == "" {
		return true
	}
	_, ok := m.Metrics[name]
	return ok
}

func (m SegmentMeta) hasHost(host string) bool {
	if host == "" {
		return true
	}
	_, ok := m.Hosts[host]
	return ok
}

// Filter describes which data a query needs. Empty strings mean "any".
type Filter struct {
	From   int64  `json:"from"`
	To     int64  `json:"to"`
	Metric string `json:"metric,omitempty"`
	Host   string `json:"host,omitempty"`
}

// mayMatch is the pruning test: false means the segment can't contain
// a single matching row, so we never open it.
func (f Filter) mayMatch(s SegmentMeta) bool {
	return s.MaxTime >= f.From && s.MinTime <= f.To && s.hasMetric(f.Metric) && s.hasHost(f.Host)
}

// Prune returns the segments that could contain rows matching f.
func (c *Catalog) Prune(f Filter) []SegmentMeta {
	c.mu.Lock()
	defer c.mu.Unlock()
	var out []SegmentMeta
	for _, s := range c.segments {
		if f.mayMatch(s) {
			out = append(out, s)
		}
	}
	return out
}
```

The time check is an interval-overlap test. A segment covering `[MinTime, MaxTime]` overlaps the query's `[From, To]` unless it ends before the query starts or starts after the query ends.

```text
 query           From ├──────────────┤ To
 overlaps             ├────┤   ├──────────┤    ├──────────────────────┤
 no overlap  ├──┤                                 (ends before From)
 no overlap                                ├───┤  (starts after To)
```

Note that `mayMatch` can only say **"definitely not"** or **"maybe"**. A segment covering 100..200 "may" contain rows for a query on 150..160, but we only know for sure after reading it.

## Wire the buffer to the catalog

The buffer no longer counts file names itself. It asks the catalog for a path, and registers the new segment after writing it. In `buffer.go`, replace the `dir` and `nextID` fields with a catalog:

```go
type Buffer struct {
	mu       sync.Mutex
	rows     []Row
	maxRows  int
	maxAge   time.Duration
	firstAdd time.Time // when the oldest buffered row arrived

	catalog *Catalog

	done      chan struct{}
	closeOnce sync.Once
}

func NewBuffer(catalog *Catalog, maxRows int, maxAge time.Duration) *Buffer {
	b := &Buffer{catalog: catalog, maxRows: maxRows, maxAge: maxAge, done: make(chan struct{})}
	go b.ticker()
	return b
}
```

And change `flushLocked`:

```go
func (b *Buffer) flushLocked() error {
	if len(b.rows) == 0 {
		return nil
	}
	id, path := b.catalog.NewSegmentPath()
	if err := WriteSegment(path, b.rows); err != nil {
		return err
	}
	if err := b.catalog.Register(statsFor(id, path, b.rows)); err != nil {
		return err
	}
	b.rows = nil
	return nil
}
```

Remove the `fmt` and `path/filepath` imports from `buffer.go`; they're no longer used there.

Notice the order: **write the file, then register it.** If we crash in between, there's an orphan file nobody knows about, which wastes disk but is harmless. The reverse order could register a segment whose file doesn't exist, and every query touching it would fail.

## Try it

Replace `cmd/tryit/main.go` (and `rm -rf data` first):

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
	buf := columndb.NewBuffer(catalog, 2, time.Minute)

	// segment 1: host-a, cpu, t=100..101
	buf.Add(columndb.Row{Timestamp: 100, MetricName: "cpu.usage", Value: 1, Host: "host-a"})
	buf.Add(columndb.Row{Timestamp: 101, MetricName: "cpu.usage", Value: 2, Host: "host-a"})
	// segment 2: host-b, mem, t=102..103
	buf.Add(columndb.Row{Timestamp: 102, MetricName: "mem.usage", Value: 3, Host: "host-b"})
	buf.Add(columndb.Row{Timestamp: 103, MetricName: "mem.usage", Value: 4, Host: "host-b"})
	// segment 3: host-a, cpu, t=500..501
	buf.Add(columndb.Row{Timestamp: 500, MetricName: "cpu.usage", Value: 5, Host: "host-a"})
	buf.Add(columndb.Row{Timestamp: 501, MetricName: "cpu.usage", Value: 6, Host: "host-a"})
	buf.Close()

	show := func(label string, f columndb.Filter) {
		fmt.Println(label)
		for _, s := range catalog.Prune(f) {
			fmt.Printf("  %s  [%d..%d] rows=%d\n", s.Path, s.MinTime, s.MaxTime, s.RowCount)
		}
	}
	show("time 90..110:", columndb.Filter{From: 90, To: 110})
	show("time 90..110, host-b:", columndb.Filter{From: 90, To: 110, Host: "host-b"})
	show("all time, cpu.usage:", columndb.Filter{From: 0, To: 1000, Metric: "cpu.usage"})
}
```

```text
time 90..110:
  data/seg-000001.parquet  [100..101] rows=2
  data/seg-000002.parquet  [102..103] rows=2
time 90..110, host-b:
  data/seg-000002.parquet  [102..103] rows=2
all time, cpu.usage:
  data/seg-000001.parquet  [100..101] rows=2
  data/seg-000003.parquet  [500..501] rows=2
```

Every segment missing from that output was skipped based on metadata alone. Scale this to millions of segments and you have the main reason these systems stay fast as data grows: they don't scan more, they prune better.

## Sets don't scale to every column

Storing the distinct hosts works because `host` has low cardinality: a segment might hold thousands of rows but only a handful of hosts. For a column like `trace_id`, where almost every row is unique, the "set" would be as big as the segment itself.

Real systems use **bloom filters** for those columns. A bloom filter is a fixed-size bit array that answers "definitely not present" or "maybe present" using a few hashes, in a few kilobytes no matter how many values went in. ClickHouse calls these *data skipping indexes*. Exact sets or min/max ranges are kept for low-cardinality and sortable columns.

Next, we finally read the data.
