# Alert engine, snoozes and delivery channels

This document specifies the shared alert engine (section 5.2). The wire contract lives in `shared/src/alerts.ts`, the pure
state machine in `backend/src/monitor/alerts/state-machine.ts` and the migration is `0009_alert_engine`.

## Model

Every incident is one `(account, rule, node)` triple. Host rules are `offline`, `cpu`, `gpu`, `memory`, `disk`, `upload` and
`download`. A Prometheus alert is the rule `prometheus:<alert id>` with no node. Workload restart incidents (`restart:*`) are
never evaluated on the server. Hardware health incidents (`hardware_health:<check id>`, see `docs/spec/hardware-health.md`) are
evaluated by the shared server evaluator like a host rule, and by the device evaluator for the local machine. Memory growth incidents (`memory_growth:<subject id>`, see `docs/spec/anomaly.md`) are evaluated
**only** on the server.

| Table                    | Purpose                                                                                            |
| ------------------------ | -------------------------------------------------------------------------------------------------- |
| `monitor_alert_settings` | Per account: `server_evaluation`, IANA time zone, preferences, no-data overrides, claim timestamp. |
| `monitor_alert_state`    | Durable machine state per account, rule and node. One row owns one incident.                       |
| `monitor_alert_event`    | Append only event log, deduplicated by an idempotency key. Pruned after 30 days.                   |
| `monitor_alert_delivery` | One outbox row per event and channel with lease, attempt count and backoff.                        |
| `monitor_alert_mute`     | Snoozes with scope and UTC `muted_until`. Pruned one day after they expire.                        |

## State machine

States are `ok`, `pending`, `firing` and `resolved`. `resolved` stays until the next breach opens a new episode.

- A breach opens an episode and moves `ok` or `resolved` to `pending`. The pending window accumulates only the time between two
  consecutive known breached observations. A gap longer than the allowed maximum restarts the window.
- The rule fires once the window reaches the configured duration (`for`). Percent rules recover only below the threshold minus 5
  points and rate rules below 95 percent of the threshold. Inside that band the observation is `hold`, which keeps a firing
  incident open without extending a pending one.
- A healthy observation resolves a firing incident and clears a pending one without an event.
- Only `firing` and `resolved` produce effects. An observation that is not newer than the last applied one is ignored, so the
  same instant can be evaluated any number of times and by any worker.

### Idempotence and multi worker safety

- A worker claims an account through `next_evaluation_at` with `FOR UPDATE SKIP LOCKED`, then locks the state rows it changes.
  Restarting a worker never restarts a pending window because the window is stored.
- The event idempotency key is `(account, rule, node, episode, transition)`. Two workers that both observe the transition record
  one event and queue one delivery per channel. Recovery is therefore exactly once per episode.
- Deliveries are at least once. A receiver deduplicates on the stable event `id` of the webhook payload.

### No-data behavior

An unknown observation (no sample, a stale sample or a missing reading) follows a per rule policy:

| Policy    | Effect                                                                           |
| --------- | -------------------------------------------------------------------------------- |
| `keep`    | Freeze the state. The pending window neither advances nor resets.                |
| `resolve` | Treat the data as healthy. A firing incident resolves with the reason `no-data`. |
| `fire`    | Treat the data as a breach. The reason of the event is `no-data`.                |

Defaults: `offline` is `resolve` (a node that stops reporting is the offline condition itself, and a node that never reported is
not offline). `cpu`, `gpu`, `memory`, `disk`, `upload`, `download` and Prometheus rules are `keep`. Accounts override a host rule
through `PUT /monitor/alerts/settings` (`noData`), a Prometheus rule through its `noData` field. The Prometheus no-data policy is
applied by the server evaluator only; the desktop evaluator and the status badge keep their previous behavior.

## Suppression

The incident state and the event are always recorded. Delivery is decided afterwards, in this order:

1. A recovery is delivered only when the firing notification of the same episode was delivered (`not-announced` otherwise) and
   the account enabled recovery notifications (`recovery-disabled` otherwise).
2. An active snooze (`snoozed`), maintenance window (`maintenance`) and quiet hours (`quiet-hours`) suppress delivery. Quiet hours
   and maintenance use the time zone of the account.
3. A firing notification inside the cooldown of the same rule and node is suppressed (`cooldown`).

## Snoozes

A snooze has a scope and a UTC end `mutedUntil`.

