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
    "agentVersion": "0.2.5",
    "policyRevision": "sha256 hex of the canonical policy",
    "readOnly": false,
    "policy": {
        "taskManagement": false,
        "workloadManagement": false,
        "dockerControl": false,
        "kubernetesControl": false,
        "processKill": false,
        "logRead": false,
        "benchmark": false,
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
        "processKill": false,
        "dockerControl": false,
        "kubernetesControl": false,
        "logRead": false,
        "benchmark": false,
        "updater": false,
        "cleanup": false
    },
    "reportedAt": "2026-01-01T00:00:00+00:00"
}
```

- `policy` is what the local policy allows. `engines` is what the host can actually reach: `available`, `unavailable`, `denied` or `unknown`.
- `effective` is the intersection of `policy`, `engines` and `readOnly`. The UI enables a control only from `effective`.
- `readOnly: true` forces every write capability (`processKill`, `dockerControl`, `kubernetesControl`, `benchmark`, `updater`, `cleanup`, `remoteExec`) to `false` in `effective`. `logRead` stays allowed because it is read only.
- `remoteExec` is reserved and must stay `false`; this specification adds no general remote shell.

### Policy sources and legacy mapping

Resolution order, highest priority first: global read-only, CLI flags, environment, `config.toml` in the agent state directory, defaults.
New capabilities default to `false`.

| Legacy flag                   | Maps to                                                               |
| ----------------------------- | --------------------------------------------------------------------- |
| `--allow-task-management`     | `taskManagement`, `processKill`                                       |
| `--allow-workload-management` | `workloadManagement`, `dockerControl`, `kubernetesControl`, `logRead` |

`config.toml` keys: `read_only`, `allow_task_management`, `allow_workload_management`, `allow_docker_control`, `allow_k8s_control`, `allow_process_kill`, `allow_log_read`, `allow_benchmark`, `allow_updater`, `allow_cleanup`.
Environment variables use the `NODESTATS_` prefix and upper-case key names.

### Server exposure

The backend validates the optional `capabilities` object of a sample and of the control channel `hello` and `capabilities` messages, stores the latest report per node (an older `reportedAt` never replaces a newer one), and recomputes `effective` from `policy`, `engines` and `readOnly` instead of trusting the reported flags alone.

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
        "workloads": { "tier": "medium", "status": "ok", "collectedAt": "2026-01-01T00:00:00+00:00", "intervalMs": 10000 },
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
- `processSample` is a partial snapshot (top N by CPU), never a diff. The server must never infer that a process exited from its absence. The full on-demand Task Manager list stays a separate path.
- Packages that add telemetry add a named section through the agent section provider API and the backend section sink (see "Adding a sample section").

## Adding a sample section

Filled in by the control-plane (backend) and agent packages. The rules every section follows: optional, `status` and `collectedAt` metadata, absent section means no change (never a deletion), partial sections set `partial: true`.

## Status cache location

`nodestats status --json` reads the cache the running agent writes. A system service writes it to a world-readable location so any user can query it: `/run/nodestats/status.json` (Linux), `/var/run/nodestats/status.json` (macOS), `%ProgramData%\NodeStats\status\status.json` (Windows). The file never contains secrets and is replaced atomically. A user-level agent keeps writing to its state directory. The command checks the state directory first and then the system location.

## Control channel

Owned by the backend control-plane work package. The server side (agent initiated WebSocket at `/api/monitor/control`, persistent command queue, deduplication, expiry and limits) is implemented. The versioned wire protocol, close codes, backoff and agent obligations are documented in `docs/spec/control-protocol.md`, which that package keeps current. The agent keeps the existing HTTP ingest-response command path as a fallback.

## Time series tiers

Owned by the time series work package. Tier metadata is added to history responses as optional fields.

Storage: hot `monitor_sample` (raw, 15 to 60 minutes, default 60), warm `monitor_rollup_minute` (1 minute, 1 to 30 days, default 7), cold `monitor_rollup_hour` (1 hour, 90 to 730 days, default 90). Settings are `NODESTATS_RETENTION_RAW_MINUTES`, `NODESTATS_RETENTION_MINUTE_DAYS` and `NODESTATS_RETENTION_HOUR_DAYS`. Details are in `docs/DATABASE.md`.

History responses (`GET /api/monitor/nodes/{id}/history` and `/history/batch`):

- Windows of up to 90 days are accepted (`range` or `from` and `to`). The Prometheus proxy keeps its own 30 day limit.
- `tier` (`raw`, `minute` or `hour`) names the coarsest tier that serves the start of the window. `resolutionSeconds` is never finer than that tier stores and is a multiple of its bucket width.
- `gaps` lists intervals `{ from, to }` (ISO-8601) in which a series has no data. The batch response carries one list per key; keys without a gap are omitted. A consumer should draw a break instead of connecting points across a gap.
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
- Exactly one source delivers each incident: with server evaluation enabled the server delivers host and Prometheus rules, otherwise the device does. Restart rules stay on the device.
