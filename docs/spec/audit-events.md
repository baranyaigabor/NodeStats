# Authentication events

This document specifies the audit events of a node (section 3.6). The wire contract lives in `shared/src/monitor-audit.ts`, the
backend in `backend/src/monitor/audit-events/`. The tables are part of migration `0014_drift_audit_uptime_map`, the rules of `0017_audit_burst_rules`, the sources of Windows and macOS of `0018_audit_windows_macos_sources` and the reason of the status of `0020_audit_events_reason`.

## What is stored

The agent reports aggregated counters in the `authEvents` section, whose wire contract is `docs/spec/sections/network.md`
(`authEventsSectionSchema`). The server reads it through the tolerant `AuthEventsSectionSchema`:

- `events[]`: `{ kind, service?, bucketStart, count }`. `kind` and `service` are tokens, so a value of a newer agent is stored
  and listed as it is. The agent sends these (`AUDIT_EVENT_KINDS` and `AUDIT_EVENT_SERVICES`, the vocabulary of
  `docs/spec/sections/network.md`). The counters are validated one by one, so a malformed counter never hides the others.

    | Kind           | Meaning                                                              |
    | -------------- | -------------------------------------------------------------------- |
    | `loginSuccess` | A successful login.                                                  |
    | `loginFailure` | A failed login, also a failed `sudo` on macOS.                       |
    | `invalidUser`  | A login attempt with an account that does not exist.                 |
    | `privilegeUse` | A privilege escalation (`sudo`, `su`).                               |
    | `logoff`       | A session that ended (Windows).                                      |
    | `logCleared`   | The security log was cleared, a security event on its own (Windows). |

    | Service                       | Meaning                                                               |
    | ----------------------------- | --------------------------------------------------------------------- |
    | `sshd`, `sudo`, `su`, `login` | The process of a Linux or macOS event.                                |
    | `console`, `rdp`, `network`   | The logon type of a Windows event: local, remote desktop and network. |
    | `system`, `other`             | Service logons of the system and everything else.                     |

- `coverage` (`journal`, `authlog` of Linux, `eventlog` of Windows, `unifiedlog` of macOS, or `none`), `eventsStatus`,
  `eventsReason` (a token, `stateNotWritable` today), `sourceStatus` (`journal`, `authlog`, `eventlog`, `unifiedlog`), `lastOkAt`, `bucketSeconds` (60 to 3600), `eventsDropped` and
  `sessions` (`status`, `source` (`loginctl`, `utmp`, `who` or `wts`), `total` and a list of which only the number of remote
  sessions is read). A coverage or a source status that the server does not know is dropped, never the section. A reason that is not a well-formed token is dropped as well.

Fields that identify people or hosts are not read. An agent whose administrator opted in to sources adds `users` and
`addresses` to a counter and `user` and `remoteHost` to a session. The server never reads them, so it never stores them.

## Agent privileges

The agent reads the audit sources with the rights of the account it runs as, and reports a source it may not read as `denied`.
On Windows the managed background agent runs as `NT AUTHORITY\LOCAL SERVICE`, which cannot read the Security log. The opt-in
`nodestats setup --audit-log-access` adds that account to the `Event Log Readers` group and records that in an `audit-log-access`
marker in the state directory; `nodestats unregister-startup` revokes the membership only when the marker exists. The agent never
changes a group on its own. `eventsReason: stateNotWritable` accompanies an `unknown` `eventsStatus` when the agent cannot save its reading position
(for example a state directory that the account of the Windows service cannot write), and a `stale` one once the agent has read the
source successfully before. See `docs/spec/sections/network.md` for the per platform details.

## Agent reading

A Linux agent without a saved position reads the last 24 hours of the journal in pages of at most 4 MiB (four pages per sample, the rest on the next samples). The counters of such a first read grow over a few samples and the status stays `ok`, so a server must not read a low count of a young agent as a quiet system. A section whose opt-in capability is switched off after it was reported arrives once as `denied` with `reason: "policy"`, and a newly enabled section arrives within seconds. See `docs/spec/sections/network.md`.

## Semantics

- **Absolute counts.** A bucket is unique per node, bucket start, kind and service. Its count only ever grows
  (`GREATEST(old, new)`), so a replay, a repeated delivery and an agent restart that rebuilds a bucket with a lower count never
  double count and never lower a total.
- **Source state is always stored.** Coverage and the status of every source come from every delivery. Counters only come from a
  current one (`status` `ok` or missing). A journal that the agent may not read is shown as `denied`, never as an empty list.
- **Switching the capability off deletes the data.** When the policy of the node reports `auditEvents: false` in a current capability
  report, the server deletes the counters and the state of the node in the transaction of that report, withholds the section as
  `denied` with `reason: capabilityMissing` and stores no later `authEvents` delivery until the capability is on again. An open
  burst incident is resolved by the rule worker with the no-data reason, since the node has no state. An absent flag (an older
  agent) and a stale report change nothing. See "Switching an opt-in capability off" in `docs/spec/sections.md`.
