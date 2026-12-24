# Cross-component contracts

This document fixes the interfaces that more than one component implements at the same time.
Every addition is optional on the wire so an old agent, an old sample and an old backend keep working.

## Conventions

- Wire casing is `camelCase` for JSON payloads and `snake_case` for the agent `config.toml`.
- A section that is collected on a slower tier carries `collectedAt` (ISO-8601 with offset) and `status`.
- `status` is one of `ok`, `stale`, `unknown`, `denied`, `unsupported`. A real zero is a number, never one of these.
- A consumer must never infer "gone" from a partial section. Partial sections set `partial: true`.
- Account isolation is mandatory: every record is bound to the authenticated account and node credential.

## Agent capabilities

Reported by the agent in `MonitorSample.capabilities` on startup, on every policy change and at least once per hour.

```json
{
    "version": 1,
    "agentVersion": "0.3.0",
    "policyRevision": "sha256 hex of the canonical policy",
    "readOnly": false,
    "policy": {
        "taskManagement": false,
        "workloadManagement": false,
        "dockerControl": false,
        "kubernetesControl": false,
        "processRead": false,
        "processKill": false,
        "logRead": false,
        "benchmark": false,
        "stress": false,
        "updater": false,
        "cleanup": false,
        "remoteExec": false
    },
    "engines": {
        "docker": "available",
        "kubernetes": "unavailable",
        "processes": "available"
    },
    "effective": {
        "processRead": false,
        "processKill": false,
        "dockerControl": false,
        "kubernetesControl": false,
        "logRead": false,
        "benchmark": false,
        "stress": false,
        "updater": false,
        "cleanup": false
    },
    "reportedAt": "2026-01-01T00:00:00+00:00"
}
```

- `policy` is what the local policy allows. `engines` is what the host can actually reach: `available`, `unavailable`, `denied` or `unknown`.
- `effective` is the intersection of `policy`, `engines` and `readOnly`. The UI enables a control only from `effective`.
- `readOnly: true` forces every write capability (`processKill`, `dockerControl`, `kubernetesControl`, `benchmark`, `stress`, `updater`, `cleanup`, `remoteExec`) to `false` in `effective`. `processRead` and `logRead` stay allowed because they are read only.
- `remoteExec` is reserved and must stay `false`; this specification adds no general remote shell.
- `networkInventory`, `vpnInventory`, `auditEvents` and `startupInventory` are optional read capabilities of `policy` that switch the `listeners`, `meshVpn`, `authEvents` and `startupItems` sections on (`docs/spec/sections/network.md`, `docs/spec/task-manager.md`), and `trafficSummary` is the one that lets the `serviceMap` section carry observed edges, `trafficAccess`, `trafficWindow` and `traffic` (`docs/spec/sections/workloads.md`, `docs/spec/service-map.md`). `startupInventory` is off by default on remote host agents and enabled locally on the desktop collector; the others are off by default in the agent. They are not command kinds (`CONTROL_CAPABILITIES` is unchanged, `SECTION_CAPABILITIES` and `GATED_CAPABILITIES` are the new lists), read-only mode never clears them, and an absent key (an older agent) is `notSupported`, a `false` key is `capabilityMissing`. The server recomputes them into `effective` and `reasons` like the others, the agent's own `effective` only counts when it names them, and `capabilityGate()` accepts them. When a current report switches one of them off, the server withholds the section and deletes what it stored (`docs/spec/sections.md`, "Switching an opt-in capability off").

### Policy sources and legacy mapping

Resolution order, highest priority first: global read-only, CLI flags, environment, `config.toml` in the agent state directory, defaults.
New capabilities default to `false`.

| Legacy flag                   | Maps to                                                               |
| ----------------------------- | --------------------------------------------------------------------- |
| `--allow-task-management`     | `taskManagement`, `processRead`, `processKill`                        |
| `--allow-workload-management` | `workloadManagement`, `dockerControl`, `kubernetesControl`, `logRead` |

`config.toml` keys: `read_only`, `allow_task_management`, `allow_workload_management`, `allow_docker_control`, `allow_k8s_control`, `allow_process_kill`, `allow_log_read`, `allow_benchmark`, `allow_stress`, `allow_updater`, `allow_cleanup`, `allow_startup_inventory`.
Environment variables use the `NODESTATS_` prefix and upper-case key names.

### Server exposure

