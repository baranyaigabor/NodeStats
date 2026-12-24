# Process alerts

This document specifies server-evaluated process alert rules (work package B2 of `docs/plans/app_upgrade.md`). The shared
schemas live in `shared/src/monitor-process-alerts.ts`, rule keys and mute scopes in `shared/src/alerts.ts`, the database
table is added by migration `0029_process_rules`, and the backend implementation lives in
`backend/src/monitor/processes/`.

## Rule kinds

Every rule watches one named process (`processName`, 1–120 characters) on one owned node (`nodeId`). Matching uses the
agent's `watchedProcesses` section (exact `name` or `appName`, case-insensitive on macOS/Windows and case-sensitive on
Linux; no patterns or command lines).

| Kind          | Threshold unit                                     | Duration / window                 | Condition                                                     |
| ------------- | -------------------------------------------------- | --------------------------------- | ------------------------------------------------------------- |
| `notRunning`  | unused (`null`)                                    | Sustained minutes (default `1`)   | `instances === 0` (only when `seenAt != null` or `confirmed`) |
| `cpuAbove`    | CPU % (`100` = 1 full core, default `90`)          | Sustained minutes (default `10`)  | `cpu >= threshold`                                            |
| `memoryAbove` | Bytes (default `1 GiB`)                            | Sustained minutes (default `5`)   | `memory >= threshold`                                         |
| `restarting`  | Restart count within window (integer, default `3`) | Sliding window min (default `10`) | Accumulated `starts` deltas inside window `>= threshold`      |

Rules only notify; they never kill or restart processes. An account can keep at most `50` process alert rules.

## Data model

Table `monitor_process_rule` (`0029_process_rules`):

- `id` (`uuid` PK), `user_id` (`text` FK -> `user.id` CASCADE), `node_id` (`uuid` FK -> `monitor_node.id` CASCADE)
- `process_name` (`text`, length 1..120), `kind` (`'notRunning' | 'cpuAbove' | 'memoryAbove' | 'restarting'`)
- `threshold` (`double precision`, nullable; unused/`null` for `notRunning`)
- `duration_minutes` (`integer`, `> 0`)
- `no_data` (`text`, `'keep' | 'resolve' | 'fire'`, default `'keep'`)
- `enabled` (`boolean`, default `true`), `confirmed` (`boolean`, default `false`)
- `seen_at` (`timestamptz`, nullable — set automatically once `instances > 0` is observed)
- `restart_timestamps` (`jsonb`, compact `{ lastCollectedAt, events }` state for restart delta counting without double-counting repeated snapshots)
- `created_at`, `updated_at` (`timestamptz`)

## Watch-list wiring

`ProcessRuleWorker` registers `ProcessRulesStore.watchedProcessNames` with
`MonitorService.registerProcessWatchProvider` during module initialization. Enabled rule process names are returned
alongside `monitor_anomaly_watch` entries in the live ingest response `processWatches` (deduplicated and capped at 20
names per node). Older agents ignore `processWatches`; newer agents report `watchedProcesses`.

## Evaluation and alert engine integration

`ProcessRuleWorker` evaluates enabled rules every 30 seconds through `AlertEngine.apply` with:

- **Rule key:** `process:<rule id>:<node id>`
- **Mute scopes:** `process` (all process rules) and `process:<rule id>` (one rule)
- **No data is never "stopped":** an offline node, stale/missing/denied `watchedProcesses` section, `complete !== true`,
  or an absent watch entry emits `unknown` so the engine applies `noData` (default `keep`). Only a current, complete
  section with `instances === 0` counts as not running.
- **Typo guard:** `notRunning` with `instances === 0` is skipped until `seenAt != null` or `confirmed === true`, so a
  misspelled name never alerts (even if `noData` is `fire`). The first observation with `instances > 0` sets `seenAt`.
- **Restart counting:** `restarting` appends `entry.starts` timestamps only when `collectedAt` advances past
  `lastCollectedAt`, preventing double-counting across worker ticks, and prunes timestamps older than
  `durationMinutes`.
- **Notifications:** alert messages always name the watched process (sanitized against control/bidi characters) in both
  title and body, including on `no-data` events.

## API

All routes require an authenticated session and enforce ownership of both the rule and its target `nodeId` (returning
`404` when referencing another account's node or rule):

| Method and path                         | Purpose                                                                    |
| --------------------------------------- | -------------------------------------------------------------------------- |
| `GET /api/monitor/process-rules`        | List process alert rules (optional `?nodeId=` filter).                     |
| `POST /api/monitor/process-rules`       | Create a rule (max 50 per account).                                        |
| `PATCH /api/monitor/process-rules/:id`  | Partially update a rule; closes incidents when disabled or target changes. |
| `DELETE /api/monitor/process-rules/:id` | Delete a rule and close/forget its incidents.                              |