- **Denied is shown.** `denied`, `unsupported`, `stale` and `unknown` are returned as they are, together with `lastOkAt`. A
  Windows agent that runs with a restricted token and may not read the event log reports `coverage: none`, `eventsStatus: denied`
  and `sourceStatus.eventlog: denied`, which the state shows as `eventlogStatus: denied` and no counters.
- **A reason belongs to its status.** `eventsReason` is stored with the `eventsStatus` of the same delivery and read back as
  `state.eventsReason` (`null` when there is none). Every delivery replaces it, also one that is not current, so a reason never
  outlives the status it explained and a delivery without a reason clears it. A reason that the server does not know is kept as
  it is, so a reason of a newer agent reaches the client.
- **Counters that the agent does not vouch for.** A delivery with `eventsStatus` `unknown` or `stale` and the reason
  `stateNotWritable` is current, so its counters are stored like any other. Absolute counts only ever grow, so such a delivery can
  never lower a total, but the agent could not save the position that makes a restart safe. The server therefore never evaluates
  a rule on a node whose `eventsStatus` is not `ok` (the burst rule is `unknown` for it, see below), and a client shows the
  counters of a node with a reason as unconfirmed.
- **One state, four sources.** The state of a node has `journalStatus`, `authlogStatus`, `eventlogStatus` and `unifiedlogStatus`.
  An agent reads one source, so only that one is set, the others are `null`. A delivery that is not current keeps the stored
  status of a source it does not name.
- **Bounded.** One delivery carries at most 512 buckets, buckets older than 30 days are deleted after every write.

## API

| Route                                             | Answer                                                                                        |
| ------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| `GET /api/monitor/nodes/:id/audit-events`         | `NodeAuditEvents`: the source state and the counters at `bucket`, `hour` or `day` resolution. |
| `GET /api/monitor/nodes/:id/audit-events/summary` | `NodeAuditSummary`: totals per kind and service, the first and the last bucket of the window. |

Query: `from`, `to` (at most 31 days, default the last 7 days), `kind`, `service` (both optional exact filters, so `service=rdp`
lists the remote desktop events of a Windows host) and `granularity` (`bucket`, `hour` or `day`, default `hour`). At most 2000 rows are returned. The state reports `stale` when the latest delivery is older than 30 minutes. Both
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
| `services`      | A unique subset of the services above, default empty. Empty counts every service.       |
| `nodeId`        | One node of the account, or `null` for every node that reports authentication events.   |
| `noData`        | `keep` (default) or `resolve`, the policy for a source that cannot be read.             |
| `enabled`       | Disabled rules do not evaluate and close their incidents.                               |

- **Counting.** The agent reports buckets, so a bucket counts when any part of it lies inside the window. A burst is therefore
  never missed at a bucket edge, and the window can be up to one bucket (at most one hour, usually five minutes) wider than
  configured. Kinds that are not selected never count, so a sudden `loginSuccess` or `privilegeUse` is not a burst. One failed
  attempt can appear as both `loginFailure` and `invalidUser` in the logs, so the default counts only `loginFailure`. `logoff` and
  `logCleared` are not failures, so a burst rule never counts them, but they are stored, listed and summarized like every kind.
- **Services.** With `services` the rule counts only the events of those services. On Windows the service is the logon type, so
  `["rdp", "network"]` watches the remote logons and leaves out the failures of system accounts (`system`), which are frequent
  and harmless. The detail then names them (`… failed authentication events on rdp, network in the last …`).
- **One incident per rule and node** (key `auth:<rule id>:<node id>`, label `Failed authentication burst`). The detail names the
  count, the window and the threshold. The incident fires on the first evaluation that reaches the threshold and resolves when the
  count leaves the window below it.
- **Unknown data.** A node counts as unknown when its events status is not `ok`, the coverage is `none` or missing, or the last
  report is older than 30 minutes. A coverage of `eventlog` or `unifiedlog` is as readable as `journal` and `authlog`. A silent agent never fires or resolves an incident: with `keep` the incident stays, with `resolve` it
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

`backend/test/audit.test.mjs` (schema, bucket reading, sources of every platform, burst observation and targets),
`backend/test/integration/audit.mjs` (Postgres: idempotency, GREATEST, source state, hidden fields, retention, isolation, the
Windows and macOS lists and the service filter), `backend/test/integration/audit-rules.mjs` (Postgres: burst, window, kinds,
services, no-data policy, disable and enable, scope, isolation, snooze, limit, the Windows event log and the macOS unified log)
and `backend/test/integration/events-http.mjs`.

The real payloads of the agents are `docs/spec/sections/examples/authEvents.json` (Linux journal), `authEventsWindows.json`
(event log), `authEventsMacos.json` (unified log) and `authEventsWindowsDenied.json` (a restricted token that may not read the
event log), captured by the Windows and macOS runs of WP13b, and `authEventsWindowsStateNotWritable.json` (the event log of the
Windows service whose state file cannot be written: `eventsStatus: unknown` with `eventsReason: stateNotWritable`, serde output of
the agent code on its scripted `wevtutil` fixtures). `backend/test/section-examples.test.mjs` and
`backend/test/integration/section-examples.mjs` read them through the sink into Postgres and check that the coverage, the source
status and every counter arrive.
