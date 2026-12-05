---
title: Replication
order: 13
---

Last chapter ended with one dead node taking the whole database down. The fix is to store every shard on more than one node. The number of copies is the **replication factor** (RF). With RF = 2, any single node can fail and every shard still has a live copy.

## Placement

`Ring.Owners` already returns a list: the shard's primary node plus the next `Replicas - 1` nodes around the ring. Setting `Replicas: 2` is all the placement change we need:

```text
 shard:      0   1   2   3   4   5   6   7   8   9   10  11
 primary:    1   2   3   1   2   3   1   2   3   1   2   3
 replica:    2   3   1   2   3   1   2   3   1   2   3   1
```

Every node now holds 8 of the 12 shards, and each node's shards are shared with *both* other nodes. That spread matters: when node 2 dies, its load falls on nodes 1 and 3 together instead of doubling one neighbour's work.

Copies cost disk. RF = 2 doubles storage, RF = 3 (the usual production choice) triples it. Columnar compression helps a lot here; it's one reason replicated columnar stores are affordable at all.

## How many acks?

A write now goes to two nodes. When do we tell the client "saved"?

| Wait for | Called | Survives one node down? | Risk |
|---|---|---|---|
| all replicas | W = RF | no: any down replica blocks writes | none, but no availability |
| a majority | W = RF/2 + 1 | yes, with RF = 3 | standard choice |
| one replica | W = 1 | yes | a lagging replica can miss writes |

This number is the **write quorum** (W). With RF = 2 there's no useful majority (2 of 2 is "all"), so we'll use W = 1 and handle the lag explicitly. With RF = 3, W = 2 is the classic setting.

There's a matching **read quorum** (R): how many replicas a query asks. If `R + W > RF`, every read overlaps at least one replica that has the latest write. Our queries read one replica per shard (R = 1), so with W = 1 a query can briefly miss a write that only one replica has so far. For metrics that's an easy trade: a dashboard that's a second behind is fine, a dashboard that's down is not. Cassandra lets you pick R and W per query, for exactly this reason.

## Quorum writes

Give the coordinator a write quorum. In `cluster/coordinator.go`:

```go
type Coordinator struct {
	Ring        Ring
	WriteQuorum int // acks needed per shard before a write succeeds
	Client      *http.Client
}

func NewCoordinator(ring Ring, writeQuorum int) *Coordinator {
	return &Coordinator{Ring: ring, WriteQuorum: writeQuorum, Client: &http.Client{Timeout: 3 * time.Second}}
}
```

Now `writeShard` sends to every owner in parallel and returns as soon as `WriteQuorum` of them succeed. Here's the obvious version. **It has a bug**; see if you can spot it before reading on.

```go
func (c *Coordinator) writeShard(ctx context.Context, shard int, rows []columndb.Row) error {
	owners := c.Ring.Owners(shard)
	acks := make(chan error, len(owners))
	req := node.WriteRequest{Shard: shard, Rows: rows}
	for _, n := range owners {
		go func() {
			acks <- c.post(ctx, n+"/write", req, nil)
		}()
	}
	ok := 0
	var lastErr error
	for range owners {
		if err := <-acks; err != nil {
			lastErr = err
		} else if ok++; ok >= c.WriteQuorum {
			return nil // quorum reached: answer the client now
		}
	}
	return fmt.Errorf("shard %d: %d/%d acks, need %d: %v", shard, ok, len(owners), c.WriteQuorum, lastErr)
}
```

## The bug: a cancelled context

Run three nodes and a coordinator with `-replicas 2 -w 1`, send 30,000 points, and ask node 1 and node 2 directly how many rows each holds for the four shards they share (0, 3, 6 and 9). Each should hold exactly 9,000:

```bash
curl -s -X POST localhost:8081/aggregate -d '{"shards":[0,3,6,9],"filter":{"from":0,"to":99999}}'
curl -s -X POST localhost:8082/aggregate -d '{"shards":[0,3,6,9],"filter":{"from":0,"to":99999}}'
```