The backend validates the optional `capabilities` section of a sample (through its section sink, see "Adding a sample section") and the `capabilities` object of the control channel `hello` and `capabilities` messages, stores the latest report per node (an older `reportedAt` never replaces a newer one), and recomputes `effective` from `policy`, `engines` and `readOnly` instead of trusting the reported flags alone.

- The node tree, `GET /nodes/:id/tasks`, `GET /nodes/:id/workload-actions` and `GET /nodes/:id/control` return an optional `capabilities` view: `state` (`current`, `stale`, `legacy`, `unknown`), `connected`, `readOnly`, `agentVersion`, `reportedAt`, `effective` and a `reasons` entry for every capability that is not effective.
- `state: "stale"` means the last evidence is older than 3 × the hourly report interval (3 hours). `legacy` is an agent that never reported but still has a fresh Task Manager or workload snapshot; it keeps the behavior of the original endpoints. `unknown` is a node without any evidence.
- `reasons` values: `unknown`, `stale`, `readOnly`, `capabilityMissing`, `engineUnavailable`, `engineDenied`, `engineUnknown`, `notSupported`. Refused commands carry the matching stable error `code` (for example `CAPABILITY_READ_ONLY`), see `docs/spec/control-protocol.md`.
- A command is refused when its capability is not effective or the report is stale. A queued command is cancelled when a current report no longer allows it. `logRead` is not a write capability and stays available in read-only mode.

The agent re-checks the policy, the target and the freshness again before executing.

## Sample tier metadata and process sample

Optional top-level sample fields written by the agent scheduler (WP1):

```json
{
    "sections": {
        "workloads": {
            "tier": "medium",
            "status": "ok",
            "collectedAt": "2026-01-01T00:00:00+00:00",
            "intervalMs": 10000
        },
        "smart": { "tier": "slow", "status": "stale", "collectedAt": "2026-01-01T00:00:00+00:00", "intervalMs": 300000 }
    },
    "processSample": {
        "tier": "medium",
        "status": "ok",
        "collectedAt": "2026-01-01T00:00:00+00:00",
        "partial": true,
        "intervalMs": 10000,
        "limit": 25,
        "processes": []
    }
}
```

- `sections.<name>` carries `tier` (`fast`, `medium`, `slow`), `status`, `collectedAt` (absent when `unknown`), `partial` (only when `true`) and `intervalMs`. A stale value keeps its original `collectedAt`.
- `intervalMs` is a statement of cadence: the longest time, in milliseconds, that a healthy agent lets pass between two deliveries of the section. The server calls a section stale when `collectedAt` is more than three times `intervalMs` old (`docs/spec/sections.md`), so the value must never be shorter than the real delivery cadence. It is not the sampling interval of the tier.
    - A section that is delivered with every collection (`PerCollection`, `Always`) advertises the sampling interval of its tier: 2 s, 10 s and 300 s by default, and whatever `medium_interval_secs` (2 to 120 s) and `slow_interval_secs` (60 to 3600 s) set.
    - A section that is delivered on change (`OnChange`) is only sent again after its refresh period when nothing changed, so it advertises the larger of the tier interval and the refresh period. An hourly refresh means `3600000`.
    - The registry stamps the value for every provider. A provider cannot set it and does not have to.
    - A section the agent cannot refresh reports `status: stale` itself. It does not wait for the server to notice the age.

| Section                                                                                                       | Delivery                                | `intervalMs` with the default sampling |
| ------------------------------------------------------------------------------------------------------------- | --------------------------------------- | -------------------------------------- |
| `processSample`, `watchedProcesses`, `memoryBreakdown`, `powerSources`, `gpuDetails`, `power`                 | every medium collection                 | `10000`                                |
| `appleSilicon`                                                                                                | every fast collection                   | `1000`                                 |
| `osLimits`                                                                                                    | every slow collection                   | `300000`                               |
| `uptimeChecks`                                                                                                | on change, refreshed every minute       | `60000`                                |
| `meshVpn`, `authEvents`, `workloadDeep`                                                                       | on change, refreshed every five minutes | `300000`                               |
| `serviceMap`, `workloadInventory`, `cleanupInventory`                                                         | on change, refreshed every 15 minutes   | `900000`                               |
| `capabilities`, `listeners`, `inventory`, `cpuTopology`, `failedServices`, `imageFreshness`, `hardwareHealth` | on change, refreshed every hour         | `3600000`                              |
| `benchmark`                                                                                                   | on change, refreshed every six hours    | `21600000`                             |

