---
title: Buffering writes
order: 3
---

Rows arrive one at a time, but segments should hold thousands of them. In between sits a buffer that collects rows in memory and decides when to flush them to a new segment.

## When to flush?

There are two natural triggers, and each one alone has a flaw:

| Policy | Good at | Bad at |
|---|---|---|
| **Size**: every N rows | big, efficient segments under heavy load | under light load, data sits in memory for a long time before it's durable or queryable |
| **Time**: every N seconds | bounds how stale data can get | under heavy load, segments grow huge and memory spikes |
| **Both**, whichever comes first | the standard compromise | nothing serious, which is why everyone uses it |

ClickHouse's async inserts, the Prometheus TSDB head block and NRDB's ingest pipeline all use some version of "size or time, whichever first". So will we.

```text
            Add(row)                    ticker (every maxAge/4)
               │                                │
               ▼                                ▼
     ┌───────────────────┐  len >= maxRows?   oldest row older
     │  []Row in memory  │ ──────────────┐    than maxAge? ──┐
     └───────────────────┘               ▼                   ▼
                                  flush ──▶ seg-000001.parquet
```

## The buffer

Create `buffer.go`:

```go
package columndb

import (
	"fmt"
	"path/filepath"
	"sync"
	"time"
)

// Buffer collects rows in memory and flushes them to a new segment when
// it holds maxRows rows or its oldest row is older than maxAge,
// whichever comes first.
type Buffer struct {
	mu       sync.Mutex
	rows     []Row
	maxRows  int
	maxAge   time.Duration
	firstAdd time.Time // when the oldest buffered row arrived

	dir    string
	nextID int

	done      chan struct{}
	closeOnce sync.Once
}

func NewBuffer(dir string, maxRows int, maxAge time.Duration) *Buffer {
	b := &Buffer{dir: dir, maxRows: maxRows, maxAge: maxAge, nextID: 1, done: make(chan struct{})}
	go b.ticker()
	return b
}

// Add appends a row and flushes if the buffer is full.
func (b *Buffer) Add(r Row) error {
	b.mu.Lock()
	defer b.mu.Unlock()

	if len(b.rows) == 0 {
		b.firstAdd = time.Now()
	}
	b.rows = append(b.rows, r)

	if len(b.rows) >= b.maxRows {
		return b.flushLocked()
	}
	return nil
}
```

The size trigger lives in `Add`. The time trigger can't, because if no rows arrive, `Add` is never called and an old row would wait forever. So a small background goroutine checks the age. Add this to `buffer.go`:

```go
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
			if len(b.rows) > 0 && time.Since(b.firstAdd) >= b.maxAge {
				b.flushLocked()
			}
			b.mu.Unlock()
		}
	}
}
```

Checking four times per `maxAge` means a row waits at most about 1.25 × `maxAge` before it's flushed.

And the flush itself, plus a way to shut down cleanly:

```go
// flushLocked writes the buffered rows as a new segment.
// The caller must hold b.mu.
func (b *Buffer) flushLocked() error {
	if len(b.rows) == 0 {
		return nil
	}
	path := filepath.Join(b.dir, fmt.Sprintf("seg-%06d.parquet", b.nextID))
	b.nextID++

	if err := WriteSegment(path, b.rows); err != nil {
		return err
	}
	fmt.Printf("flushed %d rows -> %s\n", len(b.rows), path)
	b.rows = nil
	return nil
}

// Flush writes whatever is buffered, regardless of thresholds.
func (b *Buffer) Flush() error {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.flushLocked()
}

// Close stops the background ticker and flushes what's left.
// Call it on shutdown, or buffered rows are lost.
func (b *Buffer) Close() error {
	b.closeOnce.Do(func() { close(b.done) })
	return b.Flush()
}
```

The `sync.Mutex` isn't decoration. Many goroutines (one per client connection, say) will call `Add` at the same time, and the ticker runs on its own goroutine too. Without the lock, two of them could append to `b.rows` at once and lose a row, or flush the same rows twice.

## Try it

Replace `cmd/tryit/main.go`:

```go
package main

import (
	"os"
	"time"

	"columndb"
)

func main() {
	os.MkdirAll("data", 0o755)
	buf := columndb.NewBuffer("data", 3, 2*time.Second) // 3 rows or 2 seconds

	for i := range 4 {
		buf.Add(columndb.Row{Timestamp: int64(100 + i), MetricName: "cpu.usage", Value: float64(i), Host: "host-a"})
	}
	// 3 rows flushed right away; the 4th waits in memory...

	time.Sleep(3 * time.Second) // ...until the ticker notices it's 2s old

	buf.Add(columndb.Row{Timestamp: 200, MetricName: "mem.usage", Value: 7, Host: "host-b"})
	buf.Close() // flushes the last row on shutdown
}
```

```bash
go run ./cmd/tryit
```

```text
flushed 3 rows -> data/seg-000001.parquet
flushed 1 rows -> data/seg-000002.parquet
flushed 1 rows -> data/seg-000003.parquet
```

The first line is the size trigger, the second the time trigger, the third the shutdown flush.

## Two problems we'll fix later

**Buffered rows aren't durable.** If the process crashes, rows still in memory are gone. Real systems write every row to a write-ahead log on disk before acknowledging it, then replay the log after a crash. We'll build a write-ahead log for metadata in chapter 6. The same technique applies to rows.

**Buffered rows aren't queryable.** Our queries will only read flushed segments, so a point becomes visible up to about `maxAge` after it's written. Many analytics systems make exactly this trade: freshness measured in seconds, in exchange for simple, fast reads.

Run the program twice and you'll find a third problem: the second run starts again at `seg-000001.parquet` and overwrites the first run's files. Nothing remembers which segments exist. That's the catalog's job, next.