```text
node1: count=8867
node2: count=8783
```

Both replicas are missing rows, and they're missing *different* rows. Every write returned success.

Follow one write. The coordinator's HTTP handler passes `r.Context()` into `Write`. The first replica acks, the quorum of 1 is met, `writeShard` returns, and the handler returns `204`. The moment a Go HTTP handler returns, **its request context is cancelled**. The second replica's request was made with that context, and it's still in flight. Go aborts it.

```text
 coordinator handler            replica A               replica B
 ───────────────────            ─────────               ─────────
 POST /write ──────────────────▶ (fast)
             ─────────────────────────────────────────▶ (slower)
 ◀── ack ───────────────────────┘
 quorum met, return 204
 r.Context() cancelled ───────────────────────────────▶ ✗ request aborted
```

The quorum logic was right. The bug is in what "the rest of the write" was tied to. Background work that must outlive a request needs its own context. Go 1.21 added `context.WithoutCancel` for this: it keeps the parent's values but drops its cancellation. We still want a deadline, so wrap it in a timeout:

```go
	// Replica writes must finish even after we've answered the client
	// (we return as soon as the quorum is met), so they get their own
	// context instead of the request's, which is cancelled on return.
	bg, cancel := context.WithTimeout(context.WithoutCancel(ctx), 10*time.Second)
```

## The second problem: a node that was away

With the context fixed, both replicas match: 9,000 and 9,000. Now stop node 2, send 3,000 more points (they all succeed: W = 1 and every shard has another live owner), and start node 2 again:

```text
after 30000: node1=9000 node2=9000
sent 3000 points
node2 back:  node1=9900 node2=9000
```

Node 2 is back, and it's missing the 900 rows written to those shards while it was down. It always will be: nothing tells it about them. Queries that happen to read node 2's copy return wrong totals from now on, and if node 1 dies later, those rows are gone for good.

The coordinator knew at the time that node 2's write failed. It should remember. That's **hinted handoff**: when a replica write fails, keep a "hint" (the node and the request) and retry it in the background until it succeeds. Cassandra and Dynamo-style systems do exactly this.

```text
 node 2 down           coordinator                       node 2 back
 ───────────           ───────────                       ───────────
 write ✗ ─────────▶  hints: [(node2, shard 3, rows...)]
                     every 2s: retry ✗, retry ✗ ...
                                         retry ────────▶ ✓  hint dropped
```

## The final writeShard

Add the hint store to the coordinator:

```go
type Coordinator struct {
	Ring        Ring
	WriteQuorum int // acks needed per shard before a write succeeds
	Client      *http.Client

	hintsMu sync.Mutex
	hints   []hint // writes a replica missed, to be replayed later
}

// hint is a write that failed on one replica after the quorum succeeded.
type hint struct {
	node string
	req  node.WriteRequest
}

func NewCoordinator(ring Ring, writeQuorum int) *Coordinator {
	c := &Coordinator{Ring: ring, WriteQuorum: writeQuorum, Client: &http.Client{Timeout: 3 * time.Second}}
	go c.replayHints()
	return c
}

// replayHints retries missed writes until each replica accepts them
// (hinted handoff), so a node that was down catches up when it returns.
func (c *Coordinator) replayHints() {
	for range time.Tick(2 * time.Second) {
		c.hintsMu.Lock()
		todo := c.hints
		c.hints = nil
		c.hintsMu.Unlock()

		for _, h := range todo {
			if err := c.post(context.Background(), h.node+"/write", h.req, nil); err != nil {
				c.addHint(h) // still down: keep it for the next round
			}
		}
	}
}

func (c *Coordinator) addHint(h hint) {
	c.hintsMu.Lock()
	c.hints = append(c.hints, h)
	c.hintsMu.Unlock()
}
```

And the finished `writeShard`, with both fixes:

```go
func (c *Coordinator) writeShard(ctx context.Context, shard int, rows []columndb.Row) error {
	owners := c.Ring.Owners(shard)
	acks := make(chan error, len(owners))
	// Replica writes must finish even after we've answered the client
	// (we return as soon as the quorum is met), so they get their own
	// context instead of the request's, which is cancelled on return.
	bg, cancel := context.WithTimeout(context.WithoutCancel(ctx), 10*time.Second)
	var wg sync.WaitGroup
	req := node.WriteRequest{Shard: shard, Rows: rows}
	for _, n := range owners {
		wg.Add(1)
		go func() {
			defer wg.Done()
			err := c.post(bg, n+"/write", req, nil)
			if err != nil {
				c.addHint(hint{node: n, req: req})
			}
			acks <- err
		}()
	}
	go func() { wg.Wait(); cancel() }()
	ok := 0
	var lastErr error
	for range owners {
		if err := <-acks; err != nil {
			lastErr = err
		} else if ok++; ok >= c.WriteQuorum {
			return nil
		}
	}
	return fmt.Errorf("shard %d: %d/%d acks, need %d: %v", shard, ok, len(owners), c.WriteQuorum, lastErr)
}
```

The `cancel` for the detached context runs once *all* replica writes finish, not when the function returns. `acks` is buffered with room for every owner, so late goroutines never block on a channel nobody reads.

In `cmd/coord/main.go`, add the two flags and pass them through:

```go
	replicas := flag.Int("replicas", 2, "copies of each shard")
	quorum := flag.Int("w", 1, "replica acks required per write")
	flag.Parse()

	coord := cluster.NewCoordinator(cluster.Ring{
		Shards: *shards, Nodes: strings.Split(*nodes, ","), Replicas: *replicas,
	}, *quorum)
```

## Try it

Same experiment, fixed code:

```bash
rm -rf data
go run ./cmd/node -addr :8081 -data data/node1 &
go run ./cmd/node -addr :8082 -data data/node2 &
go run ./cmd/node -addr :8083 -data data/node3 &
go run ./cmd/coord -replicas 2 -w 1 &

go run ./cmd/load -points 30000
# compare node1 and node2 on shards 0,3,6,9 with the curl commands above
kill %2                              # stop node 2
go run ./cmd/load -points 3000
go run ./cmd/node -addr :8082 -data data/node2 &
sleep 5
# compare again
```

```text
after 30000: node1=9000 node2=9000
sent 3000 points
node2 back:  node1=9900 node2=9900
```

Both replicas are identical, including the writes node 2 slept through. On disk, each node now holds 8 shard directories:

```text
 data/node1: shard-000 shard-002 shard-003 shard-005 shard-006 shard-008 shard-009 shard-011
 data/node2: shard-000 shard-001 shard-003 shard-004 shard-006 shard-007 shard-009 shard-010
 data/node3: shard-001 shard-002 shard-004 shard-005 shard-007 shard-008 shard-010 shard-011
```

## What our hints don't handle

Hinted handoff is a best-effort repair, and ours is minimal on purpose. Things a production system adds:

- **Hints live in memory.** Restart the coordinator and they're gone. Real systems write hints to disk, with a size limit and an expiry.
- **Retries aren't idempotent.** Here's a nasty one. Run the buggy request-context version *with* hinted handoff and node 2 ends up with 10,548 rows where 9,900 belong, and node 1 with 11,067. A cancelled request can still reach the node and be applied, and then the hint replays it a second time. Retrying a non-idempotent write turns "maybe lost" into "maybe duplicated". The cure is giving every batch an ID and having nodes ignore IDs they've seen.
- **Hints only cover what the coordinator saw.** If a disk dies, or a different coordinator handled the write, nobody has a hint. That needs **anti-entropy**: replicas periodically compare their data (for example, by hashing each segment or time window) and copy over what's missing. Cassandra does this with Merkle trees.

Writes now survive a node failure. Queries don't yet: the scatter-gather from chapter 12 always asks the primary, so with node 2 down every query still fails. That's the last piece.
