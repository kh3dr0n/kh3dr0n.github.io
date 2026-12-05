---
title: Concurrency and background compaction
order: 8
---

So far every program ran one thing at a time, so our mutexes were never actually contended. A real database has many clients writing, queries running, and compaction working in the background, all at once. In this chapter we stress-test that, find a real bug, and fix it.

## A stress test

Create `cmd/stress/main.go`. It starts ten writers, a reader that queries in a tight loop, and a crude compactor, all at the same time:

```go
package main

import (
	"fmt"
	"math/rand"
	"os"
	"sync"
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
	buf := columndb.NewBuffer(catalog, 50, 2*time.Second)
	all := columndb.Filter{From: 0, To: 1 << 40}

	// Writers: 10 goroutines, 200 rows each, all calling Add concurrently.
	const writers, perWriter = 10, 200
	var wg sync.WaitGroup
	for w := range writers {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for i := range perWriter {
				buf.Add(columndb.Row{
					Timestamp:  int64(w*perWriter + i),
					MetricName: "cpu.usage",
					Value:      rand.Float64() * 100,
					Host:       fmt.Sprintf("host-%d", w%3),
				})
			}
		}()
	}

	// One reader querying in a loop while the writers run.
	stop := make(chan struct{})
	var bg sync.WaitGroup
	bg.Add(1)
	go func() {
		defer bg.Done()
		for {
			select {
			case <-stop:
				return
			default:
				if _, err := columndb.Query(catalog, all); err != nil {
					fmt.Println("QUERY ERROR:", err)
				}
			}
		}
	}()

	// One compactor merging the oldest segments every few milliseconds.
	bg.Add(1)
	go func() {
		defer bg.Done()
		for {
			select {
			case <-stop:
				return
			case <-time.After(5 * time.Millisecond):
				if segs := catalog.Prune(all); len(segs) >= 4 {
					if err := columndb.Compact(catalog, segs[:4]); err != nil {
						fmt.Println("COMPACT ERROR:", err)
					}
				}
			}
		}
	}()

	wg.Wait()
	buf.Close()
	close(stop)
	bg.Wait()

	rows, err := columndb.Query(catalog, all)
	if err != nil {
		panic(err)
	}
	fmt.Printf("segments: %d, rows: %d (expected %d)\n", catalog.SegmentCount(), len(rows), writers*perWriter)
}
```

Run it with Go's **race detector**, several times:

```bash
go run -race ./cmd/stress
```

The `-race` flag matters. Races are nondeterministic, so a run that prints the right number proves little. The race detector instruments every memory access and reports any two goroutines touching the same memory without synchronization, even when the output happens to look right.

Typical output over three runs:

```text
QUERY ERROR: open data/seg-000020.parquet: no such file or directory
segments: 7, rows: 2000 (expected 2000)
---
segments: 4, rows: 2000 (expected 2000)
---
segments: 10, rows: 2000 (expected 2000)
```

Two things to notice:

1. **No `DATA RACE` warnings, and no lost rows.** Every shared structure is guarded by a mutex, so the locking discipline from earlier chapters holds up.
2. **But queries sometimes fail.** That's a real bug, and the race detector can't see it, because it's not a memory race. It's a race on the *filesystem*.

## The bug

```text
 Query goroutine                      Compactor goroutine
 ───────────────                      ───────────────────
 segs := catalog.Prune(...)
   (gets seg-000020 in the list)
                                      Compact([... seg-000020 ...])
                                        Register(seg-000024)
                                        Retire(seg-000020)
                                          os.Remove("seg-000020.parquet")
 scanSegment("seg-000020.parquet")
   ✗ no such file or directory
```

The query took a snapshot of the catalog, and by the time it got to reading, compaction had deleted one of the files. Locking the catalog for the whole query would fix it, but then one slow query would block all writes and compaction. We need a way to say "this file is in use, don't delete it yet".

## Reference counting

Every query **acquires** the segments it's going to read and **releases** them when done. `Retire` still removes segments from the index right away, so new queries won't see them, but it only deletes a file once its last reader has released it.

```text
 refs["seg-000020"]:   0 ──Acquire──▶ 1 ──Retire──▶ 1 (doomed) ──Release──▶ 0 ──▶ os.Remove
```

Add two fields to `Catalog` in `catalog.go`:

```go
type Catalog struct {
	mu       sync.Mutex
	dir      string
	segments []SegmentMeta
	wal      *os.File
	nextID   int

	refs   map[string]int  // path -> readers currently using the file
	doomed map[string]bool // retired paths waiting for their last reader
}
```

Initialize them in `OpenCatalog`:

```go
	c := &Catalog{dir: dir, nextID: 1, refs: map[string]int{}, doomed: map[string]bool{}}
```

Make `Retire` defer deletion of files that are in use:

```go
// Retire durably removes segments from the index. Their files are deleted
// once no query is still reading them.
func (c *Catalog) Retire(paths []string) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	if err := c.commit(walRecord{Type: "retire", Paths: paths}); err != nil {
		return err
	}
	for _, p := range paths {
		if c.refs[p] == 0 {
			os.Remove(p)
		} else {
			c.doomed[p] = true
		}
	}
	return nil
}
```

And add `Acquire` and `Release`:

```go
// Acquire is Prune plus a reference on every returned file, so compaction
// can't delete a file while it is being read. Always pair with Release.
func (c *Catalog) Acquire(f Filter) []SegmentMeta {
	c.mu.Lock()
	defer c.mu.Unlock()
	var out []SegmentMeta
	for _, s := range c.segments {
		if f.mayMatch(s) {
			c.refs[s.Path]++
			out = append(out, s)
		}
	}
	return out
}

// Release drops the references taken by Acquire and deletes any retired
// file whose last reader just finished.
func (c *Catalog) Release(segs []SegmentMeta) {
	c.mu.Lock()
	defer c.mu.Unlock()
	for _, s := range segs {
		c.refs[s.Path]--
		if c.refs[s.Path] == 0 {
			delete(c.refs, s.Path)
			if c.doomed[s.Path] {
				delete(c.doomed, s.Path)
				os.Remove(s.Path)
			}
		}
	}
}
```

Pruning and taking references happen under one lock, so there's no gap where a segment is in our list but not yet protected.

In `query.go`, swap `Prune` for `Acquire`, with a deferred `Release`:

```go
func Query(c *Catalog, f Filter) ([]Row, error) {
	segs := c.Acquire(f)
	defer c.Release(segs)

	var out []Row
	for _, s := range segs {
		err := scanSegment(s.Path, func(r Row) {
			if f.matches(r) {
				out = append(out, r)
			}
		})
		if err != nil {
			return nil, err
		}
	}
	return out, nil
}
```

ClickHouse does exactly this with its parts: a part replaced by a merge stays on disk, marked *outdated*, until no running query holds a reference to it.

## Don't hold the lock while writing to disk

The stress test exposes a performance problem too. `Add` holds the buffer lock during `flushLocked`, which includes writing a Parquet file and two `fsync`s. While one goroutine flushes, every other writer waits.

The fix is to **swap the buffer**: take the rows out under the lock, release it, then write. New rows go into a fresh, empty slice in the meantime. Replace `buffer.go` with this version:

```go
package columndb

import (
	"sync"
	"time"
)

// Buffer collects rows in memory and flushes them to a new segment when
// it holds maxRows rows or its oldest row is older than maxAge,
// whichever comes first.
type Buffer struct {
	mu        sync.Mutex
	rows      []Row
	maxRows   int
	maxAge    time.Duration
	firstAdd  time.Time
	catalog   *Catalog
	flushMu   sync.Mutex // serialises disk writes, not Add
	closeOnce sync.Once
	done      chan struct{}
}

func NewBuffer(catalog *Catalog, maxRows int, maxAge time.Duration) *Buffer {
	b := &Buffer{maxRows: maxRows, maxAge: maxAge, catalog: catalog, done: make(chan struct{})}
	go b.ticker()
	return b
}

// Add appends a row; it flushes when the buffer is full.
func (b *Buffer) Add(r Row) error {
	b.mu.Lock()
	if len(b.rows) == 0 {
		b.firstAdd = time.Now()
	}
	b.rows = append(b.rows, r)
	full := len(b.rows) >= b.maxRows
	b.mu.Unlock()

	if full {
		return b.Flush()
	}
	return nil
}

// ticker flushes stale data even when no new rows arrive.
func (b *Buffer) ticker() {
	t := time.NewTicker(b.maxAge / 4)
	defer t.Stop()
	for {
		select {
		case <-b.done:
			return
		case <-t.C:
			b.mu.Lock()
			stale := len(b.rows) > 0 && time.Since(b.firstAdd) >= b.maxAge
			b.mu.Unlock()
			if stale {
				b.Flush()
			}
		}
	}
}

// Flush swaps the buffer out under the lock, then writes it to disk
// without holding the lock, so writers aren't blocked by disk I/O.
func (b *Buffer) Flush() error {
	b.mu.Lock()
	rows := b.rows
	b.rows = nil
	b.mu.Unlock()
	if len(rows) == 0 {
		return nil
	}

	b.flushMu.Lock()
	defer b.flushMu.Unlock()

	id, path := b.catalog.NewSegmentPath()
	if err := WriteSegment(path, rows); err != nil {
		return err
	}
	return b.catalog.Register(statsFor(id, path, rows))
}

// Close stops the background ticker and flushes what's left.
func (b *Buffer) Close() error {
	b.closeOnce.Do(func() { close(b.done) })
	return b.Flush()
}
```

