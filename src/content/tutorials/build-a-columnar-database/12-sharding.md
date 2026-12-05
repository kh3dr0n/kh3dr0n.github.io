---
title: Sharding
order: 12
---

We have nodes. Now we need to decide which rows go to which node, and how a query finds them again. That decision is **sharding**, and the way you make it shapes everything else: how evenly load spreads, how well queries prune, and how painful it is to add a machine.

## Two decisions, not one

The naive scheme is `node = hash(row) % number_of_nodes`. It works until you add a fourth node. Then `% 3` becomes `% 4` and about three quarters of all rows now map to a different node. Adding capacity means moving almost the entire dataset.

Instead, split it into two steps:

```text
               hash, fixed forever                 placement, can change
 row ─────────────────────────────▶ shard (0..11) ─────────────────────────▶ node
 (metric, host)                     12 buckets                              3 nodes today,
                                                                            4 tomorrow
```

1. **Row to shard** uses a hash modulo a *fixed* shard count. Pick it once, larger than the number of nodes you'll ever have (12 here, often hundreds or thousands in production). It never changes, so a row's shard never changes.
2. **Shard to node** is a separate, small table. Adding a node means moving a few whole shards to it, and in chapter 11 we made sure a shard is a self-contained directory.

ClickHouse, Elasticsearch, CockroachDB (ranges), Kafka (partitions) and Cassandra (vnodes) all use some version of this split.

## What to hash

The hash key matters as much as the hash. Some options for metrics:

| Shard by | Writes spread evenly? | `host = "host-07"` query touches |
|---|---|---|
| timestamp | no: all current writes hit one shard | every shard |
| random | yes | every shard |
| **metric + host (the series)** | yes, with many series | **one shard** |

Hashing by time is the classic mistake: everything written *now* has nearly the same timestamp, so one node takes all the writes while the others sit idle. Hashing by **series** (the metric name plus the host) spreads writes across all series and keeps each series' points together. Its points all sit in one shard, so each node's catalog still prunes well by host and metric. NRDB and Prometheus-style systems shard by series for exactly this reason.

The cost: one very busy series can't be split across nodes. That's a "hot key", and real systems deal with it by salting the key (adding a small random suffix) for the few series that need it.

## The ring

Create `cluster/ring.go`:

```go
// Package cluster turns independent nodes into one database: it decides
// where each row lives, writes copies to replicas, and fans queries out.
package cluster

import (
	"hash/fnv"

	"columndb"
)

// Ring maps data to nodes in two steps:
//
//	series (metric+host) --hash--> shard --placement--> replica nodes
//
// The shard count is fixed for the life of the cluster; adding nodes means
// moving whole shards, never re-hashing rows.
type Ring struct {
	Shards   int
	Nodes    []string // node base URLs, e.g. http://localhost:8081
	Replicas int      // copies of each shard (replication factor)
}

// ShardOf keeps every point of one series on the same shard, so a
// host="host-a" query still prunes well on each node.
func (r Ring) ShardOf(row columndb.Row) int {
	h := fnv.New32a()
	h.Write([]byte(row.MetricName))
	h.Write([]byte{0})
	h.Write([]byte(row.Host))
	return int(h.Sum32() % uint32(r.Shards))
}

// Owners returns the nodes holding a shard, in preference order:
// the primary first, then its replicas on the following nodes.
func (r Ring) Owners(shard int) []string {
	n := min(r.Replicas, len(r.Nodes))
	out := make([]string, n)
	for i := range n {
		out[i] = r.Nodes[(shard+i)%len(r.Nodes)]
	}
	return out
}
```

The zero byte between metric and host is a separator. Without it, metric `"ab"` with host `"c"` and metric `"a"` with host `"bc"` hash identically.

`Owners` places shard `s` on node `s % 3`. `Replicas` is 1 for this chapter; the next chapter raises it, and that's why `Owners` already returns a list. Our placement is a formula, which keeps the code short. A real cluster stores the shard-to-node table explicitly (in ZooKeeper, etcd, or ClickHouse Keeper) so shards can be moved one at a time.

```text
 shard:   0   1   2   3   4   5   6   7   8   9   10  11
 node:    1   2   3   1   2   3   1   2   3   1   2   3
```

## The coordinator

The coordinator is the front door. Clients send it rows and queries. It routes rows to the right node and fans queries out to all of them. It keeps no data, so you can run as many as you like behind a load balancer.

Create `cluster/coordinator.go`. Start with the struct and a helper for JSON calls:

```go
package cluster

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"sync"
	"time"

	"columndb"
	"columndb/node"
)

// Coordinator is the cluster's front door. It is stateless: run as many
// as you like behind a load balancer.
type Coordinator struct {
	Ring   Ring
	Client *http.Client
}

func NewCoordinator(ring Ring) *Coordinator {
	return &Coordinator{Ring: ring, Client: &http.Client{Timeout: 3 * time.Second}}
}

// post sends body as JSON and decodes the response into out (if not nil).
func (c *Coordinator) post(ctx context.Context, url string, body, out any) error {
	b, err := json.Marshal(body)
	if err != nil {
		return err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, url, bytes.NewReader(b))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := c.Client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode >= 300 {
		return fmt.Errorf("%s: %s", url, resp.Status)
	}
	if out != nil {
		return json.NewDecoder(resp.Body).Decode(out)
	}
	return nil
}
```

