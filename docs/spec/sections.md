# Sections: generic store and read API

Owned by the backend sections work package. The agent side of a section is described in `client/README.md` ("Adding a section provider"), the ingest rules and the sink API in `docs/spec/contracts.md` ("Adding a sample section"). This document specifies what the server stores, what the read API returns and which limits protect the database.

## Model

A section is a named, flat JSON object of a sample. The server keeps **one latest row per node and section name** in `monitor_node_section`. Nothing is a history: a newer value replaces the older one, and the time series tiers keep their own data.

| Column                                                     | Meaning                                                                                                                                               |
| ---------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `node_id`, `name`                                          | Primary key. The row is deleted with its node.                                                                                                        |
| `user_id`                                                  | The account that owned the node when the row was written. Every read joins it with the current owner, so rows of a previous owner are never returned. |
| `payload`                                                  | The payload fields without the metadata fields, as `jsonb`. `null` while the agent only reported a status.                                            |
| `payload_kind`                                             | `typed` when a sink or a schema of `SAMPLE_SECTION_SCHEMAS` validated the payload, otherwise `unvalidated`.                                           |
| `size_bytes`                                               | Serialized size of the payload, counted against the node budget.                                                                                      |
| `status`, `tier`, `collected_at`, `interval_ms`, `partial` | The metadata the agent reported.                                                                                                                      |
| `received_at`                                              | Server clock when the row was written. Retention uses it.                                                                                             |
| `section_version`                                          | The `version` field of the payload when it is an integer from 1 to 1000, otherwise 1.                                                                 |

### Write rules

- **Absent means no change.** A sample without the section never touches the row. Nothing ever deletes a row but the retention below.
- **Only a current value replaces the payload.** A section whose `status` is `ok` (or missing, an old agent) replaces the payload. Any other status only updates `status`, `tier` and `interval_ms`, and keeps the payload, `collected_at` and `partial` of the last current value.
- **`collected_at` never moves backward.** A write whose `collectedAt` is older than the stored one is ignored. A write without `collectedAt` is accepted and keeps the stored value.
- **Typed or unvalidated.** A name with a validator is checked against it. A section that does not match is dropped when its status is current, and records its status only otherwise. A name without a validator is stored `unvalidated` when it is a JSON object, follows the section rules (name pattern, `SECTION_MAX_BYTES`) and has a `status`. Everything else is dropped.
- **Moved nodes.** A write for a node whose row belongs to a previous owner replaces the row wholesale. The retention deletes leftover rows of a previous owner.
- **Isolated per section.** Each section is written inside its own savepoint, so a failing section never loses the metrics or the other sections.

Every dropped section is counted in memory per `section:reason` (`name`, `size`, `invalid`, `status`, `budget`, `failed`, at most 128 distinct counters) and logged at most once per minute per problem, without payload data.

## Read API

Both endpoints need a session and return only sections of nodes of the signed in account. A node of another account is a `404`, exactly like a node that does not exist.

| Endpoint                                      | Result                                                                                                                                                                                     |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `GET /api/monitor/nodes/{id}/sections`        | `{ "sections": NodeSection[] }`, ordered by name. Empty while the node reported none.                                                                                                      |
| `GET /api/monitor/nodes/{id}/sections/{name}` | One `NodeSection`. A section the node never reported is a `200` with `state: "unknown"`, no payload and `validation` telling whether the name has a validator. An invalid name is a `400`. |

```json
{
    "name": "processSample",
    "state": "current",
    "reportedStatus": "ok",
    "validation": "typed",
    "payload": { "limit": 25, "processes": [] },
    "tier": "medium",
    "collectedAt": "2026-01-01T00:00:00.000Z",
    "intervalMs": 10000,
    "partial": true,
    "receivedAt": "2026-01-01T00:00:01.000Z",
    "sectionVersion": 1
}
```

`NodeSectionSchema` and `NodeSectionsSchema` live in `shared/src/monitor-sections.ts` and are generated into `openapi.json` and the orval client. Every field but `name`, `state`, `reportedStatus`, `validation`, `partial` and `sectionVersion` is optional.

### States

The state is computed on every read, never stored.

| `state`       | Meaning                                                                                                                                  |
| ------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `current`     | Reported `ok` and not older than three cadences.                                                                                         |
| `stale`       | Reported `stale`, or reported `ok` but `collectedAt` is more than three cadences old. The last value is still returned and is not fresh. |
| `unknown`     | Never reported, reported `unknown`, or reported `ok` without any `collectedAt`. No payload.                                              |
| `denied`      | The agent has no permission to read the source. No payload. A permission problem is never shown as a zero.                               |
| `unsupported` | The machine does not have the source. No payload.                                                                                        |

A section that an opt-in capability gates (see below) and that the policy switched off is `denied` with `reason: capabilityMissing` and the gating `capability` set, whatever the last delivery said. The `reason` and `capability` fields are set only then, so an agent that was refused by its host operating system still reads as plain `denied`.