A longer sampling interval only raises the value of an `OnChange` section when it exceeds the refresh period. At the longest medium interval (120 s) `uptimeChecks` advertises `120000` while `meshVpn` stays at `300000`.

- `processSample` is a partial snapshot (top N by CPU), never a diff. The server must never infer that a process exited from its absence. The full on-demand Task Manager list stays a separate path.
- `watchedProcesses` is a non-partial medium-tier section gated by `allow_task_management`. Live `POST /api/monitor/samples` responses include an optional `processWatches: string[]` field (max 20 deduplicated names, up to 120 characters each, omitted when empty) gathered from `monitor_anomaly_watch` and extensible providers (`MonitorService.registerProcessWatchProvider`). Older agents ignore `processWatches`. While no watches are active the agent skips collection and omits the section; when watches are cleared after having been reported, the agent emits one `{ complete: true, processes: [] }`. For each active watch name the agent scans every process returned by `Tasks::snapshot()`, matching exact `name` or `appName` (case-insensitive on macOS and Windows, case-sensitive on Linux; no globs, regex, or command line matching), and reports `{ name, instances, cpu, memory, oldestStarted?, newestStarted?, starts }` with `complete: !snapshot.truncated`. `cpu` is summed `%` (100 = 1 core), `memory` is summed bytes, `oldestStarted`/`newestStarted` are numeric min/max kernel start identities, and `starts` counts newly seen `(pid, started)` identities since the previous collection without double-counting already-seen pairs.
- Packages that add telemetry add a named section through the agent section provider API and the backend section sink (see "Adding a sample section").

## Adding a sample section

A section is a named, optional, top-level JSON object of a sample. Payload fields and the metadata fields (`tier`, `status`, `collectedAt`, `partial`, `intervalMs`) sit side by side in the same flat object. `capabilities` and `processSample` are the first two sections. The agent side is described in `client/README.md` ("Adding a section provider"); this section is the server side. The generic section store, its read API and its limits are specified in `docs/spec/sections.md`.

### Rules every section follows

- The name is a camelCase ASCII identifier that matches `^[a-z][A-Za-z0-9]{0,31}$`, is unique and is not one of `at`, `metrics`, `sections`, `tasks`, `taskList`, `workloadControl`, `sample`, `metalFps`.
- The section is a JSON object of at most 262 144 bytes serialized (`SECTION_MAX_BYTES`).
- `status` is one of `ok`, `stale`, `unknown`, `denied`, `unsupported`. An unknown value reads as `unknown`. A section without `status` comes from an old agent and counts as `ok`.
- **Absent means no change, never a deletion.** A sample without the section, an old agent that never sends it and a section whose `status` is not `ok` all leave the stored state exactly as it is. Stored state is only ever replaced by a fresh value (`status` `ok` or missing), see `sectionIsCurrent`. Removal needs an explicit payload, never an absence.
- An agent reports a source it may not read as `denied` and a source the machine does not have as `unsupported`. Such a section goes out once with only its metadata, so its payload fields are missing. The sample schema accepts a typed section without payload fields when its status is not `ok`, and the generic store records the status without touching the stored value.
- A bounded section sets `partial: true`. The server never infers that something is gone because it is missing from a partial section.
- Stored values are stamped with the server receive time next to the agent's `collectedAt`. Retention uses the receive time and the read API computes freshness from `collectedAt` and the cadence, so a value that stops arriving turns stale and is later deleted instead of staying current for ever.

### Tolerant ingest

The ingest schema is not strict, because an HTTP 400 would stop the agent and its metrics. Unknown top-level fields, unknown fields inside a section and unknown sections are accepted and ignored. A typed section that does not match its schema counts as absent. A section that is malformed, larger than `SECTION_MAX_BYTES`, refused by a node limit or rejected by its sink is skipped for that sample and never rejects the sample. A sink that throws is rolled back to its own savepoint, so the metrics and the other sections of the sample still commit. Each problem is logged at most once per minute per section and never contains payload data.

### Server extension API

Every section that follows the rules is stored by the registry in the generic section store (`monitor_node_section`, one latest row per node and name) and served by the read API, with or without a sink. A name with a validator is stored `typed`, any other name that has a `status` is stored `unvalidated`. A sink or a typed schema only adds validation and behavior on top of that.