| Scope             | Matches                                                                                                                                                                                                                                                                                                                                                     |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `account`         | Every incident of the account.                                                                                                                                                                                                                                                                                                                              |
| `node` (`nodeId`) | Every rule of one node.                                                                                                                                                                                                                                                                                                                                     |
| `rule` (`rule`)   | A rule key. `restarts` covers every `restart:*` incident, `hardware_health` every `hardware_health:*` incident, `memory_growth` every `memory_growth:*` incident, `process` every `process:*` incident, `uptime:<rule id>` every check of one uptime rule, `auth:<rule id>` every node of one authentication rule and `process:<rule id>` one process rule. |

- `PUT /monitor/alerts/mutes` sets the exact end and may shorten it. An end in the past clears the snooze.
- `POST /monitor/alerts/mutes/quick` snoozes for 60 minutes (or `minutes`) and never shortens a snooze that lasts longer.
- `DELETE /monitor/alerts/mutes/{id}` ends a snooze now. A scope owns one row. Limits: 64 active snoozes and 30 days per snooze.
- Snoozes of one account are serialized with an advisory lock, so parallel requests cannot exceed the limits.

### Snooze expiry decision

An incident that **fired while a snooze was active** was never announced. When the snooze ends (or is cleared or shortened) and the
incident is still firing, the engine sends **one reminder** (`transition: reminder`, `reason: snooze-expired`). An incident that was
announced **before** the snooze is never repeated, because the user already knows about it. A recovery during a snooze is not
delivered (nothing was announced). The reminder is itself subject to quiet hours, maintenance and a newer snooze: a newer snooze
postpones it and the other two record it as suppressed without retrying.

## Delivery

The dispatcher claims due outbox rows with a 60 second lease (`SKIP LOCKED`, batch 50, concurrency 8). Transient failures retry
after 15 seconds, 1 minute, 5 minutes and 15 minutes, with at most 5 attempts and never for an event older than 1 hour. A delivery
is skipped (and recorded as skipped, never sent) when the destination changed since the event was queued (compared by a hash of the
sealed destination), the channel is disabled or the node is excluded. Every destination is rate limited.

### Channel contract

Every provider implements `NotificationChannelContract` (`validateConfiguration`, `describe`, `deliveryTarget`, `send`) and throws a
safe error that never contains a destination, a token or a response body. Channels: `discord`, `telegram`, `slack`, `email`, `ntfy`,
`webhook` and the reserved slot `push` (no implementation). The test button calls the same validated send path as an alert with
`kind: test`.

- **ntfy**: `POST <server>/` with a JSON body (`topic`, `title`, `message`, `priority`, `tags`). The default server is `https://ntfy.sh`.
  The optional `tk_…` token is sent as a bearer token.
- **webhook**: `POST` with the JSON body below. Optional custom headers (at most 5, reserved and `X-NodeStats-*` names refused).

```json
{
    "version": 1,
    "id": "event or delivery id, stable across retries",
    "type": "alert.firing | alert.resolved | alert.reminder | test",
    "at": "2026-01-01T00:00:00.000Z",
    "rule": "cpu | null",
    "node": { "id": "uuid", "name": "web-1" },
    "title": "CPU usage alert",
    "body": "web-1 · CPU 97%.",
    "data": { "kind": "memory_growth" }
}
```

`data` is optional and present only when the rule has structured facts. Memory growth events carry the subject, the growth in bytes per
hour, the window in seconds, the fit quality, the sample count and the coverage (`docs/spec/anomaly.md`). Host rules (`cpu`, `gpu`,
`memory`, `disk`, `upload`, `download`, `offline`) and process rules (`process:*`) may also attach firing evidence under
`data.evidence` without replacing existing top-level keys. Receivers ignore unknown keys.

### Firing evidence (`data.evidence`)

When a host rule or a `process:*` rule transitions into `firing`, `EvidenceCollectorService` collects bounded evidence once on a
separate pool read **before** the `monitor_alert_event` row is written, so retried deliveries carry the same facts. The schema lives
in `shared/src/alert-evidence.ts` (`AlertEvidenceSchema`, `extractAlertEvidence`, `attachAlertEvidence`).

- **Fail open, 500 ms budget.** Collection runs under a 500 ms timeout and catches every error. On timeout or failure it logs a
  warning and records/sends the alert without `data.evidence`. Collection never runs on `resolved` or `reminder` transitions, or on
  the open alert transaction client.
