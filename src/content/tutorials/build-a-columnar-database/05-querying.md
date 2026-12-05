---
title: Querying in two phases
order: 5
---

Now everything comes together. A query runs in two phases with very different costs:

```text
                        ┌───────────────────────────┐
 Filter ──▶ PHASE 1 ──▶ │ catalog.Prune(f)          │  in memory, microseconds
                        │ drops whole segments      │
                        └─────────────┬─────────────┘
                                      │ survivors only
                        ┌─────────────▼─────────────┐
            PHASE 2 ──▶ │ open each file, stream    │  disk I/O, the expensive part
                        │ rows, keep f.matches(r)   │
                        └───────────────────────────┘
```

Phase 1 throws out files. Phase 2 throws out rows inside the files that survived. A segment can pass phase 1 without every row in it matching: its time range overlaps the query but isn't contained in it. That's expected.

## Reading a segment

We need to read Parquet back. Reading a whole file into a slice is simple, but a segment can be large, and we may scan dozens in one query. Instead we stream it in batches and hand each row to a callback.

Add to `segment.go` (and add `"errors"` and `"io"` to its imports):

```go
// scanSegment streams a segment in batches and calls fn for every row,
// so a large file never has to fit in memory at once.
func scanSegment(path string, fn func(Row)) error {
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	defer f.Close()

	r := parquet.NewGenericReader[Row](f)
	defer r.Close()

	batch := make([]Row, 1024)
	for {
		n, err := r.Read(batch)
		for _, row := range batch[:n] {
			fn(row)
		}
		if errors.Is(err, io.EOF) {
			return nil
		}
		if err != nil {
			return err
		}
	}
}

// readSegment loads every row of a segment into memory.
func readSegment(path string) ([]Row, error) {
	var rows []Row
	err := scanSegment(path, func(r Row) { rows = append(rows, r) })
	return rows, err
}
```

`NewGenericReader` takes anything that implements `io.ReaderAt`, which `*os.File` does. Parquet readers need random access, not a stream: they read the footer at the *end* of the file first, then jump straight to the column chunks they need.

Note the order inside the loop: `Read` can return some rows *and* `io.EOF` in the same call, so we process `batch[:n]` before checking the error.

## Matching rows

Pruning asked "could this segment match?". Now we need the exact, per-row version. Add to `catalog.go`, next to `mayMatch`:

```go
// matches is the exact, per-row version of mayMatch.
func (f Filter) matches(r Row) bool {
	return r.Timestamp >= f.From && r.Timestamp <= f.To &&
		(f.Metric == "" || r.MetricName == f.Metric) &&
		(f.Host == "" || r.Host == f.Host)
}
```

`mayMatch` and `matches` are the same logical condition applied at two cost tiers. Keeping them side by side, driven by one `Filter`, makes it hard for them to drift apart.

## The query

Create `query.go`:

```go
package columndb

// Query returns every row matching f. Phase 1 prunes whole segments using
// the catalog (no disk I/O); phase 2 reads only the survivors.
func Query(c *Catalog, f Filter) ([]Row, error) {
	var out []Row
	for _, s := range c.Prune(f) {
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

## Try it

Replace `cmd/tryit/main.go` (and `rm -rf data`):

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

	buf.Add(columndb.Row{Timestamp: 100, MetricName: "cpu.usage", Value: 1, Host: "host-a"})
	buf.Add(columndb.Row{Timestamp: 101, MetricName: "cpu.usage", Value: 2, Host: "host-a"})
	buf.Add(columndb.Row{Timestamp: 102, MetricName: "mem.usage", Value: 3, Host: "host-b"})
	buf.Add(columndb.Row{Timestamp: 103, MetricName: "mem.usage", Value: 4, Host: "host-b"})
	buf.Add(columndb.Row{Timestamp: 900, MetricName: "cpu.usage", Value: 99, Host: "host-a"})
	buf.Close()

	rows, err := columndb.Query(catalog, columndb.Filter{From: 0, To: 200, Metric: "cpu.usage"})
	if err != nil {
		panic(err)
	}
	for _, r := range rows {
		fmt.Printf("ts=%d metric=%s value=%.1f host=%s\n", r.Timestamp, r.MetricName, r.Value, r.Host)
	}
}
```

```text
ts=100 metric=cpu.usage value=1.0 host=host-a
ts=101 metric=cpu.usage value=2.0 host=host-a
```

Pruning removed every other row before a single byte of it was read:

| Row | Removed by |
|---|---|
| `mem.usage` at 102, 103 | pruning: segment 2 has no `cpu.usage` at all, so it was never opened |
| `cpu.usage` at 900 | pruning: segment 3 covers 900..900, outside 0..200 |

Segment 1 was the only file opened. To see that for yourself, add a temporary `fmt.Println("opening", path)` at the top of `scanSegment` and run again. Confirming that pruning really skips files, rather than the filter just happening to produce the right rows, is worth the thirty seconds.

## The storage engine is done

```text
 Add ──▶ Buffer ──flush──▶ seg-*.parquet ──register──▶ Catalog
                                                          │
 Query ──────────────────────────────▶ Prune ─────────────┘──▶ scan survivors
```

That's the architectural skeleton of both ClickHouse and NRDB. It has one embarrassing flaw, though: restart the program and the catalog is empty. The Parquet files are still on disk, but nothing knows they exist. Let's make the catalog survive.
