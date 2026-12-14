# Authentication events

This document specifies the audit events of a node (section 3.6). The wire contract lives in `shared/src/monitor-audit.ts`, the
backend in `backend/src/monitor/audit-events/` and the tables are part of migration `0014_drift_audit_uptime_map`.

## What is stored

The agent reports aggregated counters in the `authEvents` section, whose wire contract is `docs/spec/sections/network.md`
(`authEventsSectionSchema`). The server reads it through the tolerant `AuthEventsSectionSchema`:

- `events[]`: `{ kind, service?, bucketStart, count }`. `kind` is a token, the agent sends `loginSuccess`, `loginFailure`,
  `invalidUser` and `privilegeUse`, and `service` is `sshd`, `sudo`, `su` or `login`. The counters are validated one by one, so
  a malformed counter never hides the others.
- `coverage` (`journal`, `authlog`, `none`), `eventsStatus`, `sourceStatus.journal`, `sourceStatus.authlog`, `lastOkAt`,
  `bucketSeconds` (60 to 3600), `eventsDropped` and `sessions` (`status`, `source`, `total` and a list of which only the number
  of remote sessions is read).

Fields that identify people or hosts are not read. An agent whose administrator opted in to sources adds `users` and
`addresses` to a counter and `user` and `remoteHost` to a session. The server never reads them, so it never stores them.

## Semantics

- **Absolute counts.** A bucket is unique per node, bucket start, kind and service. Its count only ever grows
  (`GREATEST(old, new)`), so a replay, a repeated delivery and an agent restart that rebuilds a bucket with a lower count never
  double count and never lower a total.
- **Source state is always stored.** Coverage and the status of every source come from every delivery. Counters only come from a
  current one (`status` `ok` or missing). A journal that the agent may not read is shown as `denied`, never as an empty list.
- **Denied is shown.** `denied`, `unsupported`, `stale` and `unknown` are returned as they are, together with `lastOkAt`.
- **Bounded.** One delivery carries at most 512 buckets, buckets older than 30 days are deleted after every write.

## API

| Route                                             | Answer                                                                                        |
| ------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| `GET /api/monitor/nodes/:id/audit-events`         | `NodeAuditEvents`: the source state and the counters at `bucket`, `hour` or `day` resolution. |
| `GET /api/monitor/nodes/:id/audit-events/summary` | `NodeAuditSummary`: totals per kind and service, the first and the last bucket of the window. |

Query: `from`, `to` (at most 31 days, default the last 7 days), `kind` and `granularity` (`bucket`, `hour` or `day`, default `hour`). At most 2000 rows are returned. The state reports `stale` when the latest delivery is older than 30 minutes. Both
routes are bound to the signed-in account and answer `404` for a node of another account.

## Failed authentication burst rule

A rule template of the shared alert engine (`docs/spec/alerts.md`), so events, deduplication, quiet hours, channels, snoozes and
the no-data policy behave like every other rule. The rule fires for a node when the counted events of that node reach a
threshold inside a sliding window.

| Field           | Meaning                                                                                 |
| --------------- | --------------------------------------------------------------------------------------- |
| `threshold`     | 1 to 100000, default 20. The rule fires when the count is at least the threshold.       |
| `windowMinutes` | 5 to 1440, default 10. The sliding window that ends now.                                |
| `kinds`         | A unique, non-empty subset of `loginFailure` and `invalidUser`, default `loginFailure`. |
| `nodeId`        | One node of the account, or `null` for every node that reports authentication events.   |
| `noData`        | `keep` (default) or `resolve`, the policy for a source that cannot be read.             |
| `enabled`       | Disabled rules do not evaluate and close their incidents.                               |

- **Counting.** The agent reports buckets, so a bucket counts when any part of it lies inside the window. A burst is therefore
  never missed at a bucket edge, and the window can be up to one bucket (at most one hour, usually five minutes) wider than
  configured. Kinds that are not selected never count, so a sudden `loginSuccess` or `privilegeUse` is not a burst. One failed
  attempt can appear as both `loginFailure` and `invalidUser` in the logs, so the default counts only `loginFailure`.
- **One incident per rule and node** (key `auth:<rule id>:<node id>`, label `Failed authentication burst`). The detail names the
  count, the window and the threshold. The incident fires on the first evaluation that reaches the threshold and resolves when the
  count leaves the window below it.
- **Unknown data.** A node counts as unknown when its source status is not `ok`, the coverage is `none` or the last report is
  older than 30 minutes. A silent agent never fires or resolves an incident: with `keep` the incident stays, with `resolve` it
  closes with the reason `no-data`. Nodes that never reported authentication events have no incident.
- **Snoozes.** Node and account snoozes apply. A snooze of one rule uses the rule scope `auth:<rule id>`, which covers every node of
  that rule (see `docs/spec/alerts.md`).
- **Closing.** Disabling a rule closes its incidents with a recovery and keeps the state with the episode counter, so enabling it
  again fires anew. Deleting a rule closes and drops them. The server delivers these incidents itself, whatever `server_evaluation`
  says, because the counters exist only on the server.
- **Limits.** At most 50 rules per account. The worker evaluates every minute, at most 100 accounts, 1000 nodes and 2000
  incidents per account and pass. Every query reads only the buckets of the account that can overlap the window.

| Route                                 | Answer                                        |
| ------------------------------------- | --------------------------------------------- |
| `GET /api/monitor/audit/rules`        | `AuditRuleList`.                              |
| `POST /api/monitor/audit/rules`       | Creates a rule (`201`), `400` above 50 rules. |
| `PUT /api/monitor/audit/rules/:id`    | Replaces a rule.                              |
| `DELETE /api/monitor/audit/rules/:id` | Deletes a rule and closes its incidents.      |

All routes are bound to the signed-in account and answer `404` for a node or rule of another account.

## Tests

`backend/test/audit.test.mjs` (schema, bucket reading, burst observation and targets), `backend/test/integration/audit.mjs`
(Postgres: idempotency, GREATEST, source state, hidden fields, retention, isolation), `backend/test/integration/audit-rules.mjs`
(Postgres: burst, window, kinds, no-data policy, disable and enable, scope, isolation, snooze, limit) and
`backend/test/integration/events-http.mjs`.