- **Top 3 processes.** Sorted by `cpu` (`cpu`, `gpu`, `offline`), `memory` (`memory`), `disk` (`disk`), or `network` (`upload`,
  `download`); `process:*` rules default to `cpu` or follow the rule's resource hint. Primary source is `monitor_process_minute`
  (within 60 seconds before the alert for live rules; most recent bucket up to the alert time with `staleAgeSeconds` for `offline`),
  falling back to a current (`<= 60 s`) `processSample` section on `monitor_node_section` (or the latest one with `staleAgeSeconds`
  for `offline`). Process data older than 60 seconds is never used for non-offline rules. Only process/app names and resource
  readings are stored (`name`, `cpuPercent`, `memoryBytes`, `diskBytes`, `networkBytes`, optional `instances`) — never command lines,
  paths, PIDs, or users.
- **Up to 3 recent changes.** Queried over the 30 minutes before the alert across `monitor_drift_event` (including container
  restarts classified as `containerRestart`), `monitor_command` (metadata only: `kind`, `label`, `state`; never `args` or
  `result`), `monitor_cleanup_job`, and `monitor_uptime_event` (`down`, `tls_error`). Changes are ranked by closeness in time with a
  boost when `subject` or `summary` matches one of the top 3 processes (or the watched process name of a `process:*` rule) on a
  non-alphanumeric boundary.
- **Account and node isolation.** Every query filters strictly by both `user_id` and `node_id` (joining `monitor_node` for tables
  without a direct `user_id` column).
- **Shape.** `{ kind: "evidence", collectedAt, resource, staleAgeSeconds?, topProcesses, recentChanges }`, stored under
  `monitor_alert_event.data.evidence` alongside any existing keys (`{ ...(existingData ?? {}), evidence }`). When both
  `topProcesses` and `recentChanges` are empty, nothing is attached.
- **Stored text has no evidence.** The event `title` and `body` are formatted without it, because one event fans out to channels
  with different settings. `channelAlertText` (`backend/src/monitor/alerts/alert-message.ts`) adds the evidence per channel when the
  dispatcher builds the message. The desktop channel layer applies the same rule to its own deliveries.
- **Wording.** The lines are `Top: ffmpeg 612%, postgres 88%, node 41%` and `Shortly before: container api updated 1.4.2 -> 1.5.0
(6 min earlier)`. Process amounts follow the rule's resource (percent for CPU, bytes for memory, disk and network). An offline alert
  marks the age of its processes after the top line, for example `(5 min before going offline)`. The words "caused by" never appear:
  these are facts close in time, not a proof.
- **Text limits.** Names and change summaries go through `safeEvidenceText`: control characters, bidirectional marks and Markdown
  markers (`\ * _ ~ \` [ ] | < @`) become spaces, the text stays on one line, and the block is cut at `DETAIL_LIMIT` (300 characters).
  A process name in the body therefore never changes the layout of Discord, Slack, Telegram or email.

### Per-channel "Include likely cause"

Each channel has `includeLikelyCause` (`monitor_notification_channel.include_likely_cause`). It is **on by default for a new email
channel and off for every other channel**, and every channel that existed before migration `0030` is off until the user turns it on.
A save without the field keeps the stored value. The switch covers likely-cause evidence only:

- **Off:** the channel receives no `Top:` or `Shortly before:` lines and no `data.evidence`. Other `data` keys (such as
  `memory_growth`) stay in the webhook body.
- **Process alerts always name the process.** A `process:*` alert carries its watched process name in the title, and the title is
  sent on every channel, whatever the switch says. The rule editor says so.
- **Desktop channels** follow the same default and rule. Alerts evaluated on the device pass their evidence as `evidenceLines`; these
  reach a channel only when its switch is on, and `data.evidence` never reaches a desktop provider.

With a secret the request carries `X-NodeStats-Signature: t=<unix seconds>,v1=<hex>`, where `v1` is the HMAC-SHA256 of
`<t>.<raw body>` with the secret. Receivers reject timestamps older than a few minutes and deduplicate on `id`.
`X-NodeStats-Event` and `X-NodeStats-Delivery` repeat the type and the id.

### SSRF protection

Server delivery to user supplied targets accepts HTTPS URLs only, without credentials or a fragment, on port 443 or 1024–65535.
Names without a dot and `.local`, `.internal`, `.lan`, `.localhost` and similar suffixes are refused, as are IP literals in private,
loopback, link local, carrier grade NAT, documentation, multicast and reserved ranges (including IPv4 mapped IPv6). Every connection
resolves the host through a guarded lookup that fails when **any** answer is not public, so a name that later resolves to an internal
address is never connected to. Redirects are never followed and the response is read up to 8 KiB. The desktop app applies the same
rules to its own ntfy and webhook deliveries.

