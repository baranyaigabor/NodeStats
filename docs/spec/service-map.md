# Service map

This document specifies the assembled service map (section 2.5). The wire contract lives in `shared/src/monitor-service-map.ts`,
the backend in `backend/src/monitor/service-map/` and the tables are part of migration `0014_drift_audit_uptime_map`.

## Section

The agent reports the graph in the `serviceMap` section (`docs/spec/sections/workloads.md`, `shared/src/sections/workloads.ts` reuses
`ServiceMapSectionSchema`): `nodes[]`, `edges[]`, `engines[]` (`engine`, `cluster`, `status`), `complete` and, once a measured
source exists, a `trafficWindow`. The extras of the agent (`state`, `driver`, `subnets`, `relation`, `ready`, `trafficAccess`) are not
read. Nodes and edges are validated one by one. A section holds at most 1500 nodes and 4000 edges. A graph is partial when an
entry is invalid, an engine could not be read, the registry marks the section `partial` or the agent reports `complete: false`
(an engine that could not be read or a list that was cut).

- **Stable ids.** A node id is `engine/cluster/namespace/object`, never a container id. A restarted pod keeps its logical node
  and only its `instances` change.
- **Addresses belong to a network.** An address is `{ network, address }`, so the same address in two networks stays two
  separate addresses of two separate nodes.
- **Edges** are `configured` (from the topology) or `observed` (from measured traffic) with optional `protocol` and `port`.
  `requests`, `errors` and `bytes` exist only when the agent reported them. An empty traffic window shows no counts, never zero.

## Canonical graph

A delivery is turned into a canonical graph that does not depend on the order of the entries: nodes are sorted by id, instances
and addresses are unique and sorted, duplicate edges of one identity (`from`, `to`, `type`, `protocol`, `port`) merge into one
with the larger count. An entry that fails its schema, an edge that points at an unknown node and everything above the limits
is left out and marks the graph `partial`.

## Access state

- A delivery replaces the stored graph only when it is current, carries a node list and at least one engine is readable.
  A denied, stale, unknown or unsupported delivery, or one without nodes, only updates the access state and the engines. The last
  known graph stays, so a missing or denied engine is never stored or shown as an empty map. A current delivery with an explicit
  empty node list is an empty graph.
- The nodes of an engine that is listed in `engines` with a status other than `ok` are not taken from the delivery. The nodes
  and the edges between them that the previous graph knew of that engine are carried over.
- The state of the response is `ok`, `stale`, `unknown`, `denied`, `unsupported` or `none` (no delivery yet). A map older than
  one hour is reported as `stale`. The `graph` is the last known topology and is only current when the state is `ok`.

## Snapshots

The latest graph of a node is overwritten by every delivery that replaces it. An earlier topology is stored as a snapshot
only when the topology changes. The topology is the set of nodes with `kind`, `name`, `engine`, `cluster` and `namespace` and the
set of edges. Traffic counts, the traffic window, instances and addresses are not part of it, so busier traffic, a restarted
pod or a repeated delivery never add a snapshot. The first graph is the baseline. A snapshot carries no traffic counts.

At most 20 snapshots are kept per node for 30 days. The newest two snapshots are always kept, so the predecessor of the latest
topology survives a long quiet period.

## Comparison

`compare` lists the nodes added, removed and changed (`attributesChanged`, `instancesChanged`) and the edges added and removed
between an earlier snapshot and the latest map. A node, and every edge that touches it, is only compared when the access to its
engine was granted on both sides. The engines that were skipped are listed in `skippedEngines`. Traffic is not compared.

## API

All routes are bound to the signed-in account and answer `404` for a node of another account.

| Route                                              | Answer                                                                                           |
| -------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `GET /api/monitor/nodes/:id/service-map`           | `NodeServiceMap`: state, partial flag, freshness, engines, snapshot id and graph.                |
| `GET /api/monitor/nodes/:id/service-map/snapshots` | `ServiceMapSnapshotList`: the stored topologies, newest first.                                   |
| `GET /api/monitor/nodes/:id/service-map/compare`   | `ServiceMapComparison`. Query `base` is a snapshot id, default the newest one before the latest. |

## Tests

`backend/test/service-map.test.mjs` (canonical graph, hash, engine carry over, delivery planning, comparison),
`backend/test/integration/service-map.mjs` (Postgres: restarted pod, overlapping addresses, empty traffic, denied delivery,
snapshots and retention, comparison, isolation) and `backend/test/integration/events-http.mjs`.

The real agent payload `docs/spec/sections/examples/serviceMap.json` (serde output of the agent code on its Docker and
Kubernetes fixtures) is delivered whole by `backend/test/section-examples.test.mjs` and, through the registry into Postgres,
by `backend/test/integration/section-examples.mjs`.