There are now two locks with distinct jobs: `mu` protects the slice and is held for nanoseconds, while `flushMu` keeps disk writes in order. `flushLocked` is gone.

This is the same "double buffering" Prometheus uses for its head block and that most ingest pipelines use in some form.

## A real background compactor

Our test compactor merged "the first four segments", whatever their size, so big segments got rewritten over and over. A better policy: only merge segments that are still *small*. Add to `compact.go` (and add `"sync"` and `"time"` to its imports):

```go
// smallSegments picks merge candidates: segments under maxRows, oldest first.
func smallSegments(c *Catalog, maxRows, limit int) []SegmentMeta {
	var small []SegmentMeta
	for _, s := range c.Acquire(Filter{From: minTime, To: maxTime}) {
		if s.RowCount < maxRows && len(small) < limit {
			small = append(small, s)
		} else {
			c.Release([]SegmentMeta{s})
		}
	}
	return small
}

const (
	minTime = -1 << 63
	maxTime = 1<<63 - 1
)

// Compactor merges small segments in the background.
type Compactor struct {
	stop chan struct{}
	wg   sync.WaitGroup
}

func StartCompactor(c *Catalog, every time.Duration, maxRows int) *Compactor {
	k := &Compactor{stop: make(chan struct{})}
	k.wg.Add(1)
	go func() {
		defer k.wg.Done()
		t := time.NewTicker(every)
		defer t.Stop()
		for {
			select {
			case <-k.stop:
				return
			case <-t.C:
				segs := smallSegments(c, maxRows, 8)
				if len(segs) >= 2 {
					Compact(c, segs)
				}
				c.Release(segs)
			}
		}
	}()
	return k
}

func (k *Compactor) Stop() {
	close(k.stop)
	k.wg.Wait()
}
```

The compactor is a reader too: it acquires its input segments, so a concurrent `ExpireBefore` or another compaction can't delete them under it. Once merged segments reach `maxRows`, they stop being candidates, which bounds how often the same data is rewritten.

## Run it again

In `cmd/stress/main.go`, delete the hand-written compactor goroutine and start the real one right after creating the buffer:

```go
	buf := columndb.NewBuffer(catalog, 50, 2*time.Second)
	compactor := columndb.StartCompactor(catalog, 5*time.Millisecond, 500)
```

Stop it after the reader has finished:

```go
	close(stop)
	bg.Wait()
	compactor.Stop()
```

```bash
for i in 1 2 3 4 5; do go run -race ./cmd/stress; done
```

```text
segments: 4, rows: 2000 (expected 2000)
segments: 4, rows: 2000 (expected 2000)
segments: 6, rows: 2000 (expected 2000)
segments: 4, rows: 2000 (expected 2000)
segments: 4, rows: 2000 (expected 2000)
```

No query errors, no data races, no lost rows, and 40 flushes compacted down to a handful of segments. `ls data` shows only live segments: every retired file was eventually deleted.

## A remaining, intentional gap

`Compact` calls `Register` and then `Retire`, each under its own lock. A query that runs `Acquire` between the two sees the old segments *and* the new one, and counts those rows twice. It's the same "duplicates, never missing" trade-off as the crash case, now visible to live queries for a few microseconds.

To close it, make the swap atomic: one log record of type `"replace"` that adds the new segment and retires the old ones in a single `commit`. That's a good exercise, and it's how ClickHouse commits a merge.

The storage engine is now concurrent and self-maintaining. Next we make queries smarter about what they compute.