The client timeout matters more than it looks. Without one, a node that hangs (rather than refusing connections) would hang every write and query that touches it.

### Writes

A batch of rows from a client usually spans many shards. Group them by shard, then send each group to its node, all in parallel:

```go
// Write splits rows by shard and sends each shard's batch to its node,
// all shards in parallel.
func (c *Coordinator) Write(ctx context.Context, rows []columndb.Row) error {
	byShard := map[int][]columndb.Row{}
	for _, r := range rows {
		s := c.Ring.ShardOf(r)
		byShard[s] = append(byShard[s], r)
	}

	var wg sync.WaitGroup
	errs := make(chan error, len(byShard))
	for shard, batch := range byShard {
		wg.Add(1)
		go func() {
			defer wg.Done()
			errs <- c.writeShard(ctx, shard, batch)
		}()
	}
	wg.Wait()
	close(errs)
	for err := range errs {
		if err != nil {
			return err
		}
	}
	return nil
}

func (c *Coordinator) writeShard(ctx context.Context, shard int, rows []columndb.Row) error {
	owner := c.Ring.Owners(shard)[0]
	return c.post(ctx, owner+"/write", node.WriteRequest{Shard: shard, Rows: rows}, nil)
}
```

Since Go 1.22, each loop iteration gets its own `shard` and `batch` variables, so the goroutines capture the right values without the old `shard, batch := shard, batch` trick.

### Queries: scatter-gather

A query could match rows in any shard. So the coordinator **scatters** it to every node, telling each one which shards to answer for, then **gathers** the partial aggregates and merges them:

```text
                      GET /query?metric=cpu.usage&group_by=host
                                      │
                               ┌──────▼──────┐
                               │ coordinator │
                               └──┬───┬───┬──┘
          shards [0,3,6,9]  ┌─────┘   │   └─────┐  shards [2,5,8,11]
                            ▼         ▼         ▼
                         node 1    node 2    node 3      each scans its shards,
                            │         │         │        returns partial Aggs
                            └─────┐   │   ┌─────┘
                                  ▼   ▼   ▼
                           MergeResults ──▶ count, avg, min, max per host
```

```go
// Aggregate is scatter-gather: ask every node for partial aggregates over
// the shards it owns, in parallel, and merge the answers.
func (c *Coordinator) Aggregate(ctx context.Context, f columndb.Filter, groupBy string) (map[string]columndb.Agg, error) {
	plan := map[string][]int{} // node -> shards it should answer for
	for s := range c.Ring.Shards {
		n := c.Ring.Owners(s)[0]
		plan[n] = append(plan[n], s)
	}

	type answer struct {
		groups map[string]columndb.Agg
		err    error
	}
	answers := make(chan answer, len(plan))
	for n, shards := range plan {
		go func() {
			var resp node.AggregateResponse
			err := c.post(ctx, n+"/aggregate",
				node.AggregateRequest{Shards: shards, Filter: f, GroupBy: groupBy}, &resp)
			answers <- answer{resp.Groups, err}
		}()
	}

	result := map[string]columndb.Agg{}
	var firstErr error
	for range plan {
		a := <-answers
		if a.err != nil {
			if firstErr == nil {
				firstErr = a.err
			}
			continue
		}
		columndb.MergeResults(result, a.groups)
	}
	if firstErr != nil {
		return nil, firstErr
	}
	return result, nil
}
```

One request per *node*, not per shard: a node with four shards merges them locally and sends back one small map. Network traffic is proportional to the number of groups, never to the number of rows. That's chapter 9's partial aggregates, now crossing machines.

The query is only as fast as the slowest node. With a hundred nodes, one slow disk or one long garbage-collection pause delays every query. This is the **tail latency** problem of scatter-gather, and it's why big systems send backup requests to a second replica when the first one is slow ("hedged requests").

## The coordinator binary

Create `cmd/coord/main.go`:

```go
package main

import (
	"encoding/json"
	"flag"
	"log"
	"net/http"
	"strconv"
	"strings"

	"columndb"
	"columndb/cluster"
)

func main() {
	addr := flag.String("addr", ":8080", "listen address")
	nodes := flag.String("nodes", "http://localhost:8081,http://localhost:8082,http://localhost:8083", "comma-separated node URLs")
	shards := flag.Int("shards", 12, "number of shards (fixed for the cluster's lifetime)")
	flag.Parse()

	coord := cluster.NewCoordinator(cluster.Ring{
		Shards: *shards, Nodes: strings.Split(*nodes, ","), Replicas: 1,
	})

	mux := http.NewServeMux()

	// POST /write  body: [{"ts":..,"metric":..,"value":..,"host":..}, ...]
	mux.HandleFunc("POST /write", func(w http.ResponseWriter, r *http.Request) {
		var rows []columndb.Row
		if err := json.NewDecoder(r.Body).Decode(&rows); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		if err := coord.Write(r.Context(), rows); err != nil {
			http.Error(w, err.Error(), http.StatusServiceUnavailable)
			return
		}
		w.WriteHeader(http.StatusNoContent)
	})

	// GET /query?from=0&to=999&metric=cpu.usage&host=&group_by=host
	mux.HandleFunc("GET /query", func(w http.ResponseWriter, r *http.Request) {
		q := r.URL.Query()
		from, _ := strconv.ParseInt(q.Get("from"), 10, 64)
		to, _ := strconv.ParseInt(q.Get("to"), 10, 64)
		f := columndb.Filter{From: from, To: to, Metric: q.Get("metric"), Host: q.Get("host")}

		groups, err := coord.Aggregate(r.Context(), f, q.Get("group_by"))
		if err != nil {
			http.Error(w, err.Error(), http.StatusServiceUnavailable)
			return
		}
		type row struct {
			Count int64   `json:"count"`
			Avg   float64 `json:"avg"`
			Min   float64 `json:"min"`
			Max   float64 `json:"max"`
		}
		out := map[string]row{}
		for k, a := range groups {
			out[k] = row{a.Count, a.Avg(), a.Min, a.Max}
		}
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(out)
	})

	log.Printf("coordinator on %s -> %s", *addr, *nodes)
	log.Fatal(http.ListenAndServe(*addr, mux))
}
```

Averages are computed here, at the very edge, from merged counts and sums. Everything before this point passes partials.

The ports start at 8080 rather than the round-looking 7000 because on macOS port 7000 belongs to the AirPlay receiver, which answers every request with `403 Forbidden`.

## A load generator

Create `cmd/load/main.go`. It sends synthetic points for 3 metrics and 20 hosts, 1,000 per request:

```go
package main

import (
	"bytes"
	"encoding/json"
	"flag"
	"fmt"
	"math/rand"
	"net/http"

	"columndb"
)

// load sends batches of synthetic points to the coordinator.
func main() {
	url := flag.String("url", "http://localhost:8080/write", "coordinator write URL")
	points := flag.Int("points", 100000, "total points")
	batch := flag.Int("batch", 1000, "points per request")
	flag.Parse()

	metrics := []string{"cpu.usage", "mem.usage", "disk.io"}
	sent := 0
	for sent < *points {
		rows := make([]columndb.Row, 0, *batch)
		for i := 0; i < *batch && sent < *points; i++ {
			rows = append(rows, columndb.Row{
				Timestamp:  int64(sent),
				MetricName: metrics[sent%len(metrics)],
				Value:      rand.Float64() * 100,
				Host:       fmt.Sprintf("host-%02d", sent%20),
			})
			sent++
		}
		body, _ := json.Marshal(rows)
		resp, err := http.Post(*url, "application/json", bytes.NewReader(body))
		if err != nil {
			panic(err)
		}
		resp.Body.Close()
		if resp.StatusCode != http.StatusNoContent {
			panic(resp.Status)
		}
	}
	fmt.Printf("sent %d points\n", sent)
}
```

## Try it

Five terminals, or one with `&`:

```bash
go run ./cmd/node -addr :8081 -data data/node1 &
go run ./cmd/node -addr :8082 -data data/node2 &
go run ./cmd/node -addr :8083 -data data/node3 &
go run ./cmd/coord &

go run ./cmd/load -points 30000
sleep 2
curl -s 'localhost:8080/query?from=0&to=29999&group_by=metric'
curl -s 'localhost:8080/query?from=0&to=29999&metric=cpu.usage&host=host-07'
```

```text
sent 30000 points
{"cpu.usage":{"count":10000,"avg":49.97,"min":0.0027,"max":99.99},
 "disk.io":{"count":10000,"avg":50.41,"min":0.0207,"max":99.99},
 "mem.usage":{"count":10000,"avg":49.72,"min":0.0080,"max":99.99}}
{"*":{"count":500,"avg":49.30,"min":0.0431,"max":99.81}}
```

(Numbers shortened here; yours will differ, since the values are random.) Every one of the 30,000 points is accounted for, spread across three processes. `host-07`'s CPU series lives on a single shard. Look at the disk:

```text
 data/node1: shard-000 shard-003 shard-006 shard-009
 data/node2: shard-001 shard-004 shard-007 shard-010
 data/node3: shard-002 shard-005 shard-008 shard-011
```

That's the placement table from earlier, on disk.

## Now break it

Stop node 2 (`kill %2`, or Ctrl-C in its terminal) and query again:

```text
Post "http://localhost:8082/aggregate": dial tcp [::1]:8082: connect: connection refused
```

The whole query fails, and writes for node 2's shards fail too. With three nodes and no copies, we've made the database *three times* as likely to be unavailable as a single machine: any one of them going down takes a third of the data with it.

At least it fails loudly. Returning the merged answer from nodes 1 and 3 would have been easy, and it would have been a lie: counts and averages that look plausible and are wrong. A query that silently drops a third of the data is worse than one that errors.

The fix is to keep more than one copy of every shard. Next: replication.
