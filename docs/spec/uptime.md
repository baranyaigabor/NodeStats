# Uptime and TLS checks

This document specifies the uptime and TLS certificate checks (section 4.5). The wire contract lives in
`shared/src/monitor-uptime.ts`, the backend in `backend/src/monitor/uptime/` and the tables are part of migration
`0014_drift_audit_uptime_map`. The alert rules are rules of the shared alert engine (`docs/spec/alerts.md`), so events,
deduplication, quiet hours, channels, snoozes and the no-data policy behave like every other rule.

## Section

The agent reports its checks in the `uptimeChecks` section, whose wire contract is `docs/spec/sections/network.md`. Each check
result carries `name` (unique per node), `kind` (`http` or `tcp`), `target`, `state` (`up`, `down` or `unknown`), `checkedAt`,
and when known `latencyMs`, `httpStatus`, `error`, `intervalSeconds`, `consecutiveFailures` and the certificate in `tls`
(`notAfter` and `error`). Optional fields are tolerant: a value that does not fit is dropped. A result without `name` or with a
`state` that is not one of the three is skipped.

The agent applies its own failure threshold, so `state` is its judgment and the server never recounts failures. A check whose
state is `unknown` has not been judged yet and changes nothing. A result without `checkedAt` takes the collection time of the
section, and without both it is skipped. `lastProbeOk`, the probe settings and `rejected[]` are not read.

The target is sanitized before it is stored: user names, passwords, query strings and fragments are removed.

## State machine

- **Idempotent by agent time.** A result with a `checkedAt` that is not newer than the stored one changes nothing, so a replay
  and a reordered delivery are harmless. The effective time never lies in the future of the receive time.
- **Events** are recorded on transitions only: `down`, `recovered`, `tls_error`, `tls_ok` and `certificate_renewed`. A retry
  (`consecutiveFailures` counting up) is not an event, and a recovery inside the rule window never fires.
- **Unreachable host.** A failed check without certificate data keeps the last known certificate expiry (`tls.notAfter`).
  A certificate that fails validation still reports its expiry, so an expired certificate raises `tls_error` next to `down`.
- **Stale.** A check is stale when no result arrived for three intervals (at least 300 seconds, at most one day). A stale check
  is never reported as `up`.
- **Bounded.** 14 days and 2000 results per check, 90 days and 500 events per check, and 64 checks per node.

## Rule templates

Two templates, created through the API. A rule can cover every check of the account, one node or one check name.

| Kind         | Parameter                            | Fires when                                                                            |
| ------------ | ------------------------------------ | ------------------------------------------------------------------------------------- |
| `tls-expiry` | `daysBefore` (1 to 365, default 14)  | The certificate of a check expires in less than that many days, or does not validate. |
| `check-down` | `downMinutes` (1 to 1440, default 5) | The check has been down for that many minutes without a successful result.            |

Both have the no-data policy `keep` or `resolve` and the `enabled` flag. An account keeps at most 50 rules.

One incident exists per rule and check (key `uptime:<rule id>:<check id>`). The incident resolves when the certificate is
renewed (`tls-expiry`) or the check recovers (`check-down`). A stale check is an unknown observation: with `keep` the incident
stays as it is, with `resolve` it closes with the reason `no-data`. Disabling a rule, changing its kind and a check that no
longer exists close the incidents with a recovery. The state of a closed incident stays, because it carries the episode counter of
the alert engine: a rule that is enabled again opens a new episode and its firing event is delivered. Deleting a rule closes
its incidents and drops their state, because the rule id never comes back.

Node and account snoozes apply to the incidents. A snooze of a single rule uses the rule scope `uptime:<rule id>`
(`PUT /api/monitor/alerts/mutes` with `{ "scope": { "kind": "rule", "rule": "uptime:<rule id>" } }`) and covers every check of
that rule, while the other rules keep delivering. The family key is built by `alertRuleFamily` in `shared/src/alerts.ts`, which
maps `uptime:<rule id>:<check id>` to `uptime:<rule id>`. The rule id must be a lowercase UUID, and keys of the other rules keep
their meaning (`restarts`, `memory_growth`, host rule names and `prometheus:<id>`).

The rule worker evaluates the rules of every account every 30 seconds. It is not gated on `server_evaluation`, because the
checks are measured by the agent and the server only judges their results.

## API

All routes are bound to the signed-in account and answer `404` for a node, check or rule of another account.

| Route                                                | Answer                                                                  |
| ---------------------------------------------------- | ----------------------------------------------------------------------- |
| `GET /api/monitor/uptime`                            | `AccountUptime`: summary and the latest state of every check.           |
| `GET /api/monitor/nodes/:id/uptime`                  | `NodeUptime`: the latest state of the checks of a node.                 |
| `GET /api/monitor/nodes/:id/uptime/:checkId/history` | `UptimeHistory`: recent results, `from`, `to`, `limit`.                 |
| `GET /api/monitor/nodes/:id/uptime/events`           | `UptimeEventList`: state and certificate events, `from`, `to`, `limit`. |
| `GET /api/monitor/uptime/rules`                      | `UptimeRuleList`.                                                       |
| `POST /api/monitor/uptime/rules`                     | Creates a rule (`201`).                                                 |
| `PUT /api/monitor/uptime/rules/:id`                  | Replaces a rule.                                                        |
| `DELETE /api/monitor/uptime/rules/:id`               | Deletes a rule and closes its incidents.                                |

The checks of a response carry `stale` and `certDaysLeft`. List queries accept at most 31 days (default the last day) and
at most 1000 rows (default 200).

## Tests

`backend/test/uptime.test.mjs` (result reading, target sanitizing, rule targets), `backend/test/integration/uptime.mjs`
(Postgres: expiring and broken certificate, unreachable host, retry then recovery, renewal resolves the rule, stale policies,
snooze of a node and of a single rule, rule changes and re-enabling, retention, isolation) and `backend/test/integration/events-http.mjs`.