The cadence is `intervalMs`, the longest time between two deliveries of the section that the agent promises (see "Sample tier metadata" in `contracts.md`: a section delivered on change advertises its refresh period, not the sampling interval of its tier), or the default of the tier (`fast` 2 s, `medium` 10 s, `slow` 300 s) when only a tier is known. A value without any cadence information is not called stale by age, because it cannot be judged. `payload` is only returned for `current` and `stale`. A missing section is never turned into a zero or an empty list.

## Switching an opt-in capability off

An opt-in section is stale-proof: when the policy of the node switches the capability that governs it off, the server must not keep serving the last value as current, and nothing derived from it may keep evaluating. The capability view of the node (the stored `capabilities` report and its freshness) decides, and only an explicit switch-off counts: a `false` flag in a report that is `current`. An absent flag (an older agent, `notSupported`), a stale report and a node that never reported revoke nothing. The mapping lives in `SECTION_CAPABILITY_SECTIONS` in `shared/src/monitor-capabilities.ts`:

| Section        | Capability         | Withheld                                                                                          |
| -------------- | ------------------ | ------------------------------------------------------------------------------------------------- |
| `listeners`    | `networkInventory` | The whole section.                                                                                |
| `meshVpn`      | `vpnInventory`     | The whole section.                                                                                |
| `authEvents`   | `auditEvents`      | The whole section, with its counters and state.                                                   |
| `startupItems` | `startupInventory` | The whole section.                                                                                |
| `serviceMap`   | `trafficSummary`   | Only the observed edges, the `external` nodes, `traffic` and `trafficWindow`. The topology stays. |

- **Read.** The section reader replaces such a section with `state: denied`, `reportedStatus: denied`, `reason: capabilityMissing`, `capability` and no payload, from the first read after the report, also for data stored before this rule existed. The agent's own `denied` delivery is stored and read as it was.
- **Switch.** The `capabilities` section is handled first in every sample. When it stores a report that switches a capability off, the registry withdraws the section in the same transaction: the generic row keeps no payload (`payload NULL`, `size_bytes 0`, `status denied`) and the sink of the section clears what it derived (`SectionSink.withdraw`, idempotent, in its own savepoint). `authEvents` deletes its counters and its state, so the rule worker finds no source and resolves open incidents with the no-data reason. `serviceMap` removes the traffic from the latest map and sets `trafficAccess: unsupported`.
- **Delivery.** A current delivery of a withheld section is stored without payload, as `denied`, and its sink is skipped. The sink of `serviceMap` still runs with the revoked capabilities, stores the configured topology and strips the traffic. Switching the capability on again lets the next delivery store as usual.
- **Not covered.** A capability that is not in the table (for example `uptimeChecks`, `processSample`, and `watchedProcesses`) is not withdrawn this way. The agent itself withholds `watchedProcesses` (emitting `denied` with `reason: policy` once if previously delivered) when `allow_task_management` is revoked.

## Limits and retention

The defaults hold on a small server. Every knob is an environment variable that is validated at startup, and a bad value fails the start.

| Variable                                | Default              | Meaning                                                                                                                                                                                           |
| --------------------------------------- | -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `NODESTATS_SECTION_RETENTION_HOURS`     | `168`                | Hours a section is kept after it was last received. Up to 8760.                                                                                                                                   |
| `NODESTATS_SECTION_RETENTION_OVERRIDES` | `processSample=0.25` | `name=hours` pairs, comma separated, that replace the default for a name. The process list ages out after 15 minutes because a revoked task sharing only shows as the section no longer arriving. |
| `NODESTATS_SECTION_NODE_BUDGET_BYTES`   | `2097152`            | Most payload bytes one node may hold. From 262144 to 33554432.                                                                                                                                    |
| `NODESTATS_SECTION_MAX_PER_NODE`        | `64`                 | Most sections one node may hold. Up to 256.                                                                                                                                                       |

- A write that would exceed the byte budget or the section count is refused and counted as `budget`. The stored value stays, and the sample, its metrics and the other sections are not affected. Replacing a section counts its new size against the budget without its old size.
- The retention worker runs every five minutes, deletes in batches of 500 rows and works off at most 20 batches per pass.

## Adding a typed section

1. Add the payload schema to `SAMPLE_SECTION_SCHEMAS` in `shared/src/sample-sections.ts` (the registry lives there and not in `monitor-sections.ts`, because section modules such as `shared/src/sections/host.ts` import the metadata fields from `monitor-sections.ts` and would form an import cycle). A module whose schema already contains the metadata fields, like the host sections, is listed as it is:

```ts
export const SAMPLE_SECTION_SCHEMAS = {
    capabilities: withSectionMeta(AgentCapabilitiesSchema),
    processSample: withSectionMeta(ProcessSampleSchema),
    cpuTopology: CpuTopologySectionSchema,
} as const
```

2. That is all for storage and reading: the section is validated, stored `typed` and served by the read API.
3. Optional behavior goes into a sink (`@Injectable() @SectionSink()`, listed in `SectionsModule` or any module imported by `MonitorModule`, such as `DriftModule` or `ProcessesModule`): `ingest` to derive something from a current value (alerts, rollups) and `stateChanged` to react when the status changes, for example from `ok` to `denied`. A sink that keeps the section in its own table sets `persist = false`.

A section a package does not need to validate needs nothing at all: it is stored `unvalidated` as long as it follows the rules.
