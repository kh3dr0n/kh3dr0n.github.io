---
title: Aggregation pushdown
order: 9
---

Nobody looks at a million raw data points. They ask "what was the average CPU per host over the last hour?" and get back five numbers. Our `Query` answers that badly: it collects every matching row into a slice and hands it to the caller, who then loops over it to compute averages. With a billion matching rows, that slice is the whole problem.

The fix is to compute the answer *where the data is read*, while streaming, and return only the result. That's **aggregation pushdown**, and it's also the idea that makes the distributed version of this database possible.

```text
 without pushdown                         with pushdown

 segments ──rows──▶ []Row (huge) ──▶ avg   segments ──rows──▶ Agg per group ──▶ avg
                    memory: O(rows)                           memory: O(groups)
```

## Partial aggregates

Here's the key question: if I've computed something over segment 1 and segment 2 separately, can I combine the two answers into the answer for both?

| Function | Combine two partial answers? |
|---|---|
| count | yes: add them |
| sum | yes: add them |
| min, max | yes: min of mins, max of maxes |
| **avg** | **no**: the average of two averages is wrong unless both sides have the same count |

Average can't be merged, but it can be *derived*: keep `count` and `sum`, merge those, and divide at the very end. A value that can be merged like this is called a **partial aggregate**, and it's the unit we'll pass between segments now and between machines in chapter 14.

```text
 seg-1: count=2 sum=10      ┐
 seg-2: count=6 sum=12      ├── merge ──▶ count=8 sum=22 ──▶ avg = 2.75
                            ┘
 averaging the averages: (5 + 2) / 2 = 3.5   ✗ wrong
```

Create `aggregate.go`:

```go
package columndb

import "math"

// Agg is a partial aggregate. Partials from different segments, or from
// different machines, merge into one exact result. That property is what
// makes aggregation pushdown and distributed queries possible.
type Agg struct {
	Count int64   `json:"count"`
	Sum   float64 `json:"sum"`
	Min   float64 `json:"min"`
	Max   float64 `json:"max"`
}

func newAgg() Agg { return Agg{Min: math.Inf(1), Max: math.Inf(-1)} }

func (a *Agg) Add(v float64) {
	a.Count++
	a.Sum += v
	a.Min = min(a.Min, v)
	a.Max = max(a.Max, v)
}

func (a *Agg) Merge(b Agg) {
	a.Count += b.Count
	a.Sum += b.Sum
	a.Min = min(a.Min, b.Min)
	a.Max = max(a.Max, b.Max)
}

func (a Agg) Avg() float64 {
	if a.Count == 0 {
		return 0
	}
	return a.Sum / float64(a.Count)
}
```

`newAgg` starts `Min` at +infinity and `Max` at -infinity, so the first real value always replaces them. Starting at zero would report a minimum of 0 for a host whose values are all above 50.

Not every function is this friendly. Exact percentiles and exact distinct counts can't be merged from small partials. Real systems use mergeable *sketches* instead: t-digest or DDSketch for percentiles, HyperLogLog for distinct counts. ClickHouse's `uniq` and `quantile` functions are sketches for exactly this reason.

## Group by

Add the grouping and the aggregate query to `aggregate.go`:

```go
// groupKey picks the GROUP BY value of a row: "host", "metric" or "" (one group).
func groupKey(r Row, by string) string {
	switch by {
	case "host":
		return r.Host
	case "metric":
		return r.MetricName
	default:
		return "*"
	}
}

// Aggregate computes count/sum/min/max per group while streaming segments.
// No matching row is ever collected into a slice: memory stays O(groups).
func Aggregate(c *Catalog, f Filter, groupBy string) (map[string]Agg, error) {
	segs := c.Acquire(f)
	defer c.Release(segs)

	out := map[string]Agg{}
	for _, s := range segs {
		err := scanSegment(s.Path, func(r Row) {
			if !f.matches(r) {
				return
			}
			k := groupKey(r, groupBy)
			a, ok := out[k]
			if !ok {
				a = newAgg()
			}
			a.Add(r.Value)
			out[k] = a
		})
		if err != nil {
			return nil, err
		}
	}
	return out, nil
}

// MergeResults folds one result map into another.
func MergeResults(dst, src map[string]Agg) {
	for k, b := range src {
		a, ok := dst[k]
		if !ok {
			a = newAgg()
		}
		a.Merge(b)
		dst[k] = a
	}
}
```

`MergeResults` isn't used yet. It's here because it's the other half of the idea: anything that produces a `map[string]Agg` (one segment, one shard, one node) can be combined with anything else that does.

## Read fewer columns

Pushdown cut memory. The next cost is I/O. `scanSegment` decodes all four columns of every row, but a query that only counts rows over a time range needs one column: `timestamp`. This is the moment the columnar layout from chapter 2 pays off.

parquet-go decides which columns to read from the struct you give its reader. Fields that aren't in the struct are never read from disk. So make the scanner generic over the row type. In `segment.go`, replace `scanSegment` with:

```go
// scan streams a segment in batches and calls fn for every row. T picks
// the columns: parquet-go only reads the columns that T has fields for.
func scan[T any](path string, fn func(T)) error {
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	defer f.Close()

	r := parquet.NewGenericReader[T](f)
	defer r.Close()

	batch := make([]T, 1024)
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

// scanSegment reads every column of a segment.
func scanSegment(path string, fn func(Row)) error { return scan(path, fn) }
```

Every existing caller keeps working. Now a query can pass a smaller struct:

```text
 seg-000007.parquet
 ┌────────────┬──────────────┬─────────┬─────────┐
 │ timestamp  │ metric_name  │ value   │ host    │
 │ ▓▓▓▓▓▓▓▓▓▓ │              │         │         │   tsOnly{Timestamp}
 │ ▓▓ read ▓▓ │   skipped    │ skipped │ skipped │   reads 1 of 4 column chunks
 │ ▓▓▓▓▓▓▓▓▓▓ │              │         │         │
 └────────────┴──────────────┴─────────┴─────────┘
```

## Answer from metadata

There's one more level: not reading the file at all. The catalog already stores each segment's row count and time range. If a segment lies *entirely* inside the query's range, every one of its rows matches, and its `RowCount` is the answer.

Add to `aggregate.go`:

```go
// tsOnly asks for a single column. Fields that aren't in the struct are
// never read from disk.
type tsOnly struct {
	Timestamp int64 `parquet:"timestamp"`
}

// CountRange counts rows in [from, to]. Segments fully inside the range
// are answered from catalog metadata alone; the others only have their
// timestamp column read.
func CountRange(c *Catalog, from, to int64) (count int64, opened int, err error) {
	segs := c.Acquire(Filter{From: from, To: to})
	defer c.Release(segs)

	for _, s := range segs {
		if s.MinTime >= from && s.MaxTime <= to {
			count += int64(s.RowCount) // no I/O at all
			continue
		}
		opened++
		err := scan(s.Path, func(r tsOnly) {
			if r.Timestamp >= from && r.Timestamp <= to {
				count++
			}
		})
		if err != nil {
			return 0, 0, err
		}
	}
	return count, opened, nil
}
```

So a query now has four tiers, from free to expensive:

```text
 segment outside the range ............ skipped by pruning           (no I/O)
 segment fully inside the range ....... answered from RowCount       (no I/O)
 segment partly inside ................ read the timestamp column    (1 column)
 query needs values ................... read the columns it uses     (k columns)
```

## Try it

Create `cmd/agg/main.go`:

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

	// 100,000 points: 3 metrics x 5 hosts, one segment per 10,000 rows.
	buf := columndb.NewBuffer(catalog, 10_000, time.Minute)
	metrics := []string{"cpu.usage", "mem.usage", "disk.io"}
	for i := range 100_000 {
		buf.Add(columndb.Row{
			Timestamp:  int64(i),
			MetricName: metrics[i%3],
			Value:      float64(i % 100),
			Host:       fmt.Sprintf("host-%d", i%5),
		})
	}
	buf.Close()

	start := time.Now()
	res, err := columndb.Aggregate(catalog,
		columndb.Filter{From: 0, To: 49_999, Metric: "cpu.usage"}, "host")
	if err != nil {
		panic(err)
	}
	fmt.Printf("avg cpu.usage per host, first half (%v):\n", time.Since(start).Round(time.Millisecond))
	for _, h := range []string{"host-0", "host-1", "host-2", "host-3", "host-4"} {
		a := res[h]
		fmt.Printf("  %s  count=%d avg=%.2f min=%.0f max=%.0f\n", h, a.Count, a.Avg(), a.Min, a.Max)
	}

	n, opened, _ := columndb.CountRange(catalog, 5_000, 94_999)
	fmt.Printf("count 5000..94999 = %d, files opened: %d of %d\n", n, opened, catalog.SegmentCount())
}
```

```text
avg cpu.usage per host, first half (18ms):
  host-0  count=3334 avg=47.50 min=0 max=95
  host-1  count=3333 avg=48.51 min=1 max=96
  host-2  count=3333 avg=49.49 min=2 max=97
  host-3  count=3334 avg=50.50 min=3 max=98
  host-4  count=3333 avg=51.51 min=4 max=99
count 5000..94999 = 90000, files opened: 2 of 10
```

The aggregate kept five small structs in memory instead of 16,667 rows. The count touched only the two segments at the edges of the range (rows 0..9999 and 90000..99999), and read one column from each. The eight segments in between were answered from the catalog.

## Going further: row groups

Parquet splits a file into **row groups** and stores min/max statistics for every column of every row group in the footer. That's the same trick as our catalog, one level down: a reader can skip row groups inside a file it did open. Combined with the sorting from chapter 7, a query for a narrow time range reads a few row groups of a few files. parquet-go exposes these through `File.RowGroups()` and each column chunk's `ColumnIndex()`, if you want to add a fifth tier.

Next: what happens to data when it gets old.
