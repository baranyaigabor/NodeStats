# Drift log

This document specifies the configuration drift log (section 4.6). The wire contract lives in `shared/src/monitor-drift.ts`,
the backend in `backend/src/monitor/drift/` and the tables are part of migration `0014_drift_audit_uptime_map`. The host
timeline shows the log through the single adapter `frontend/src/components/monitor/drift-events.ts`.

## What is recorded

Two sample sections feed the log. Each has its own scope and its own baseline:

| Section             | Scope       | Facts                                                                                                         |
| ------------------- | ----------- | ------------------------------------------------------------------------------------------------------------- |
| `inventory`         | `host`      | Operating system and architecture, kernel, CPU, installed memory, disks (by hashed id) and container engines. |
| `workloadInventory` | `workloads` | Kubernetes deployment containers and local engine containers: image, tag and digest (by name, never id).      |

The `inventory` section follows the contract of the agent in `docs/spec/sections/network.md` (`os.kernel`, `memory.totalBytes`,
`disks[]` with a hashed `id`, `containerEngines[]`, `complete` and `uncollected`). The `workloadInventory` section follows the
contract of the agent in `docs/spec/sections/workloads.md` (`shared/src/sections/workloads.ts` reuses
`WorkloadInventorySectionSchema`): `deployments[]` and `containers[]` with `name`, `image`, `tag` and `digest`, `engines`,
`complete` and `unavailable`. A list is present exactly when its engine was read, so only a present list can remove facts, and
only a `complete` report without `unavailable` fields is a whole snapshot. Names are accepted up to the 253 characters of a
Kubernetes object name. Only the extractors in `drift-facts.ts` know the wire shapes. The diff, the baseline and the storage work
on canonical facts.

A disk is followed by its `id`, so a disk without one is skipped and the inventory is not whole. An engine is followed by its
name and its version is the value, `present` when the agent did not name a version. A disk or engine that does not fit its
schema is skipped instead of rejecting the section.

## Semantics

A snapshot is turned into a map of facts. The key is `category/subject/attribute` with every segment percent encoded, the value
is a string of at most 512 characters, and a scope keeps at most 1024 facts. The order of the arrays in the payload never
matters, because the facts are keyed and the values are canonical text.

- **First snapshot is the baseline.** Nothing is reported as a change. A baseline from an incomplete snapshot is stored as such,
  and additions are silent until a complete baseline exists.
- **Incomplete is never removal.** A snapshot that is not whole, has `status` other than `ok` or lacks a collection field
  merges the values it carries and removes nothing. A scalar fact (kernel, CPU model, memory size) is never removed by absence.
- **Whole means the collections were read whole.** An `inventory` is whole when the agent says `complete`, or when it names the
  `uncollected` fields and none of them is `disks`, `disks.*` or `containerEngines*`, and no disk lacks its identifier. A field
  such as `cpu.model` that the agent could not collect stays unknown and does not stop the removal of a disk. A `complete: false`
  without any `uncollected` field is unexplained and never whole. A workload inventory is whole when the agent says `complete`
  and lists nothing as `unavailable`.
- **Removal needs an authoritative collection.** Only items of a collection (disks, engines, deployment containers) can be
  removed, and only by a complete snapshot that carries the whole collection.
- **Idempotent.** The same snapshot again, a reordered one and a duplicate delivery change nothing and add no event.
- **Restart safe.** The baseline lives in `monitor_drift_state`, so a backend restart continues from it. Every snapshot is
  applied inside the locked ingest transaction of the node, so two deliveries never interleave.

An event stores `scope`, `category` (`os`, `kernel`, `cpu`, `memory`, `disk`, `engine`, `kubernetes`, `docker`), `subject`,
`attribute`, `change` (`changed`, `added`, `removed`), the old and the new value and the receive time of the delivery.

## Retention

Events are kept for 400 days and at most 5000 per node, checked after every insert. The baseline of a node is kept as long as
the node exists. Deleting a node or an account deletes the log.

## API

All routes are bound to the signed-in account and answer `404` for a node of another account. Responses are `no-store`.

| Route                              | Answer                                                                         |
| ---------------------------------- | ------------------------------------------------------------------------------ |
| `GET /api/monitor/nodes/:id/drift` | `NodeDrift`: window, baselines per scope, events newest first and `truncated`. |
| `GET /api/monitor/drift`           | `AccountDrift`: the events of all nodes of the account, with the node name.    |

Query: `from`, `to` (ISO-8601, at most 400 days apart, default the last 30 days), `limit` (1 to 500, default 200) and `scope`
(`host` or `workloads`).

## Host timeline

`drift-events.ts` maps every event to the existing `HostEvent` type without changing it. A workload change is a `workload`
event, every other change is an `operation` event. The ids are `drift:<event id>`, so reading the log again never duplicates an
event. The timeline shows them as "Configuration changed" with the source "Drift log". The Dashboard reads the log once per
opened node.

## Tests

`backend/test/drift.test.mjs` (pure diff and canonical facts), `backend/test/integration/drift.mjs` (Postgres: baseline,
reorder, duplicate, partial snapshot, removal, restart, isolation, retention) and `frontend/test/drift-events.test.mjs`.

The real agent payload `docs/spec/sections/examples/workloadInventory.json` (serde output of the agent code on its Docker and
Kubernetes fixtures) is read as a whole snapshot by `backend/test/section-examples.test.mjs` and, through the registry into
Postgres, by `backend/test/integration/section-examples.mjs`.
