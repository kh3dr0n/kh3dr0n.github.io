---
title: Retention
order: 10
---

Observability data loses value fast. Last minute's CPU is urgent, last month's is a trend line, last year's is usually noise. Every metrics system has a **retention** policy: keep data for N days, then delete it. Without one, disk use grows forever.

In a row store, deleting old data is painful. Old and new rows share pages, so a delete means finding every expired row, marking it, and later rewriting the pages to reclaim space. In our design it's almost free.

## Deleting whole files

Segments are immutable and every one knows its time range. If a segment's newest row is older than the cutoff, *all* of its rows are, and the whole file can go. No scanning, no rewriting.

```text
 cutoff = 7000
                                          │
 [0..999] [1000..1999] ... [6000..6999]   │  [7000..7999] [8000..8999] [9000..9999]
  MaxTime < cutoff: retire the file       │   kept
 ─────────────────────────────────────────┘
```

Create `retention.go`:

```go
package columndb

// ExpireBefore retires every segment whose newest row is older than cutoff.
// Because segments are immutable and time-bounded, deleting old data is
// a metadata operation plus a file delete: no rewriting, no row scanning.
func ExpireBefore(c *Catalog, cutoff int64) (int, error) {
	var old []string
	for _, s := range c.Prune(Filter{From: minTime, To: maxTime}) {
		if s.MaxTime < cutoff {
			old = append(old, s.Path)
		}
	}
	if len(old) == 0 {
		return 0, nil
	}
	return len(old), c.Retire(old)
}
```

Everything hard was already built:

- `Retire` writes a log record, so expired segments stay expired after a restart.
- Reference counting from chapter 8 means a query still reading an expired file finishes normally. The file is deleted when it releases it.

A segment that straddles the cutoff (say 6500..7400) is kept whole, so you store slightly more than the policy says. That's the standard trade-off. ClickHouse's `TTL` on a partition and NRDB's retention both work at file or partition granularity, not per row.

## Compaction fights retention

There's a trap here, and it's one of the more interesting lessons in the tutorial. Let's run it. Create `cmd/retention/main.go`: it writes 10,000 rows (`t = 0..9999`) in segments of 500 rows, compacts everything it's allowed to, and then expires everything before 7000.

```go
package main

import (
	"fmt"
	"os"
	"time"

	"columndb"
)

func load() *columndb.Catalog {
	os.RemoveAll("data")
	catalog, err := columndb.OpenCatalog("data")
	if err != nil {
		panic(err)
	}
	buf := columndb.NewBuffer(catalog, 500, time.Minute)
	for t := range 10_000 {
		buf.Add(columndb.Row{Timestamp: int64(t), MetricName: "cpu.usage", Value: 1, Host: "host-a"})
	}
	buf.Close()

	// Compact until nothing is left to merge.
	for {
		segs := columndb.MergeCandidates(catalog, 100_000)
		if len(segs) < 2 {
			catalog.Release(segs)
			break
		}
		if err := columndb.Compact(catalog, segs); err != nil {
			panic(err)
		}
		catalog.Release(segs)
	}
	return catalog
}

func main() {
	c := load()
	before := c.SegmentCount()
	n, err := columndb.ExpireBefore(c, 7000)
	if err != nil {
		panic(err)
	}
	rows, _ := columndb.Query(c, columndb.Filter{From: 0, To: 6999})
	fmt.Printf("segments=%d expired=%d rows older than 7000 still stored: %d\n", before, n, len(rows))
	c.Close()
}
```

`MergeCandidates` is the `smallSegments` function from chapter 8, exported so a command can call it. In `compact.go`, rename it, drop the `limit` parameter in favour of a fixed 8, and update the call in `StartCompactor`:

```go
func MergeCandidates(c *Catalog, maxRows int) []SegmentMeta {
	// same body as smallSegments, with limit replaced by 8
}
```

```text
segments=1 expired=0 rows older than 7000 still stored: 7000
```

Nothing expired. The compactor did its job perfectly: twenty small segments became one big one. But that one segment covers 0..9999, its `MaxTime` (9999) is never older than the cutoff, and it will stay until *all* of it is expired. Seven thousand rows that should be gone are still on disk, and they'll stay there until the newest row in the file ages out.

