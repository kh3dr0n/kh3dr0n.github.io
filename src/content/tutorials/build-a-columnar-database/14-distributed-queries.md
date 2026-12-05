---
title: Distributed queries
order: 14
---

Every shard now has two copies, but the scatter-gather from chapter 12 only ever asks the first one. Kill node 2 and queries still fail, even though node 3 holds a copy of every shard node 2 was primary for. This chapter makes queries use the replicas, and in doing so turns the coordinator's `Aggregate` into a small query planner.

## Two rules

1. **Each shard is answered exactly once.** Asking both replicas of a shard and merging the answers would count every row twice. Replication is for availability, not for adding up.
2. **Never return a partial answer silently.** If some shard has no live replica, the query fails. A count that's quietly missing a twelfth of the data looks right and isn't.

## The plan, and re-planning

The query runs in rounds. Each round assigns every unanswered shard to its first owner not known to be down, sends one request per node, and collects answers. If a node fails, it's marked down and its shards go back into the pending list for the next round, where they land on their next replica.

```text
 round 1:  node1 ← [0,3,6,9]     node2 ← [1,4,7,10]     node3 ← [2,5,8,11]
                     ✓                   ✗ refused              ✓
           down = {node2}, pending = [1,4,7,10]

 round 2:  shards 1,4,7,10: owners are (node2, node3), node2 is down
           node3 ← [1,4,7,10]
                     ✓
           pending = [], done: 12 shards, each answered once
```

If a shard runs out of owners, the planner stops with an error instead of guessing.

Replace `Aggregate` in `cluster/coordinator.go`:

```go
// Aggregate is scatter-gather: give every shard to one live replica, ask
// each node for partial aggregates over its shards in parallel, merge.
// If a node fails, its shards are retried on their next replica.
func (c *Coordinator) Aggregate(ctx context.Context, f columndb.Filter, groupBy string) (map[string]columndb.Agg, error) {
	result := map[string]columndb.Agg{}
	pending := make([]int, c.Ring.Shards) // shards still unanswered
	for i := range pending {
		pending[i] = i
	}
	down := map[string]bool{} // nodes that failed during this query

	for len(pending) > 0 {
		// Plan: shard -> first owner not known to be down.
		plan := map[string][]int{}
		for _, s := range pending {
			placed := false
			for _, n := range c.Ring.Owners(s) {
				if !down[n] {
					plan[n] = append(plan[n], s)
					placed = true
					break
				}
			}
			if !placed {
				// Never return a silently partial answer.
				return nil, fmt.Errorf("shard %d: all replicas down", s)
			}
		}

		type answer struct {
			node   string
			shards []int
			groups map[string]columndb.Agg
			err    error
		}
		answers := make(chan answer, len(plan))
		for n, shards := range plan {
			go func() {
				var resp node.AggregateResponse
				err := c.post(ctx, n+"/aggregate",
					node.AggregateRequest{Shards: shards, Filter: f, GroupBy: groupBy}, &resp)
				answers <- answer{n, shards, resp.Groups, err}
			}()
		}

		pending = pending[:0]
		for range plan {
			a := <-answers
			if a.err != nil {
				down[a.node] = true
				pending = append(pending, a.shards...)
				continue
			}
			columndb.MergeResults(result, a.groups)
		}
	}
	return result, nil
}
```

Why the whole node's shards are retried, not only the ones that failed: a node answers for all its shards in one response, so a failed request tells us nothing about any of them. Partial aggregates from a failed request are never merged, which is what keeps rule 1 true.

The loop always ends. Every round either finishes all pending shards or adds at least one node to `down`, and there are only so many nodes. In the worst case, each shard is tried once per owner.

`pending = pending[:0]` reuses the slice's memory while we refill it. It's safe here because the plan was already built from the old contents before we start overwriting them.

## Try it

Start the cluster with the replicated coordinator from last chapter:

```bash
rm -rf data
go run ./cmd/node -addr :8081 -data data/node1 &
go run ./cmd/node -addr :8082 -data data/node2 &
go run ./cmd/node -addr :8083 -data data/node3 &
go run ./cmd/coord -replicas 2 -w 1 &

go run ./cmd/load -points 30000
curl -s 'localhost:8080/query?from=0&to=99999'
```

```text
sent 30000 points
{"*":{"count":30000,"avg":49.92,"min":0.0008,"max":99.99}}
```

30,000, not 60,000. Each shard was read from exactly one replica.

Now take nodes away and add them back, checking the count at each step:

| Step | Query result |
|---|---|
| all three nodes up | `count: 30000` |
| stop node 2 | `count: 30000`, node 3 answered for node 2's shards |
| send 3,000 more points, node 2 still down | `count: 33000`, writes succeed with W = 1 |
| also stop node 3 | `shard 1: all replicas down` |
| restart nodes 2 and 3, then stop node 1 | `count: 33000` |

Read the last two rows carefully.

With nodes 2 and 3 both down, shard 1 (owned by nodes 2 and 3) has no copy left. Node 1 could still answer for 8 of the 12 shards, and the query refuses anyway. That's rule 2. The client gets a clear, retryable error instead of a number that's two thirds of the truth.

The last row is the whole tutorial in one line. Node 2 missed 3,000 points' worth of writes while it was down. Hinted handoff replayed them when it came back. Then node 1 died, so the shards that node 1 and node 2 share could only be read from node 2, and the count is still exactly 33,000. A dead node, a stale replica that caught up, and a failover query, all invisible to the client.

## What a production planner adds

Our planner always prefers the primary, retries only on errors, and has no idea how busy each node is. Real ones go further:

- **Health checks.** Instead of learning that node 2 is down from a failed query (which costs one round trip on every query until it's back), the coordinator polls `/health` in the background and skips nodes it already knows are down.
- **Load-aware placement.** Spread shards over replicas so no node answers for more than its share, and prefer nodes in the same zone.
- **Hedged requests.** If a node hasn't answered within, say, the 95th-percentile latency, send the same shards to another replica and take whichever answers first. That cuts the tail latency that scatter-gather is so sensitive to.
- **Multi-level aggregation.** With thousands of nodes, one coordinator merging every answer becomes the bottleneck. Intermediate aggregators merge groups of nodes first, a tree instead of a star. NRDB's query tier and Google's Dremel both work this way.
- **Pushing down more.** We push down filters and partial aggregates. Real engines also push down `LIMIT`, top-N and pre-filtering on high-cardinality groups, so nodes send back even less.

We now have a distributed columnar database: sharded by series, replicated, with quorum writes, hinted handoff, and failover queries that never lie. The last chapter looks at how the real systems take each of these ideas further.