1. **Typed schema (optional).** Add the payload schema to `SAMPLE_SECTION_SCHEMAS` in `shared/src/sample-sections.ts` with `withSectionMeta(payloadSchema)`, or list a schema that already contains the metadata fields as it is. The five host sections (`cpuTopology`, `osLimits`, `failedServices`, `memoryBreakdown`, `powerSources`, schemas with the metadata fields included) and the three hardware sections (`appleSilicon`, `gpuDetails`, `power`, payload schemas wrapped with `withSectionMeta`) are registered this way. All five network sections (`listeners`, `meshVpn`, `authEvents`, `uptimeChecks`, `inventory`) are registered with the schemas of `sections/network.ts`. Of the workload sections, `workloadDeep`, `cleanupInventory`, `imageFreshness` and `benchmark` are registered with the schemas of `sections/workloads.ts` (`WORKLOAD_SECTION_SCHEMAS`). `serviceMap` and `workloadInventory` are not: their sinks validate them with the schemas the agent payload follows (`monitor-service-map.ts`, `monitor-drift.ts`), so they pass through the sample untouched. For `authEvents`, `uptimeChecks` and `inventory` the sink then validates again with its own, lenient schema, which only has to accept what the sink reads. `backend/test/section-examples.test.mjs` and `backend/test/integration/section-examples.mjs` prove the path with the real payloads of `docs/spec/sections/examples/`: the sample parse keeps every section and the sink sees the same data as from the raw payload. `MonitorSampleSchema` composes every entry as a tolerant optional field, so the section is typed in `MonitorSample`. A section the backend handles alone needs no entry and passes through the sample untouched.
2. **Sink (optional).** Implement `SampleSectionSink` from `backend/src/monitor/sections/section-sink.ts`. Both hooks are optional: `ingest` runs for every valid delivery after the store accepted it, whatever its status, so a sink checks `sectionIsCurrent(meta)` before it replaces state and may still record the reported status, `stateChanged` runs when the reported status differs from the stored one.

```ts
@Injectable()
@SectionSink()
export class UptimeSink implements SampleSectionSink<Uptime> {
    readonly section = 'uptime'
    readonly schema = UptimeSchema

    constructor(private readonly store: UptimeStore) {}

    async ingest({ client, node, receivedAt, payload, meta }: SampleSectionContext<Uptime>): Promise<void> {
        if (!sectionIsCurrent(meta)) return
        await this.store.record(client, node.id, payload, receivedAt)
    }
}
```

3. **Register.** Add the sink to the `providers` of `SectionsModule`. `@SectionSink()` marks it, and `SampleSectionDiscovery` registers every marked provider of the application in the `SampleSectionRegistry` at startup. Neither `monitor.service.ts` nor the ingest changes. A duplicate, reserved or invalid name fails the startup.

The API in detail:

| Item                            | Meaning                                                                                                                                                                                                                                                                                                       |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SampleSectionSink<Payload>`    | `section` (name), `schema` (zod validator of the payload fields), `persist` (`false` when the sink keeps the section elsewhere), `ingest(context)`, `stateChanged(change)` and the optional `withdraw(withdrawal)`.                                                                                           |
| `SampleSectionContext<Payload>` | `client` (the locked ingest transaction), `node` (the `SampleNode` row slice, including `user_id`), `sample` (the whole parsed sample), `receivedAt`, `payload` (validated, without metadata), `meta` (`SectionMeta`), `previousStatus` and `revoked` (the capabilities the policy of the node switched off). |
| `SectionWithdrawal`             | `client`, `nodeId`, `userId`, `capability` and `receivedAt`: a capability of the section was switched off, so the sink clears what it derived. It must be idempotent.                                                                                                                                         |
| `SectionStateChange`            | `client`, `nodeId`, `userId`, `section`, `from` (absent on the first report), `to` and `receivedAt`.                                                                                                                                                                                                          |
| `@SectionSink()`                | Class decorator that marks a provider for the discovery.                                                                                                                                                                                                                                                      |
| `SampleSectionRegistry`         | `new SampleSectionRegistry(store, drops, gate?)`, `register(sink)`, `sections()`, `validation(name)`, `ingest(input)` and `withdraw(input)`. Tests that build services by hand call `register` themselves.                                                                                                    |
| `sectionIsCurrent(meta)`        | `true` for a missing or `ok` status. Replace stored state only then. It is a type guard: on a typed section of a sample (`MonitorSample['processSample']`, a full value or only metadata) it narrows to the variant that carries the payload.                                                                 |

The hooks run once per accepted sample inside the transaction that holds the node row lock, after the metrics were stored, and only when the section is present, valid, within the size limit and accepted by the store. Sinks run in an undefined order and must not depend on each other. A sink uses `client` for every query, bounds what it stores, scopes it by `node.id` and never logs payload data.

### Built-in sections

| Section            | Sink                                                           | Stored in                                                                                                                                                                                                                                   |
| ------------------ | -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `capabilities`     | `CapabilitiesSink`                                             | `monitor_node.capabilities` (without metadata). An older `reportedAt` never replaces a newer one.                                                                                                                                           |
| `processSample`    | `ProcessSampleSink`                                            | The generic section store (15-minute override for live snapshot reads) and `monitor_process_minute` (UTC minute aggregates, up to 40 entries/min, no command lines/paths/users, retained `NODESTATS_PROCESS_HISTORY_DAYS`, default 7 days). |
| `watchedProcesses` | none, the shared schema only (`WatchedProcessesSectionSchema`) | The generic section store. Also read by `MemoryHistory` so watched quiet processes outside `processSample` keep recording memory bytes.                                                                                                     |

## Status cache location

`nodestats status --json` reads the cache the running agent writes. A system service writes it to a world-readable location so any user can query it: `/run/nodestats/status.json` (Linux), `/var/run/nodestats/status.json` (macOS), `%ProgramData%\NodeStats\status\status.json` (Windows). The file never contains secrets and is replaced atomically. A user-level agent keeps writing to its state directory. The command checks the state directory first and then the system location.

## Control channel

Owned by the backend control-plane work package. The server side (agent initiated WebSocket at `/api/monitor/control`, persistent command queue, deduplication, expiry and limits) is implemented. The versioned wire protocol, close codes, backoff and agent obligations are documented in `docs/spec/control-protocol.md`, which that package keeps current. The agent keeps the existing HTTP ingest-response command path as a fallback.

Log streams (spec 4.3) use the same channel as an optional extension. An agent lists `logStream.v1` in `hello.features`, the server then sends `logSubscribe` and the agent answers with `logChunk` and `logEnd`; the browser follows a read-only stream of one workload over server-sent events (`GET /api/monitor/nodes/:id/logs/stream`). The permission is the existing `logRead` capability, every stream is bounded by window, rate, bytes, subscribers and open streams per account, a flood becomes a `dropped` marker the client sees, and revoked permission, a closed window or an offline node end the stream. The schemas are in `shared/src/monitor-log-stream.ts`, the details in the "Log streams" section of `docs/spec/control-protocol.md`.

Extended process actions (TM5) use the same channel feature mechanism: agents advertise `processAction.v1` in `hello.features`, gated by the existing `processKill` capability in family `process`. The server submits `processAction` via `POST /api/monitor/nodes/:id/tasks/action` (or the generic `POST /api/monitor/nodes/:id/commands`), exposes `processActionSupported` on `GET /api/monitor/nodes/:id/tasks`, and projects typed `output.processAction` results (`{ status, counts?, reason? }`) onto `job`. Older agents lacking `processAction.v1` keep working through `processForceQuit`. On-demand process details (TM7) advertise `processDetails.v1`, are gated by read-only `processRead` (mapped to `allow_task_management`, allowed in read-only mode) in their own `processRead` family so they never block kills, never send open file paths remotely, and gate remote ports on `networkInventory`. See `docs/spec/task-manager.md` and `docs/spec/control-protocol.md`.

Startup item and service controls (TM9) use the write capability `serviceControl` (`allow_service_control`, default `false`, blocked by `read_only = true`) and command kind `startupItemAction` (`{ id, action: "enable" | "disable" | "start" | "stop" | "restart" }`) in family `startup`. Agents advertise `startupItemAction.v1` in `hello.features` and return typed `output.startupItemAction` results containing the post-action re-read `observed: { enabled, running, pid }` state. See `docs/spec/task-manager.md` and `docs/spec/control-protocol.md`.

## Time series tiers

Owned by the time series work package. Tier metadata is added to history responses as optional fields.

Storage: hot `monitor_sample` (raw, 15 to 60 minutes, default 60), warm `monitor_rollup_minute` (1 minute, 1 to 30 days, default 7), cold `monitor_rollup_hour` (1 hour, 90 to 730 days, default 90). Settings are `NODESTATS_RETENTION_RAW_MINUTES`, `NODESTATS_RETENTION_MINUTE_DAYS` and `NODESTATS_RETENTION_HOUR_DAYS`. Details are in `docs/DATABASE.md`.

### Sample backfill

`POST /api/monitor/samples/backfill` accepts buffered outage samples authenticated with the node credential (`Authorization: Bearer <node token>`). It uses its own per-node rate limit bucket (`node-backfill-<nodeId>`) separate from `POST /api/monitor/samples` and shares the 2 MB JSON body limit.

- Request (`MonitorBackfillRequestSchema`): `{ segmentId, samples }` where `segmentId` matches `^[a-zA-Z0-9_-]{1,128}$` and `samples` contains 1 to 60 strict entries `{ at, metrics }` (no `tasks`, `workloadControl`, `desktopApp`, or sections).
- Response (`MonitorBackfillResultSchema`, `201`): `{ status: "accepted" | "duplicate", stored, duplicate, rejected }`.
- Idempotency: a single transaction inserts `(node_id, segment_id, received_at)` into `monitor_backfill_receipt` with `ON CONFLICT DO NOTHING`. Replaying a known segment returns `{ status: "duplicate", stored: 0, duplicate: samples.length, rejected: 0 }` and writes nothing, even after raw `monitor_sample` rows have been rolled up. Receipts are pruned after 48 hours.
- Per-sample window: each sample older than 24 hours or more than 60 seconds in the future increments `rejected` without failing valid siblings. Valid samples are filtered through the same `filterSampleReadings` helper as live `ingest` (gating workload metrics to one sample per 10-second bucket) and inserted with `ON CONFLICT DO NOTHING` (conflicts increment `duplicate`).
- Zero side effects: backfill never updates `monitor_node` (`last_seen`, `sample_at`, `metrics`, `task_state`), `lastHistoryWrite`, `memoryHistory`, sections, alerts, or commands.
- Energy reporting: the energy worker cursor does not rewind for late/backfilled readings; energy periods covering an outage keep reporting reduced `coverage` and `partial: true`.
- Compatibility: older servers return `404` for the endpoint; older agents keep calling only `POST /api/monitor/samples`.
- Live backlog status: while buffered segments remain, agents may attach an optional `backlog` object (`MonitorBacklogStatusSchema`) to live samples: `{ pendingSegments, pendingSamples, oldestAt?, uploading? }`. It is omitted when the backlog is empty and ignored by older servers. The server keeps the latest non-empty backlog status per node in memory and exposes it as optional `backlog` on `MonitorNode` (`GET /api/monitor/tree`) and `MonitorLive` (`GET /api/monitor/nodes/{id}/live`), clearing it when a live sample arrives without `backlog` or with `pendingSamples === 0`.
- Delivered backfill windows: `monitor_backfill_receipt` records nullable `earliest_at`, `latest_at`, and `stored_count` for each accepted segment's stored samples. `GET /api/monitor/nodes/{id}/history` and `/history/batch` return optional `backfilled: [{ from, to, samples }]` with nearby/contiguous segments merged (default 10-minute merge gap). Older rows with `NULL` window fields and older servers omitting `backfilled` stay compatible.
- Agent config: `[backlog]` in `config.toml` / `desktop-settings.toml` with `enabled` (default `true`) and `max_mb` (default `64`, range `1..=4096`). Stored in `<state dir>/backlog/` (`node.json` + `<segmentId>.ndjson.gz`, mode `0600` on Unix) and cleared on re-pair or node ID change. Because `nodestats config show/apply` does not yet expose `[backlog]`, `desktop/src/agent-settings.cjs` bridges reading, validating (`enabled` boolean, `max_mb` integer `1..4096`), and writing `[backlog]` in `desktop-settings.toml` (honoring locks from `config.toml` and preserving `[backlog]` across `config apply` writes) until the collector CLI exposes it natively.

History responses (`GET /api/monitor/nodes/{id}/history` and `/history/batch`):

- Windows of up to 90 days are accepted (`range` or `from` and `to`). The Prometheus proxy keeps its own 30 day limit.
- `tier` (`raw`, `minute` or `hour`) names the coarsest tier that serves the start of the window. `resolutionSeconds` is never finer than that tier stores and is a multiple of its bucket width.
- `gaps` lists intervals `{ from, to }` (ISO-8601) in which a series has no data. The batch response carries one list per key; keys without a gap are omitted. A consumer should draw a break instead of connecting points across a gap.
- `backfilled` lists merged `{ from, to, samples }` intervals delivered later through `POST /api/monitor/samples/backfill` that overlap the window; omitted when none exist.
- Every point keeps `at`, `value` (the exact average), `min` and `max`. With `percentiles=true` a point adds `p95` (relative error at most 1 %) or `p95Missing: true` when no true distribution exists for it. A point never has both.
- Bins are UTC aligned. `at` is the start of the bin, except that the first point of a window is reported at `from`. Rollup buckets are used only when they end inside the window; raw samples inside the window are always included.
- All fields are optional on the wire. A client that ignores them keeps working, and a server that omits them is treated as before.

## Energy and cost

Owned by the energy cost work package. Types are in `shared/src/monitor-energy.ts`; storage and the worker are described in `docs/DATABASE.md`. All routes require a session and are scoped to the account; a node of another account answers `404`. Responses are `Cache-Control: no-store`. Every field is new, so older clients are unaffected.

| Method and path                             | Purpose                                                                                 |
| ------------------------------------------- | --------------------------------------------------------------------------------------- |
| `GET /api/monitor/energy/tariffs`           | `{ tariffs }`, ascending by `effectiveFrom`.                                            |
| `POST /api/monitor/energy/tariffs`          | Adds a period, `201`. Body `{ effectiveFrom, currency, pricePerKwh, billingTimeZone }`. |
| `PUT /api/monitor/energy/tariffs/{id}`      | Replaces the fields of a period.                                                        |
| `DELETE /api/monitor/energy/tariffs/{id}`   | Removes a period, `{ ok: true }`.                                                       |
| `GET /api/monitor/nodes/{id}/energy`        | `NodeEnergy`: `source`, `periods`, `total`, `currency`, `tariffSet`, `timeZone`.        |
| `GET /api/monitor/energy`                   | `AccountEnergy`: the same fields summed over the account, plus `trackedNodes`.          |
| `PUT /api/monitor/nodes/{id}/energy/source` | Body `{ key }` or `{ key: null }`; response `{ source }` with the source now in effect. |

Query of both report routes: `granularity=day|month` (default `day`) and optionally `from` and `to` (ISO-8601 with offset, both or neither). Without bounds the window is the last 30 days or 12 months ending now. A day window may span at most 400 days, a month window 1,100 days, and a response holds at most 410 periods; larger windows answer `400`.

Each period and the `total` carry:

- `energyWh`, `coveredSeconds`, `expectedSeconds`, `coverage` (`null` before the first reading) and `partial`. `partial` is true when coverage is below 0.98 or unknown, so an incomplete figure is never presented as complete;
- `cost` (`null` when nothing in the period could be priced), `unpricedEnergyWh` (energy before the first tariff period) and `estimatedFullCost`, a labelled extrapolation `cost / coverage` that is only present for a partial period with coverage of at least 0.1.

Tariff validation: `currency` is an ISO 4217 code known to the runtime, `billingTimeZone` an IANA zone, `pricePerKwh` between 0.000001 and 1,000,000, and `(account, effectiveFrom)` is unique (`409`). Periods of one account must share currency and time zone (`409`). At most 50 periods exist per account (`409`).

Power source: see `docs/DATABASE.md`. `source` is `{ key, label, unit, completeness, selection }`; `selection` is `automatic` or `manual` and `completeness` is `host` or `partial`. It is `null` for a node without a usable power reading, which then reports `coverage: null`. Setting a key the node does not report as a `W` or `Wh` power reading answers `400`.

## Alerts

Owned by the alert engine work package; the full specification is `docs/spec/alerts.md`.

- Alert state is `ok`, `pending`, `firing`, `resolved` per account, rule and node. Missing data follows an explicit `keep`, `resolve` or `fire` policy per rule.
- Mutes are stored as UTC `mutedUntil` with `account`, `node` and `rule` scope. Snooze affects delivery only; the incident state and the event are still recorded. An incident that fired during a snooze sends one reminder when the snooze ends and the incident is still firing.
- Channels implement one provider contract: `discord`, `telegram`, `slack`, `email`, `ntfy`, `webhook` and a reserved `push` slot. The generic webhook body is versioned and signed with `X-NodeStats-Signature`.
- Each channel state (`GET /api/monitor/notification-channels`, `PUT /api/monitor/notification-channels/{channel}`) carries `includeLikelyCause: boolean`. The save input accepts it as an optional boolean and a save without it keeps the stored value. A new `email` channel defaults to `true`, every other new or existing channel to `false`. Off strips likely-cause text and `data.evidence` from the channel's messages; see `docs/spec/alerts.md`.
- Exactly one source delivers each incident: with server evaluation enabled the server delivers host and Prometheus rules, otherwise the device does. Restart rules stay on the device. Memory growth rules are always delivered by the server.
- An alert event and its webhook body may carry an optional `data` object with the structured facts of the rule (`kind` names the shape). Host and `process:*` firing events may attach privacy-safe firing evidence under `data.evidence` (`shared/src/alert-evidence.ts`: `{ kind: "evidence", collectedAt, resource, staleAgeSeconds?, topProcesses, recentChanges }`, top 3 processes and up to 3 recent changes within 30 minutes, 500 ms fail-open budget, no command lines or paths) alongside any existing top-level keys. Readers extract it with `extractAlertEvidence(data)` and must ignore unknown keys.

## Drift, audit events, uptime and service map

Owned by the event sections work package. The full specifications are `docs/spec/drift.md`, `docs/spec/audit-events.md`, `docs/spec/uptime.md` and `docs/spec/service-map.md`.

- Four sample sections feed them: `inventory` and `workloadInventory` (drift log), `authEvents`, `uptimeChecks` and `serviceMap`. The payloads of `inventory`, `authEvents` and `uptimeChecks` follow `docs/spec/sections/network.md`, and the shapes of `workloadInventory` and `serviceMap` are the agent contract of `docs/spec/sections/workloads.md`, which `shared/src/sections/workloads.ts` takes from `shared/src/monitor-{drift,service-map}.ts`. A section that is not `ok`, an incomplete snapshot and an absent field never delete anything.
- Routes: `GET /api/monitor/drift`, `GET /api/monitor/nodes/:id/drift`, `GET /api/monitor/nodes/:id/audit-events`, `GET /api/monitor/nodes/:id/audit-events/summary`, `GET|POST /api/monitor/audit/rules`, `PUT|DELETE /api/monitor/audit/rules/:id`, `GET /api/monitor/uptime`, `GET|POST /api/monitor/uptime/rules`, `PUT|DELETE /api/monitor/uptime/rules/:id`, `GET /api/monitor/nodes/:id/uptime`, `GET /api/monitor/nodes/:id/uptime/events`, `GET /api/monitor/nodes/:id/uptime/:checkId/history`, `GET /api/monitor/nodes/:id/service-map`, `GET /api/monitor/nodes/:id/service-map/snapshots` and `GET /api/monitor/nodes/:id/service-map/compare`. Every route is bound to the signed-in account and answers `404` for a node of another account.
- Uptime rule templates are rules of the alert engine with the keys `uptime:<rule id>:<check id>`, the failed authentication burst rule has the keys `auth:<rule id>:<node id>`, and process alert rules have the keys `process:<rule id>:<node id>` (see `docs/spec/process-alerts.md`). They are always delivered by the server, like memory growth rules. A snooze of one such rule uses the rule scope `uptime:<rule id>`, `auth:<rule id>`, `process:<rule id>`, or `process` for all process rules.
- Process rule routes: `GET|POST /api/monitor/process-rules`, `PATCH|DELETE /api/monitor/process-rules/:id`. Every route is bound to the signed-in account and answers `404` for a rule or node of another account.
- The `authEvents` state and counters cover all four platform sources: the coverage is `journal`, `authlog`, `eventlog` (Windows), `unifiedlog` (macOS) or `none`, `sourceStatus` and the audit state carry one status per source, and the kinds `logoff` and `logCleared` and the services `console`, `rdp`, `network`, `system` and `other` are stored and listed like the Linux ones. The list and the summary take the optional exact filters `kind` and `service`, and a burst rule takes an optional `services` filter.

## Memory history

Owned by the memory anomaly work package; the full specification is `docs/spec/anomaly.md`.

- The server keeps a bounded memory history per workload and per explicitly watched process, fed by the ingest path from the known `workload.*.memory.used` readings and from `watchedProcesses` (preferred when current, falling back to `processSample` or the Task Manager list for older agents). Unknown readings are never stored and a missing process is never an exit.
- A process series is keyed by the process start identifier (`started`), so a restart starts a new series.
- Retention and caps are configuration: `NODESTATS_ANOMALY_RETENTION_HOURS`, `NODESTATS_ANOMALY_SAMPLE_SECONDS`, `NODESTATS_ANOMALY_MAX_POINTS` and `NODESTATS_ANOMALY_SUBJECTS_PER_NODE`.
