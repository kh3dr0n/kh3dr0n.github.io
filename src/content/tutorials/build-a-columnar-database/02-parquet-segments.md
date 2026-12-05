---
title: Rows in, Parquet segments out
order: 2
---

The smallest useful piece of a columnar database is a function that takes a batch of rows and writes them to disk as one immutable columnar file. We call that file a **segment**.

## The data model

Create `row.go`:

```go
package columndb

// Row is one data point: a metric value measured on a host at a point in time.
// Think of it as one NRDB event or one row of a ClickHouse table.
type Row struct {
	Timestamp  int64   `parquet:"timestamp" json:"ts"`            // unix seconds
	MetricName string  `parquet:"metric_name,dict" json:"metric"` // dict = dictionary-encoded
	Value      float64 `parquet:"value" json:"value"`
	Host       string  `parquet:"host,dict" json:"host"`
}
```

The `parquet` tags name each column. The `json` tags will matter once we send rows over HTTP in chapter 11.

`dict` turns on **dictionary encoding** for `metric_name` and `host`. Those columns repeat a lot: thousands of rows may share three host names. Parquet stores each distinct value once and replaces every occurrence with a small integer.

```text
 host column, plain                 host column, dictionary-encoded
 ──────────────────                 ───────────────────────────────
 "host-a"                           dictionary: 0="host-a" 1="host-b"
 "host-a"                           values:     0 0 1 0 1 1 ...
 "host-b"                           (then bit-packed: 1 bit per row here)
 "host-a" ...
```

That's a big part of why telemetry compresses so well in columnar formats.

We keep the schema fixed. Real systems support flexible schemas, but a fixed one keeps the focus on the mechanics.

## Writing a segment

Create `segment.go`:

```go
package columndb

import (
	"os"

	"github.com/parquet-go/parquet-go"
)

// WriteSegment writes a batch of rows as one immutable Parquet file.
// Once written, a segment is never edited, only replaced (by compaction).
func WriteSegment(path string, rows []Row) error {
	f, err := os.Create(path)
	if err != nil {
		return err
	}
	defer f.Close()

	w := parquet.NewGenericWriter[Row](f)
	if _, err := w.Write(rows); err != nil {
		return err
	}
	if err := w.Close(); err != nil {
		return err
	}
	return f.Sync()
}
```

Three details are worth knowing:

- `w.Close()` writes the Parquet **footer**: the schema, the location of every column chunk, and per-column statistics. A Parquet file without its footer is unreadable, so a crash mid-write leaves a file that's obviously broken rather than silently wrong.
- `f.Sync()` asks the OS to push the bytes to the physical disk. Without it, "written" can mean "sitting in the OS page cache", and a power cut would lose it.
- **Immutability** is the key design choice. Because a segment never changes, it can be cached forever, copied to other machines without coordination, and read by many queries at once without locks. ClickHouse calls these files *parts*. NRDB calls them *segments*.

## Try it

Create `cmd/tryit/main.go`:

```go
package main

import (
	"fmt"

	"columndb"
)

func main() {
	rows := []columndb.Row{
		{Timestamp: 1735689600, MetricName: "cpu.usage", Value: 42.1, Host: "host-a"},
		{Timestamp: 1735689601, MetricName: "cpu.usage", Value: 43.7, Host: "host-a"},
		{Timestamp: 1735689601, MetricName: "mem.usage", Value: 71.2, Host: "host-b"},
	}

	if err := columndb.WriteSegment("segment_1.parquet", rows); err != nil {
		panic(err)
	}
	fmt.Println("wrote segment_1.parquet")
}
```

```bash
go run ./cmd/tryit
```

Now look at the file with a completely different engine. With [DuckDB](https://duckdb.org) installed:

```bash
duckdb -c "select * from 'segment_1.parquet'"
duckdb -c "select * from parquet_metadata('segment_1.parquet')"
```

The second query shows the column chunks, their encodings and their min/max statistics. Seeing data written by your Go code read back by another database is a good "this is a real format" moment.

Delete `segment_1.parquet` when you're done. From the next chapter on, segments go into a `data/` directory.

## What we have

```text
 []Row ──WriteSegment──▶ seg.parquet   (columnar, compressed, immutable)
```

Writing one file per batch is fine. Writing one file per row would be a disaster: millions of tiny files. Next we add a buffer that decides *when* to write.