## Delivery source: server or device

`server_evaluation` is off by default, so nothing changes until an account opts in.

| Account                     | `server_evaluation` | Host rules and Prometheus rules                           | `restart:*` rules |
| --------------------------- | ------------------- | --------------------------------------------------------- | ----------------- |
| none (account-less desktop) | n/a                 | device evaluator and device channels                      | device            |
| signed in                   | off                 | device (or open browser workspace) evaluator and channels | device            |
| signed in                   | on                  | **server** evaluator and account channels                 | device            |

Hardware health rules (`hardware_health:*`) follow the host rules: they are server evaluated only when `server_evaluation` is on, and the device evaluates
the local machine otherwise. A remote node is only covered by the server evaluator because the summary feed of the device carries no sections.

Memory growth rules (`memory_growth:*`) are the exception: they exist only on the server, so for every signed-in account the source is
`server` whatever `server_evaluation` says, and an account without a sign-in never has them.

`alertDeliverySource` in `shared/src/alerts.ts` is the single decision function. When it is `server`:

- the client no longer sends those transitions to channels: the web workspace skips `POST /monitor/notification-channels/publish`, the desktop app
  calls `notifyAlerts(..., { channels: false })` so device channels stay silent while the native notification and the inbox still show
  the incident;
- the backend drops reported transitions of server rules for such accounts, so a stale client cannot deliver twice.

Switching is silent in both directions. Turning server evaluation on starts empty state, so an incident that is already open
becomes `firing` again after its duration and is announced once more. Turning it off deletes the server state without events and the
device evaluator continues with its own state.

**Preference sync (client to account).** While server evaluation is on, the client sends the preferences the user changes on this
device (snoozes are device only and are sent separately as account snoozes). The rules are:

- Nothing is sent until the account settings were read and a preference changed afterwards. A browser or device that opens with its
  own defaults never overwrites what another device saved (the server keeps the account values; the device shows its own until the
  user edits them).
- A save carries only the preferences that changed (`preferences` is merged per key on the server) and the `revision` the change was
  built on. Quick successive changes made before the save goes out are merged into one save, and a later value of the same preference
  replaces an earlier one.
- `PUT /monitor/alerts/settings` with a `revision` is applied only while the stored settings still have that revision, otherwise it
  answers `409` with the code `ALERT_SETTINGS_CONFLICT` and changes nothing. The client reads the settings again and repeats the
  save (at most four times; the change stays pending and is tried again after 15 s when that fails). A `PUT` without `revision`
  keeps merging unconditionally (the evaluation switch and the no-data editors use it).
- Saves never overlap: a change made while a save is running goes out after it, with the revision that save produced.
- Turning server evaluation on sends the local preferences once, as before; this is an explicit user action.

## Local snoozes and the desktop

Snoozes are also stored in the local alert preferences (`mutes`: scope plus ISO UTC end, maximum 64 entries and 30 days).
`alertMuted(rules, at, target)` applies them together with quiet hours and maintenance, so the inbox, native notifications and device
channels honor them. A snooze set while the account evaluates on the server is saved on both sides. Local snoozes do not send a
reminder; the incident stays in the inbox. Desktop channels `ntfy` and `webhook` use the same payload as the server and a guarded
HTTPS transport.

## API summary

| Method and path                                                                | Purpose                                                            |
| ------------------------------------------------------------------------------ | ------------------------------------------------------------------ |
| `GET`/`PUT /monitor/alerts/settings`                                           | Server evaluation flag, time zone, preferences, no-data overrides. |
| `GET /monitor/alerts/overview?events=`                                         | Open incidents, recent events and active snoozes.                  |
| `GET`/`PUT /monitor/alerts/mutes`                                              | List and set snoozes.                                              |
| `POST /monitor/alerts/mutes/quick`                                             | One hour snooze that never shortens.                               |
| `DELETE /monitor/alerts/mutes/{id}`                                            | End a snooze.                                                      |
| `GET /monitor/notification-channels`, `PUT /{channel}`, `POST /{channel}/test` | Channels including `ntfy` and `webhook`.                           |

Everything is bound to the authenticated account. Secrets are stored encrypted and never returned: a configured `ntfy` or `webhook`
channel exposes only `destination.label` (the host).
