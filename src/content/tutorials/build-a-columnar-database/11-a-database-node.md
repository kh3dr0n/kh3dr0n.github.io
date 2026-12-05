---
title: A database node
order: 11
---

One machine has one disk, one network card and a fixed number of cores. When the data outgrows it, there are two options: buy a bigger machine (it works until it doesn't) or use more machines. Every system in this space, ClickHouse, NRDB, Druid, Pinot, InfluxDB, takes the second path. The rest of the tutorial does too.

The plan for the next four chapters:

```text
                       ┌──────────────────┐
     clients ────────▶ │   coordinator    │   ch. 12-14: routing, replication,
                       └───┬─────┬─────┬──┘   scatter-gather queries
                           │     │     │
                  ┌────────▼┐ ┌──▼─────┐ ┌▼───────┐
                  │ node 1  │ │ node 2 │ │ node 3 │   ch. 11: one storage engine
                  │ shards  │ │ shards │ │ shards │   per machine, behind HTTP
                  └─────────┘ └────────┘ └────────┘
```

This chapter builds the bottom row: a **node**, which is the storage engine from chapters 2 to 10 behind a small HTTP API. A node knows nothing about other nodes. All cluster logic lives in the coordinator, which keeps nodes simple and lets each half be tested on its own.

## Shards

The coordinator will split data into **shards**: a fixed number of buckets, say 12, with every row belonging to exactly one. A node holds some of them. So the unit a node stores isn't "rows", it's "rows of shard 7".

Each shard gets its own directory, with its own catalog, buffer and compactor. Shards never share a file.

```text
 data/node1/
 ├── shard-000/   catalog.wal  seg-000001.parquet  seg-000002.parquet ...
 ├── shard-003/   catalog.wal  seg-000001.parquet ...
 └── shard-007/   catalog.wal  ...
```

That independence is what will make shards movable later. Moving a shard to another node is copying one directory. Nothing inside it refers to anything outside it.

Create `store.go`:

```go
package columndb

import (
	"fmt"
	"path/filepath"
	"sync"
	"time"
)

// Shard is an independent mini-database: its own catalog, buffer and
// compactor in its own directory. Shards never share files, so they can
// live on any node and move between nodes as whole directories.
type Shard struct {
	Catalog   *Catalog
	Buffer    *Buffer
	compactor *Compactor
}

// Store is everything one node holds: the shards it has been given.
type Store struct {
	dir     string
	maxRows int
	maxAge  time.Duration

	mu     sync.Mutex
	shards map[int]*Shard
}

func OpenStore(dir string, maxRows int, maxAge time.Duration) *Store {
	return &Store{dir: dir, maxRows: maxRows, maxAge: maxAge, shards: map[int]*Shard{}}
}

// shard opens a shard on first use.
func (s *Store) shard(id int) (*Shard, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if sh, ok := s.shards[id]; ok {
		return sh, nil
	}
	cat, err := OpenCatalog(filepath.Join(s.dir, fmt.Sprintf("shard-%03d", id)))
	if err != nil {
		return nil, err
	}
	sh := &Shard{
		Catalog:   cat,
		Buffer:    NewBuffer(cat, s.maxRows, s.maxAge),
		compactor: StartCompactor(cat, 10*time.Second, s.maxRows*10, 3600),
	}
	s.shards[id] = sh
	return sh, nil
}
```

Shards open lazily, on the first write or query that names them. Because `OpenCatalog` replays the log, a node that restarts recovers each shard the moment it's touched. The compactor merges within one-hour windows (timestamps are Unix seconds), so retention keeps working on every shard.

Add writes, queries and shutdown:

```go
func (s *Store) Write(shard int, rows []Row) error {
	sh, err := s.shard(shard)
	if err != nil {
		return err
	}
	for _, r := range rows {
		if err := sh.Buffer.Add(r); err != nil {
			return err
		}
	}
	return nil
}

// Aggregate answers for the given shards only and returns partials.
func (s *Store) Aggregate(shards []int, f Filter, groupBy string) (map[string]Agg, error) {
	out := map[string]Agg{}
	for _, id := range shards {
		sh, err := s.shard(id)
		if err != nil {
			return nil, err
		}
		part, err := Aggregate(sh.Catalog, f, groupBy)
		if err != nil {
			return nil, err
		}
		MergeResults(out, part)
	}
	return out, nil
}

func (s *Store) Close() {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, sh := range s.shards {
		sh.compactor.Stop()
		sh.Buffer.Close()
		sh.Catalog.Close()
	}
}
```

Look at what `Aggregate` returns: partial aggregates, not averages. This is chapter 9's design paying off. A node merges the partials of its own shards with `MergeResults`, and the coordinator will merge the partials of all nodes the same way. Raw rows never cross the network.

The order in `Close` matters too. Stop the compactor first, so it isn't halfway through a merge, then flush the buffer so nothing in memory is lost, then close the log.

## The HTTP API

A node needs three endpoints:

| Endpoint | Body | Does |
|---|---|---|
| `POST /write` | `{"shard": 3, "rows": [...]}` | buffers rows into one shard |
| `POST /aggregate` | `{"shards": [3, 7], "filter": {...}, "group_by": "host"}` | returns partials for those shards |
| `GET /health` | | returns `ok` |

The caller always says which shards it means. A node never decides that for itself.

Create `node/server.go`:

```go
// Package node exposes one Store over HTTP. A node knows nothing about the
// cluster: it stores the shards it is sent and answers for the shards it
// is asked about.
package node

import (
	"encoding/json"
	"net/http"

	"columndb"
)

type WriteRequest struct {
	Shard int            `json:"shard"`
	Rows  []columndb.Row `json:"rows"`
}

type AggregateRequest struct {
	Shards  []int           `json:"shards"`
	Filter  columndb.Filter `json:"filter"`
	GroupBy string          `json:"group_by"`
}

type AggregateResponse struct {
	Groups map[string]columndb.Agg `json:"groups"`
}

func Handler(store *columndb.Store) http.Handler {
	mux := http.NewServeMux()

	mux.HandleFunc("POST /write", func(w http.ResponseWriter, r *http.Request) {
		var req WriteRequest
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		if err := store.Write(req.Shard, req.Rows); err != nil {
			http.Error(w, err.Error(), http.StatusInternalServerError)
			return
		}
		w.WriteHeader(http.StatusNoContent)
	})

	mux.HandleFunc("POST /aggregate", func(w http.ResponseWriter, r *http.Request) {
		var req AggregateRequest
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		groups, err := store.Aggregate(req.Shards, req.Filter, req.GroupBy)
		if err != nil {
			http.Error(w, err.Error(), http.StatusInternalServerError)
			return
		}
		json.NewEncoder(w).Encode(AggregateResponse{Groups: groups})
	})

	mux.HandleFunc("GET /health", func(w http.ResponseWriter, r *http.Request) {
		w.Write([]byte("ok"))
	})
	return mux
}
```

`"POST /write"` uses the method-and-path patterns of Go 1.22's `ServeMux`, so a `GET /write` gets a 405 without any code of ours. The `json` tags we put on `Row` back in chapter 2 and on `Filter` in chapter 4 are the wire format.

## The node binary

Create `cmd/node/main.go`:

```go
package main

import (
	"flag"
	"log"
	"net/http"
	"os"
	"os/signal"
	"time"

	"columndb"
	"columndb/node"
)

func main() {
	addr := flag.String("addr", ":8081", "listen address")
	dir := flag.String("data", "data/node1", "data directory")
	flag.Parse()

	store := columndb.OpenStore(*dir, 5000, time.Second)
	srv := &http.Server{Addr: *addr, Handler: node.Handler(store)}

	go func() {
		stop := make(chan os.Signal, 1)
		signal.Notify(stop, os.Interrupt)
		<-stop
		srv.Close()
	}()

	log.Printf("node listening on %s, data in %s", *addr, *dir)
	if err := srv.ListenAndServe(); err != http.ErrServerClosed {
		log.Fatal(err)
	}
	store.Close() // flush buffers before exiting
}
```

Ctrl-C closes the server, `ListenAndServe` returns `http.ErrServerClosed`, and `store.Close()` flushes every buffer. Kill the process with `kill -9` instead and up to a second of buffered rows is lost, which is the durability window we accepted in chapter 3.

## Try it

```bash
go run ./cmd/node -addr :8081 -data data/node1
```

In another terminal:

```bash
curl -s localhost:8081/health

curl -s -i -X POST localhost:8081/write -d '{"shard":0,"rows":[
  {"ts":100,"metric":"cpu.usage","value":40,"host":"host-a"},
  {"ts":101,"metric":"cpu.usage","value":60,"host":"host-a"},
  {"ts":102,"metric":"cpu.usage","value":90,"host":"host-b"}]}'

sleep 1   # wait for the buffer's time-based flush

curl -s -X POST localhost:8081/aggregate \
  -d '{"shards":[0],"filter":{"from":0,"to":1000,"metric":"cpu.usage"},"group_by":"host"}'
```

```text
ok
HTTP/1.1 204 No Content
{"groups":{"host-a":{"count":2,"sum":100,"min":40,"max":60},"host-b":{"count":1,"sum":90,"min":90,"max":90}}}
```

And on disk, `data/node1/shard-000/` holds `catalog.wal` and `seg-000001.parquet`.

The `sleep` is there because a query only sees flushed segments. Rows still in the buffer are invisible for up to `maxAge`. Real systems close that gap by letting queries read the in-memory buffer too: ClickHouse's in-memory parts, Prometheus's head block. It's a good exercise: have `Store.Aggregate` also fold in the rows currently in each shard's buffer.

We have a database server. Next: running three of them as one database.
