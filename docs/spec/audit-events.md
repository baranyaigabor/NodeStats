# Authentication events

This document specifies the audit events of a node (section 3.6). The wire contract lives in `shared/src/monitor-audit.ts`, the
backend in `backend/src/monitor/audit-events/` and the tables are part of migration `0014_drift_audit_uptime_map`.

## What is stored

The agent reports aggregated counters in the `authEvents` section. The section shape is an interim shape defined by
`AuthEventsSectionSchema`:

- `events[]`: `{ kind, service?, bucketStart, count }`. `kind` is a token such as `loginFailure`, `loginSuccess`, `sudo` or
  `denied`. The counters are validated one by one, so a malformed counter never hides the others.
- `coverage` (`journal`, `authlog`, `none`), `eventsStatus`, `sourceStatus.journal`, `sourceStatus.authlog`, `lastOkAt`,
  `bucketSeconds` (60 to 3600), `eventsDropped` and `sessions` (`status`, `source`, `total` and a list of which only the number
  of remote sessions is read).

Fields that identify people or hosts (user names, addresses, the remote host of a session) are not declared in the schema. They
are dropped when the section is parsed, so the server never stores them.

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

## Not included

The optional rule "failed authentication burst" is not shipped. The counters are available to the alert engine, but a rule
template needs a decision about the threshold semantics (per bucket or per window) that belongs to the alert engine owner.

## Tests

`backend/test/audit.test.mjs` (schema and bucket reading), `backend/test/integration/audit.mjs` (Postgres: idempotency,
GREATEST, source state, hidden fields, retention, isolation) and `backend/test/integration/events-http.mjs`.