```text
 before compaction:   [0..499][500..999] ... [9500..9999]   20 tight segments
 after compaction:    [0 ......................... 9999]     1 wide segment
 retention at 7000:   MaxTime 9999 >= 7000, nothing to delete
```

Late-arriving data causes the same problem without any compaction: one row with yesterday's timestamp in today's segment stretches its range across both days.

## Time-windowed compaction

The fix is to never let a merge cross a time window. Pick a window (one hour, one day) and only merge segments that sit inside the same one. Segments then stay narrow in time, and whole windows expire together.

Replace `MergeCandidates` in `compact.go`:

```go
// MergeCandidates picks segments to compact: segments under maxRows, oldest
// first, all from the same time window. window = 0 means "any window".
func MergeCandidates(c *Catalog, maxRows int, window int64) []SegmentMeta {
	var picked []SegmentMeta
	var bucket int64
	for _, s := range c.Acquire(Filter{From: minTime, To: maxTime}) {
		w, ok := windowOf(s, window)
		fits := ok && s.RowCount < maxRows && len(picked) < 8 &&
			(len(picked) == 0 || w == bucket)
		if fits {
			bucket = w
			picked = append(picked, s)
		} else {
			c.Release([]SegmentMeta{s})
		}
	}
	return picked
}

// windowOf returns the time window a segment belongs to. ok is false if
// the segment spans two windows, so it is never merged.
func windowOf(s SegmentMeta, window int64) (w int64, ok bool) {
	if window == 0 {
		return 0, true
	}
	if s.MinTime/window != s.MaxTime/window {
		return 0, false
	}
	return s.MinTime / window, true
}
```

Pass the window through `StartCompactor`:

```go
func StartCompactor(c *Catalog, every time.Duration, maxRows int, window int64) *Compactor {
	// ...
				segs := MergeCandidates(c, maxRows, window)
	// ...
}
```

In `cmd/stress/main.go`, add a `0` as the last argument to `StartCompactor`. In `cmd/retention/main.go`, run the experiment both ways: give `load` a `window int64` parameter, pass it to `MergeCandidates`, and change `main` to:

```go
func main() {
	for _, w := range []int64{0, 1000} {
		c := load(w)
		before := c.SegmentCount()
		n, err := columndb.ExpireBefore(c, 7000)
		if err != nil {
			panic(err)
		}
		rows, _ := columndb.Query(c, columndb.Filter{From: 0, To: 6999})
		fmt.Printf("window=%-5d segments=%-3d expired=%-3d rows older than 7000 still stored: %d\n",
			w, before, n, len(rows))
		c.Close()
	}
}
```

```text
window=0     segments=1   expired=0   rows older than 7000 still stored: 7000
window=1000  segments=10  expired=7   rows older than 7000 still stored: 0
```

With a window of 1000, compaction still cut 20 segments down to 10, one per window, and retention removed exactly the seven windows before the cutoff.

```text
 window = 1000
 [0..999][1000..1999][2000..2999] ... [6000..6999] │ [7000..7999][8000..8999][9000..9999]
  ◀───────────── 7 segments retired ──────────────▶ │  ◀────── kept ──────▶
```

This is why ClickHouse tables are usually `PARTITION BY toDate(timestamp)`: merges never cross partitions, and dropping a day is dropping a directory. Cassandra's time-window compaction strategy and Prometheus's two-hour blocks are the same idea.

## Run it on a timer

Retention is one more background job, like the buffer's ticker and the compactor. A sketch:

```go
go func() {
	for range time.Tick(time.Hour) {
		cutoff := time.Now().Add(-30 * 24 * time.Hour).Unix()
		if n, err := columndb.ExpireBefore(catalog, cutoff); err == nil && n > 0 {
			log.Printf("retention: expired %d segments", n)
		}
	}
}()
```

That's the end of the single-machine database. It ingests, buffers, persists, prunes, compacts, aggregates and expires, and it's safe under concurrency and crashes. It's also limited by one disk and one CPU. The rest of the tutorial spreads it across machines, starting by putting it behind a network API.
