# Service map

This document specifies the assembled service map (section 2.5). The wire contract lives in `shared/src/monitor-service-map.ts`,
the backend in `backend/src/monitor/service-map/` and the tables are part of migration `0014_drift_audit_uptime_map`.

## Section

The agent reports the graph in the `serviceMap` section (`docs/spec/sections/workloads.md`, `shared/src/sections/workloads.ts` reuses
`ServiceMapSectionSchema` unchanged): `nodes[]`, `edges[]`, `engines[]` (`engine`, `cluster`, `status`), `complete` and, with the
optional `trafficSummary` capability, `trafficAccess`, `trafficWindow` and `traffic`. The other extras of the agent (`state`,
`driver`, `subnets`, `ready`, `serviceType`, `unresolvedEndpoints`, the edge `id`) are not read. Nodes and edges are validated one by one. A section holds at most 1500 nodes and 4000 edges. A graph is partial when an
entry is invalid, an engine could not be read, the registry marks the section `partial` or the agent reports `complete: false`
(an engine that could not be read or a list that was cut).

- **Stable ids.** A node id is `engine/cluster/namespace/object`, never a container id. A restarted pod keeps its logical node
  and only its `instances` change.
- **Addresses belong to a network.** An address is `{ network, address }`, so the same address in two networks stays two
  separate addresses of two separate nodes.
- **Edges** are `configured` (from the topology, with a `relation` such as `member` or `serves`) or `observed` (from measured
  traffic, with `protocol` `tcp`, a `port` and the number of established `connections` they were seen with). `requests`,
  `errors` and `bytes` exist only when the agent reported them, and an observed edge never carries them. An empty traffic
  window shows no counts, never zero.

## Canonical graph

A delivery is turned into a canonical graph that does not depend on the order of the entries: nodes are sorted by id, instances
and addresses are unique and sorted, duplicate edges of one identity (`from`, `to`, `type`, `protocol`, `port`) merge into one
with the larger count (`connections`, `requests`, `errors`, `bytes`) and the smallest `relation`. An entry that fails its schema,
an edge that points at an unknown node and everything above the limits is left out and marks the graph `partial`.

## Observed edges and traffic

An `observed` edge is one sample of the established TCP connections of the node, not part of its topology: the flows come and go
with the traffic, so they are handled as measurements of the latest delivery.

- **Latest map.** The graph of the latest delivery keeps the observed edges (`type: observed`, `protocol`, `port`, `connections`),
  the `external` nodes they lead to (`kind: external`, id `external/_/_/endpoint/<public|private|linkLocal>`) and the traffic
  fields of that delivery: `graph.trafficAccess` (`available`, `unavailable`, `denied`, `unsupported`, `unknown`), `graph.trafficWindow`
  (`{ from, to }`) and `graph.traffic` (the summary: `method`, `attribution`, the connection counts and `truncated`). A field the
  agent did not send is `null`, and so is a graph that was stored before these fields existed. Only `trafficAccess: available`
  means that no observed edge was seen. `unsupported` is the answer while the capability is not granted, `denied` and `unknown`
  are not final, and none of them is an empty traffic window.
- **Bound.** At most 300 observed edges are kept, the ones with the most connections first. A cut marks the graph `partial`.
  Configured edges are never cut by this bound.
- **Not carried over.** The nodes and edges that are carried over for an engine that could not be read are the configured part
  only. A sample that is gone is never shown as if it were current, and an `external` node is never carried over.
- **Not part of the topology.** Observed edges and `external` nodes are not part of the hash, the snapshots or the comparison
  (see below). Another set of flows therefore replaces the latest map and adds no snapshot.
- **No delivery, no change.** A denied, stale or unreadable delivery keeps the stored graph together with its traffic fields,
  as it keeps its edges. The state and the freshness of the response tell that they are not current.

The capability itself is `trafficSummary` (`docs/spec/contracts.md`): it is off in the agent by default, read-only mode does not clear
it, and the server computes `effective.trafficSummary` and its reason from the reported policy like for the other read capabilities.

## Switching the traffic summary off

While a current capability report has `trafficSummary: false`, the server keeps no traffic: the report removes the observed
edges, the `external` nodes, `traffic` and `trafficWindow` from the latest map and sets `trafficAccess: unsupported`, and every
later delivery is stored without them, whatever it carries (also an agent `denied` access reads `unsupported`). The configured
nodes and edges, the earlier topologies and the topology hash are untouched, so this is no topology change and adds no snapshot.
A current delivery after the capability is on again stores the traffic as usual. See "Switching an opt-in capability off" in
`docs/spec/sections.md`.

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
only when the topology changes. The topology is the set of configured nodes with `kind`, `name`, `engine`, `cluster` and `namespace` and the
set of configured edges. Observed edges, `external` nodes, traffic counts, the traffic summary, the traffic window, instances and
addresses are not part of it, so busier traffic, other flows, a restarted pod or a repeated delivery never add a snapshot. The
first graph is the baseline. A snapshot carries the configured part only, and its node and edge counts cover that part.

At most 20 snapshots are kept per node for 30 days. The newest two snapshots are always kept, so the predecessor of the latest
topology survives a long quiet period.

## Comparison

`compare` lists the nodes added, removed and changed (`attributesChanged`, `instancesChanged`) and the edges added and removed
between an earlier snapshot and the latest map. A node, and every edge that touches it, is only compared when the access to its
engine was granted on both sides. The engines that were skipped are listed in `skippedEngines`. Only the topology is compared:
observed edges, the `external` nodes and the traffic fields are measurements of one sample, so they never appear as added or removed
and the counts of the current side are those of its configured part. The `type` of an edge reference stays, so a client can tell
the edge types apart if a later version lists more than the configured ones.

## API

All routes are bound to the signed-in account and answer `404` for a node of another account.

| Route                                              | Answer                                                                                           |
| -------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `GET /api/monitor/nodes/:id/service-map`           | `NodeServiceMap`: state, partial flag, freshness, engines, snapshot id and graph (with traffic). |
| `GET /api/monitor/nodes/:id/service-map/snapshots` | `ServiceMapSnapshotList`: the stored topologies, newest first.                                   |
| `GET /api/monitor/nodes/:id/service-map/compare`   | `ServiceMapComparison`. Query `base` is a snapshot id, default the newest one before the latest. |

## Tests

`backend/test/service-map.test.mjs` (canonical graph, hash, engine carry over, observed edges and their bound, delivery planning,
comparison), `backend/test/integration/service-map.mjs` (Postgres: restarted pod, overlapping addresses, empty traffic, observed
edges and withheld traffic, denied delivery, snapshots and retention, comparison, isolation) and
`backend/test/integration/events-http.mjs`.

The real agent payload `docs/spec/sections/examples/serviceMap.json` (serde output of the agent code on its Docker and
Kubernetes fixtures) is delivered whole by `backend/test/section-examples.test.mjs` and, through the registry into Postgres,
by `backend/test/integration/section-examples.mjs`.

The observed edge payloads `serviceMapTraffic.json` (Docker, the golden file of the agent tests), `serviceMapTrafficKube.json`
(Kubernetes pods and services with a `private` external node), `serviceMapTrafficUnattributed.json` (macOS style: the connections of the
machine are counted, no workload is named) and `serviceMapTrafficDenied.json` (the connections could not be read) are serde output of
`client/src/service_map` as well. They are delivered whole by the same tests, and a test proves that the observed edges never change
the topology hash of the same configured map.
