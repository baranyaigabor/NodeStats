# Control channel protocol (version 1)

The control channel is a persistent, agent initiated WebSocket between a node agent and the backend. The backend uses it
to deliver commands (force quit a process, start, stop or restart a workload, read bounded logs) and receives
acknowledgements, results and capability reports over the same connection. The existing HTTP ingest response path stays
the fallback for agents that cannot or do not want to hold a socket, and old agents keep working unchanged.

Source of truth for the wire format: `shared/src/monitor-control.ts` (zod schemas) and
`shared/src/monitor-capabilities.ts`. Server code: `backend/src/monitor/control/`. A small Node reference client lives in
`backend/test/support/control-client.mjs`; the Rust agent implements this document.

## Transport

| Item           | Value                                                                                                                     |
| -------------- | ------------------------------------------------------------------------------------------------------------------------- |
| URL            | `wss://<host>/api/monitor/control` (`ws://` in development)                                                               |
| Direction      | The agent connects. The server never connects to an agent.                                                                |
| Credential     | `Authorization: Bearer ns_<64 hex>`, the same node credential as `POST /api/monitor/ingest`. Never sent in the URL.       |
| Subprotocol    | The agent offers `nodestats.control.v1`. The server selects it. A connection without it still speaks version 1.           |
| Frames         | Text frames with one JSON object each. Binary frames are protocol violations. Largest frame: 65 536 bytes, both ways.     |
| Compression    | Not negotiated (`permessage-deflate` is off).                                                                             |
| Authentication | The credential is verified during the HTTP upgrade, before a socket exists. A revoked credential never gets a connection. |

Refusals during the upgrade are plain HTTP responses:

| Status | Meaning                                                                        |
| ------ | ------------------------------------------------------------------------------ |
| 401    | Missing, malformed, unknown or revoked credential (`WWW-Authenticate: Bearer`) |
| 429    | More than 20 attempts per credential within 10 seconds (`Retry-After`)         |
| 503    | The process holds too many connections or pending handshakes (`Retry-After`)   |
| 500    | The server could not authenticate right now                                    |

Every message is an object with an envelope `{ "v": 1, "type": "<type>", ... }`. A message with another `v` is answered with
`error` / `unsupportedVersion` and the close code 4426. Unknown fields inside known message objects are ignored by the
server; unknown `type` values are protocol violations.

## Connection lifecycle

1. The agent opens the socket and sends `hello` within 10 seconds (otherwise close 4408).
2. The server processes `hello` completely: it stores the capability report, reconciles the commands listed in `resume`,
   and only then replies with `welcome`. **`welcome` therefore means hello is fully applied.** The agent may send
   `ping`, `capabilities`, `ack` and `result` after `welcome`; anything but `hello` before it gets `error` / `notReady`.
3. The server sends `stored` for every id in `hello.resume.unconfirmed` whose result is already persisted, then starts
   delivering queued commands.
4. The agent sends `ping` every `heartbeatIntervalMs` (20 s). Any inbound frame counts as a sign of life. After
   `heartbeatTimeoutMs` (60 s) of silence the server closes with 4410.
5. A newer connection of the same node replaces the older one, which is closed with 4409. At most one connection per node
   is live in a process.
6. On any close the agent reconnects with the backoff below and repeats from step 1.

### Reconnect backoff

`welcome.reconnect` carries the guidance: delay = `min(maxDelayMs, minDelayMs * multiplier^attempt)`, then multiplied by a
random factor in `[1 - jitterRatio, 1]`. The defaults are 1 s, 60 s, 2 and 0.5. Reset the attempt counter after a connection
stayed established for one heartbeat window. Honor `Retry-After` on 429 and 503. Close codes 4401 (credential revoked) and 4426
(unsupported version) must not be retried blindly: re-pair, respectively upgrade the agent.

### Close codes

| Code | Name               | Meaning and agent behavior                                                                                  |
| ---- | ------------------ | ----------------------------------------------------------------------------------------------------------- |
| 1001 | going away         | The server shuts down. Reconnect with backoff.                                                              |
| 1009 | message too big    | A frame exceeded 65 536 bytes. Reconnect, send smaller messages.                                            |
| 4400 | protocolViolation  | Three malformed messages on one connection. Fix the agent, then reconnect with backoff.                     |
| 4401 | credentialRevoked  | The node credential was rotated or the node deleted. Stop reconnecting until re-paired.                     |
| 4408 | helloTimeout       | No `hello` within 10 s. Reconnect.                                                                          |
| 4409 | replaced           | A newer connection of the same node took over. Do not reconnect from this instance if you opened the other. |
| 4410 | heartbeatTimeout   | The server heard nothing for 60 s. Reconnect.                                                               |
| 4426 | unsupportedVersion | The agent speaks a version the server does not. Upgrade or downgrade the agent.                             |
| 4429 | rateLimited        | More than 60 messages in a burst or 20 per second sustained, or more than 64 unprocessed messages.          |
| 4430 | backpressure       | The server could not write because the outbound buffer exceeded 256 KiB. Reconnect.                         |

## Messages from the agent

### `hello`

```json
{
    "v": 1,
    "type": "hello",
    "agentVersion": "0.3.0",
    "capabilities": { "...": "capability report, see docs/spec/contracts.md" },
    "resume": { "inflight": ["<command id>"], "unconfirmed": ["<command id>"] },
    "features": ["logStream.v1", "cleanupBundles.v1"]
}
```

- `capabilities` is optional. An agent without it keeps the legacy behavior.
- `features` is optional (at most 16 names of at most 32 characters). It lists the optional extensions of version 1 the agent
  implements. The server sends the messages of an extension only to agents that list it, so old agents never receive a
  message they do not know, and an old server ignores the field. Defined: `logStream.v1` (see "Log streams"),
  `cleanupBundles.v1` (dependency-ordered cleanup execution for stopped-container bundles; see `docs/spec/cleanup.md`),
  `processAction.v1` (extended process actions: `quit`, `forceQuit`, `suspend`, `resume`, `setPriority` on a process or tree), and
  `startupItemAction.v1` (user-scope startup item and service controls: `enable`, `disable`, `start`, `stop`, `restart`), and
  `processDetails.v1` (on-demand per-process detail inspection in its own `processRead` command family).
- `resume.inflight` (at most 16 ids): commands the agent still holds and works on or has queued locally.
- `resume.unconfirmed` (at most 64 ids): commands the agent has a result for but never saw `stored` for.
- Reconciliation of the server side, for commands delivered over the socket of this node that the agent did not list:
    - state `sent` (never acknowledged): back to `queued`, redelivered with `attempt + 1`;
    - state `acked` or `running`: failed with `failureCode: "agentRestarted"`, because the agent lost them;
    - commands that already have a result are never touched.

### `capabilities`

`{ "v": 1, "type": "capabilities", "capabilities": { ... } }`. Send it after every policy change and at least once per hour.
The newest `reportedAt` wins; older reports are ignored. Queued commands are re-checked against it immediately.

### `ping`

`{ "v": 1, "type": "ping", "nonce": "optional", "policyRevision": "<sha256 hex>" }`. The server answers `pong`. If the
`policyRevision` differs from the stored report, the `pong` carries `resync: true` and the agent must send a fresh
`capabilities` message.

### `ack`

`{ "v": 1, "type": "ack", "commandId": "<uuid>", "status": "accepted" | "running" }`. `accepted`: validated and queued locally.
`running`: execution started. Both are idempotent. An unknown id (also an id of another account's node) is answered with
`error` / `unknownCommand`.

### `result`

```json
{
    "v": 1,
    "type": "result",
    "commandId": "<uuid>",
    "status": "succeeded",
    "output": { "logs": "bounded text, at most 12 000 characters" },
    "error": { "code": "dockerDown", "message": "Docker is not running" }
}
```

`status` is `succeeded`, `failed`, `unavailable` (the target is gone or changed), `denied` (the local policy refused) or `expired`
(the agent refused because `expiresAt` passed). `output.logs` is only meaningful for `workloadLogs`. The server answers every
`result` with `stored`. **A result is safe to repeat**: the first terminal result wins and later ones only get the same
`stored` confirmation. One exception: a command the server timed out (`failed` / `timeout`) accepts exactly one late result,
which replaces the timeout.

`output` may also carry `benchmark` (the report of a `runBenchmark` command), `cleanup` (the outcome of a `cleanup`
command), `processAction` (the typed outcome of a `processAction` command: `{ status, counts?, reason? }`), or
`processDetails` (the typed value-or-reason report of a `processDetails` command); the agent of
this repository sends all four: the report of every `runBenchmark` that measured (also a cancelled or failed
run), the per item outcome of every `cleanup` that ran (the text report stays in `output.logs` as a fallback), the
outcome (`exited`, `stillRunning`, `done`, `notSupported`, `unavailable`, `denied`, `failed`) plus optional tree `counts`
and `reason` of every `processAction`, and the on-demand `processDetails` payload (never carrying open file paths remotely). A result that does not fit the frame shrinks its log excerpt, then the item messages
of the cleanup outcome and last the typed parts. The server does not interpret them here: the domain of the command kind
validates and stores its part inside the transaction that stores the result, and a malformed part never loses the command
result. The whole frame still has to fit 65 536 bytes.

### `error`

`{ "v": 1, "type": "error", "code": "...", "message": "...", "commandId": "<uuid, optional>" }`. With a `commandId` it is treated
as a failed result with that code. Without it the report is only logged.

### `logChunk`

```json
{
    "v": 1,
    "type": "logChunk",
    "streamId": "<uuid>",
    "records": [
        {
            "source": "web",
            "timestamp": "2026-01-01T00:00:00.120Z",
            "text": "GET /health 200",
            "seq": 41,
            "stream": "stdout"
        }
    ],
    "dropped": { "count": 12, "source": "web" }
}
```

Lines of an open stream, see "Log streams". At most 200 records per message and one frame (65 536 bytes) at most, so a
larger batch is split. `seq` and `stream` (`stdout` or `stderr`) are optional. `dropped` reports lines the agent had to skip
itself since the previous chunk; the browser sees it as a marker.

### `logEnd` (agent)

`{ "v": 1, "type": "logEnd", "streamId": "<uuid>", "reason": "finished" | "sourceGone" | "denied" | "unsupported" | "error", "message": "optional, at most 512 characters" }`.
The agent ends a stream by itself: the source finished or vanished, the local policy denies reading it, the engine cannot
stream it, or reading failed. The server does not answer.

## Messages from the server

### `welcome`

```json
{
    "v": 1,
    "type": "welcome",
    "connectionId": "<uuid>",
    "serverTime": "2026-01-01T00:00:00.000Z",
    "heartbeatIntervalMs": 20000,
    "heartbeatTimeoutMs": 60000,
    "reconnect": { "minDelayMs": 1000, "maxDelayMs": 60000, "multiplier": 2, "jitterRatio": 0.5 },
    "limits": { "maxMessageBytes": 65536, "maxInflightCommands": 4 }
}
```

`serverTime` lets the agent estimate its clock offset. Do not rely on wall clock agreement for `expiresAt`: compare against
`serverTime` from the same connection, or refuse conservatively.

### `command`

```json
{
    "v": 1,
    "type": "command",
    "id": "<uuid>",
    "kind": "processForceQuit",
    "args": { "pid": 4242, "started": "1700000000" },
    "issuedAt": "2026-01-01T00:00:00.000Z",
    "expiresAt": "2026-01-01T00:00:10.000Z",
    "timeoutMs": 30000,
    "attempt": 1
}
```

| `kind`             | `args`                                                                                                                                                                  | Capability                                              | `timeoutMs` |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------- | ----------- |
| `processForceQuit` | `{ pid, started }` as in the Task Manager snapshot                                                                                                                      | `processKill`                                           | 30 000      |
| `processAction`    | `{ pid, started, action: "quit" \| "forceQuit" \| "suspend" \| "resume" \| "setPriority", scope?: "process" \| "tree", priority?: "low" \| "belowNormal" \| "normal" }` | `processKill`                                           | 30 000      |
| `processDetails`   | `{ pid, started }` as in the Task Manager snapshot (no `canQuit` required)                                                                                              | `processRead` (read-only allowed; family `processRead`) | 15 000      |
| `workloadAction`   | `{ target, operation: "start" \| "stop" \| "restart" }`                                                                                                                 | `dockerControl` or `kubernetesControl` (by the target)  | 60 000      |
| `workloadLogs`     | `{ target, maxChars? }` (at most 12 000 characters)                                                                                                                     | `logRead`                                               | 30 000      |
| `selfUpdate`       | `{ channel?, version? }`, never a URL                                                                                                                                   | `updater`                                               | 900 000     |
| `runBenchmark`     | `{ runId, cases?, threads?, … }`, flat                                                                                                                                  | `benchmark`                                             | 180 000     |
| `cancelBenchmark`  | `{ runId }`                                                                                                                                                             | none (a live control channel is enough)                 | 15 000      |
| `cleanup`          | `{ dryRun, items[] }`                                                                                                                                                   | `cleanup`                                               | 300 000     |

The **Capability** column is the capability the server requires to be effective on the node before it admits the command and again
before it delivers a queued one (`capabilityForCommand`). `cancelBenchmark` has none: it only stops work the local policy allowed
to start, so the agent runs it without any capability (also in read-only mode) and the server sends it whenever the control channel
is connected. Every other kind keeps its gate.

`runBenchmark` and `cancelBenchmark` are queued only by the benchmark endpoints (`docs/spec/benchmark.md`) and `cleanup`
only by the cleanup endpoints (`docs/spec/cleanup.md`), which apply their own limits; the generic command endpoint refuses
them with `COMMAND_KIND_DEDICATED`. They are delivered over the control channel only: a node without a connected channel is
refused with `AGENT_OFFLINE`, the HTTP exchange never carries them. `selfUpdate` needs a connected agent as well (it is never
offered over the HTTP fallback) and is described in `docs/spec/enrollment.md`. There is **no exec, shell or arbitrary command
kind**, and `policy.remoteExec` must stay `false`.

The agent must:

- **Deduplicate by `id`.** The server delivers a command at most once per connection and redelivers (with `attempt + 1`) only
  commands that were never acknowledged. An agent that already knows the `id` must not execute it again; it re-sends its
  `ack` or `result` instead.
- **Refuse after `expiresAt`** with `result` / `expired` (or silently drop it). A command that expired while the agent was
  offline is never delivered by the server in the first place.
- **Re-check** its local policy, the read-only switch, the target and the freshness before executing, independent of what
  the server believes.
- Send `ack` (`accepted`, then `running`) promptly, and a `result` within `timeoutMs` after delivery.
- Handle at most `limits.maxInflightCommands` commands at the same time; the server never has more delivered but unfinished.

### `stored`

`{ "v": 1, "type": "stored", "commandId": "<uuid>", "state": "succeeded" | "failed" | ... }`. The result is persisted. Only after
`stored` may the agent forget a result. Results without `stored` go into `hello.resume.unconfirmed` after a reconnect.

### `pong`

`{ "v": 1, "type": "pong", "nonce": "...", "serverTime": "...", "resync": true }`; `nonce` and `resync` are optional.

### `error`

`{ "v": 1, "type": "error", "code": "<code>", "message": "...", "commandId": "<uuid, optional>" }`

| Code                 | Cause                                                                                 |
| -------------------- | ------------------------------------------------------------------------------------- |
| `invalidMessage`     | Not JSON, wrong shape, binary frame or unknown `type`. Three of them close with 4400. |
| `unsupportedVersion` | `v` is not 1. The connection is closed with 4426.                                     |
| `notReady`           | A message other than `hello` before `welcome`.                                        |
| `duplicateHello`     | A second `hello` on an established connection.                                        |
| `rateLimited`        | Reserved. Rate violations close the connection with 4429.                             |
| `unknownCommand`     | `ack` or `result` for an id this node does not own.                                   |
| `commandRejected`    | Reserved for a command the server cannot deliver.                                     |
| `internal`           | The server failed while processing the message. The agent may retry after a pause.    |

### `logSubscribe`

```json
{
    "v": 1,
    "type": "logSubscribe",
    "streamId": "<uuid>",
    "target": "workload.docker.012345abcdef",
    "tail": 50,
    "expiresAt": "2026-01-01T00:05:00.000Z",
    "limits": { "maxLinesPerSecond": 300, "maxBytesPerSecond": 131072, "maxChunkRecords": 200, "maxLineChars": 4096 }
}
```

Sent only to agents that listed `logStream.v1`. Starts a read-only stream of one workload of the inventory (`target` has the
shape of the `workloadLogs` target). See "Log streams" for what the agent has to do.

### `logEnd` (server)

`{ "v": 1, "type": "logEnd", "streamId": "<uuid>", "reason": "windowEnded" | "permissionRevoked" | "cancelled" | "credentialRevoked" | "serverShutdown" | "idle", "message": "optional" }`.
The agent must stop reading and sending for that stream at once. The same message answers a `logChunk` for a stream the
server does not hold (`cancelled`), so an agent that lost track of a stream is told to stop. A node that is offline gets
nothing, there is no connection to tell.

## Command lifecycle

States: `queued`, `sent`, `acked`, `running`, `succeeded`, `failed`, `expired`, `cancelled`.

```text
queued --deliver--> sent --ack(accepted)--> acked --ack(running)--> running --result--> succeeded | failed
   |                  |  \--disconnect--> queued (attempt + 1)           \--no result in timeoutMs--> failed (timeout)
   |                  \--- result (any time) --------------------------------------------------------^
   +--expiresAt passed--> expired            +--capability revoked while queued--> cancelled
```

- Everything is persisted in the table `monitor_command` before the first byte is sent. The database is the source of truth,
  so several backend instances can run side by side: a command is claimed by an atomic `queued` to `sent` update under a row
  lock, exactly once.
- `expiresAt = createdAt + max(10 s, 2 × the node refresh interval + 6 s)`. Expiry is evaluated on every dispatch, on a
  one second sweep and when a connection is established, so reconnecting never runs an expired command.
- `failed` with `failureCode`: `timeout`, `targetUnavailable`, `policyDenied`, `commandExpired`, `agentError`,
  `agentRestarted`, or a code the agent reported.
- A command is cancelled (`cancelled`, `failureCode` is the denial reason such as `readOnly` or `capabilityMissing`) when a current
  capability report no longer allows it before it reached the agent. Commands that already run keep running and their result is stored.
- Finished commands are kept for 7 days. Log excerpts are never persisted in the database: only their length is, the text
  lives in the existing short lived log cache.

### Deduplication

- **Per submission:** `POST .../commands` accepts an optional `requestId` (UUID). The pair (node, `requestId`) is unique;
  repeating it returns the same command, even when it already finished, and never creates a second one.
- **Per family:** only one active `processForceQuit`, and only one active workload command, per node, as in the original flow.
- **Per delivery:** the agent deduplicates by command `id`; the server keeps the first terminal result.
- **Across channels:** a command delivered over HTTP is never also sent over the socket and vice versa. The channel is recorded
  with the atomic delivery.

## HTTP fallback

Agents without a socket keep using `POST /api/monitor/ingest`:

- The response carries `task` (force quit) or `workloadCommand` from the same `monitor_command` table, in the original shape,
  and the agent answers in `tasks.result` / `workloadControl.result` of its next sample.
- When a socket is connected, a queued command is left to the socket for 2.5 seconds. If the socket did not take it by then,
  the next ingest of the node may hand it out over HTTP (the delivery stays atomic, so it cannot run twice).
- `GET /tasks` and `GET /workload-actions` keep their shape and project the new states onto the old vocabulary
  (`queued`, `sent`, `done`, `stopped`, `failed`, `unavailable`, `expired`, `unknown`). `cancelled` maps to `unavailable`.

## Capabilities

The capability report is defined in `docs/spec/contracts.md` and arrives in `hello`, `capabilities` and `MonitorSample.capabilities`. In a sample it is the `capabilities` section: the section metadata (`tier`, `status`, `collectedAt`, `partial`, `intervalMs`) is read and not stored, and a report whose `status` is not `ok` leaves the stored report unchanged.

- The server **recomputes** `effective` from `policy`, `engines` and `readOnly` and never trusts the reported `effective` alone.
- `logRead` is not a write capability and stays allowed in read-only mode.
- A node has one of four capability states: `current`, `stale` (the last evidence is older than three hourly report
  intervals, 3 h), `legacy` (never reported, but a fresh Task Manager or workload snapshot exists, today's behavior) and
  `unknown`.
- Refusal reasons: `unknown`, `stale`, `readOnly`, `capabilityMissing`, `engineUnavailable`, `engineDenied`, `engineUnknown`,
  `notSupported`.
- The UI enables a control only from `effective`. `shared/src/monitor-capabilities.ts` exports `capabilityGate()`, which hides
  controls the host never offers (`capabilityMissing`, `notSupported`) and disables the rest with an explanation.

## Log streams

A log stream is a short lived, read-only view of the output of one workload. It is **not** a shell: there is no input
direction, no command and no way to choose anything but an inventory `target`.

### Flow

1. The browser opens `GET /api/monitor/nodes/:id/logs/stream?target=<target>` (server-sent events, see below).
2. The server checks the account owns the node, the capability `logRead` is effective (same gate as `workloadLogs`, so it
   stays allowed in read-only mode), the agent is connected here and listed `logStream.v1`, the target is in the inventory,
   and the limits have room. Then it sends `logSubscribe` to the agent and answers the browser with the first event.
3. The agent reads `tail` history lines (at most 200), then follows the source, and sends `logChunk` messages.
4. The server merges, limits and numbers the lines and forwards them as events.
5. The stream ends at `expiresAt`, on revocation, when the node goes offline, when the agent ends it, or when the browser
   cancels it. The agent is told with `logEnd` (except when it is gone).

### What the agent must do

- Read only `target`. The policy `logRead` and the engine are checked locally again; if the agent may not read it, it
  answers `logEnd` / `denied`, if the target is gone `sourceGone`, if the engine cannot stream `unsupported`.
- Send each source in timestamp order and flush at least every 250 ms, because the server merges sources over a window of
  250 ms. A line that arrives after a later line of another source was already released is skipped and counted as `late`.
- Stay below `limits`. When the agent skips lines locally, it reports the count in `dropped` of the next chunk.
- Put one line into one record without a trailing newline. `source` names the container, pod or process (at most 64
  characters). `timestamp` is the time the runtime logged the line, in UTC. `seq` is an optional counter per source that
  breaks ties between equal timestamps. The server cuts lines longer than `limits.maxLineChars`.
- Batch. Chunks count toward the inbound rate of the connection (burst of 60, then 20 messages per second): at the largest
  line rate of 300 lines per second send a chunk every 100 to 250 ms, not a message per line.
- Stop at `expiresAt` or at the first `logEnd` of the server even if no message arrived, and stop when the local policy
  withdraws `logRead` (send a fresh `capabilities` message; the server closes the stream on its own as soon as it stores it).

### Browser endpoint

`GET /api/monitor/nodes/:id/logs/stream` needs the session like every other endpoint and answers `text/event-stream`.

| Query           | Meaning                                                                                   |
| --------------- | ----------------------------------------------------------------------------------------- |
| `target`        | Workload to stream. Required unless `streamId` is given.                                  |
| `streamId`      | Resume a held stream instead of opening a new one.                                        |
| `windowSeconds` | How long the stream stays open, 1 to 900 (default 300). The server policy may allow less. |
| `tail`          | History lines to start with, 0 to 200 (default 50).                                       |

`Last-Event-ID` (a header the browser's `EventSource` sends by itself) carries the sequence of the last event the browser
saw, together with `streamId`. `DELETE /api/monitor/nodes/:id/logs/streams/:streamId` ends a stream at once (`204`).

Every event has an `id` that equals the `sequence` in its data, one gap free counter per stream shared by lines and
markers. Events:

| `event`     | `data`                                                                                                                                 |
| ----------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `open`      | `{ streamId, nodeId, target, startedAt, windowEndsAt, sequence, resumed, retryMs, limits }`, always first. `retry:` carries `retryMs`. |
| `log`       | `{ sequence, source, timestamp, text, stream?, truncated? }`                                                                           |
| `dropped`   | `{ sequence, count, reason, source? }`, a marker for `count` lines that never reached the browser                                      |
| `end`       | `{ sequence, reason, reconnect, message? }`, always last                                                                               |
| `keepalive` | `{}` every 15 seconds without another event, so proxies keep the connection                                                            |

Marker reasons: `rateLimit` (lines per second of the stream), `byteLimit` (bytes per second), `accountLimit` (budget shared
by all streams of the account), `overflow` (the merge window was full), `late` (arrived too late to be placed in order),
`agent` (the agent skipped them itself), `resumeGap` (the replay buffer no longer holds them after a reconnect). A flood
therefore never disappears silently: `delivered lines + sum of marker counts` equals the lines the agent sent.

End reasons: `windowEnded`, `permissionRevoked` (also when the node was moved to another account or its report went stale),
`credentialRevoked` (node deleted), `nodeOffline`, `cancelled`, `idle` (no browser for 30 seconds, or no lines for the
configured idle time), `serverShutdown`, `sourceGone`, `finished`, `denied`, `unsupported`, `error` (these five come from
the agent) and `slowConsumer`. `reconnect` is `true` only for `slowConsumer`: this browser read too slowly (more than 1 MiB
unwritten) and was cut off, the stream goes on and can be resumed. With `false` the stream is over: close the
`EventSource`. A new stream may be opened later, for example after `nodeOffline`.

### Resume and reconnect

The server keeps the last 1 000 events (at most 512 KiB) of every stream. A reconnect with `streamId` and `Last-Event-ID`
gets the missed events, preceded by one `dropped` marker with `reason: "resumeGap"` for those that are gone. A stream
without browser stays resumable for 30 seconds; a closed stream stays for the same time so a late browser still learns why
it ended. After that the answer is `410` / `LOG_STREAM_GONE`. At most three browsers can watch one stream.

### Permission, revocation and isolation

- The permission is re-checked every 2 seconds and immediately when the agent stores a new capability report. Withdrawing
  `logRead`, deleting the node, moving it to another account or letting its report go stale closes the stream. Lines still
  waiting in the merge window are discarded in that case, never delivered after the permission is gone.
- A stream belongs to one account and one node. Another account gets `404` for the node and `410` for the stream, cannot
  cancel it, and an agent cannot feed a stream of another connection (it is answered with `logEnd` / `cancelled`).
- Streams live in memory of the process that holds the agent connection and are tied to that connection. Nothing is written
  to the database and no line is kept longer than the replay buffer.

### Limits

| Limit                        | Default                                                              | Environment                               |
| ---------------------------- | -------------------------------------------------------------------- | ----------------------------------------- |
| Window                       | 300 s, at most 900 s                                                 | `NODESTATS_LOG_STREAM_MAX_WINDOW_SECONDS` |
| Open streams per account     | 4                                                                    | `NODESTATS_LOG_STREAM_PER_ACCOUNT`        |
| Open streams per node        | 2                                                                    |                                           |
| Browsers per stream          | 3                                                                    |                                           |
| Lines per second and stream  | 300, burst 600                                                       | `NODESTATS_LOG_STREAM_LINES_PER_SECOND`   |
| Bytes per second and stream  | 131 072, burst 262 144                                               | `NODESTATS_LOG_STREAM_BYTES_PER_SECOND`   |
| Lines per second and account | 4 streams worth: 1 200, burst 2 400 (follows the two settings above) |                                           |
| Line length                  | 4 096 characters, longer lines are cut and flagged `truncated`       |                                           |
| Merge window                 | 250 ms, 2 000 held lines                                             |                                           |
| Streams per process          | 500                                                                  |                                           |

Refusals: `409` `LOG_STREAM_UNSUPPORTED` (the agent does not implement `logStream.v1`, update it), `429`
`LOG_STREAM_LIMIT` (account, node, stream or process limit), `410` `LOG_STREAM_GONE`, and the capability and target codes
of the table below (`CAPABILITY_*`, `ENGINE_*`, `AGENT_OFFLINE`, `TARGET_UNAVAILABLE`).

## HTTP API for accounts

All endpoints require a session and only see the nodes of that account; a foreign node or command is a plain `404`.

| Method and path                                        | Purpose                                                                      |
| ------------------------------------------------------ | ---------------------------------------------------------------------------- |
| `POST /api/monitor/nodes/:id/commands`                 | Submit a command `{ kind, args, requestId? }`. Returns the command status.   |
| `GET /api/monitor/nodes/:id/commands/:cid`             | Read the status of one command (`state`, timestamps, `failureCode`).         |
| `GET /api/monitor/nodes/:id/control`                   | `{ connected, capabilities }`: presence and the capability view of the node. |
| `GET /api/monitor/nodes/:id/logs/stream`               | Server-sent events of one workload log stream, see "Log streams".            |
| `DELETE /api/monitor/nodes/:id/logs/streams/:streamId` | End a log stream at once.                                                    |

The original endpoints (`POST /tasks/force-quit`, `GET /tasks`, `GET /workload-actions`, `POST /workload-actions`) keep their
contract and now use the same command table. `POST /api/monitor/nodes/:id/tasks/action` submits a `processAction` command
for an agent connected with `processAction.v1` (returning `409` `PROCESS_ACTION_UNSUPPORTED` otherwise).
`POST /api/monitor/nodes/:id/tasks/details` submits an on-demand `processDetails` command in its own `processRead` command
family for an agent connected with `processDetails.v1` (returning `409` `PROCESS_DETAILS_UNSUPPORTED` otherwise), and
`GET /api/monitor/nodes/:id/tasks/details/:commandId` reads its status and validated `details` payload.
`GET /api/monitor/nodes/:id/tasks` includes optional `processActionSupported: boolean` and
`processDetailsSupported: boolean` reflecting whether the connected agent advertised `processAction.v1` and
`processDetails.v1`.
`GET /api/monitor/nodes/:id/startup-items/control` reports whether the connected agent advertised `startupItemAction.v1`,
`POST /api/monitor/nodes/:id/startup-items/action` submits a `startupItemAction` command gated by `serviceControl`
(returning `409` `STARTUP_ITEM_ACTION_UNSUPPORTED` when unsupported), and
`GET /api/monitor/nodes/:id/startup-items/actions/:commandId` returns the command status and typed `result` containing the
post-action observed `{ enabled, running, pid }` state.

Refusals carry a stable `code` next to the `message`:

| Status | `code`                                                                           | Meaning                                                                |
| ------ | -------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| 403    | `CAPABILITY_READ_ONLY`, `CAPABILITY_MISSING`, `ENGINE_DENIED`, `NOT_SUPPORTED`   | The host does not allow the action                                     |
| 409    | `CAPABILITY_UNKNOWN`, `CAPABILITY_STALE`, `ENGINE_UNAVAILABLE`, `ENGINE_UNKNOWN` | The state of the host is unknown or temporarily unusable               |
| 409    | `AGENT_OFFLINE`, `TARGET_UNAVAILABLE`, `COMMAND_IN_PROGRESS`                     | Offline host, vanished target, another command of the family           |
| 422    | `COMMAND_KIND_DEDICATED`                                                         | `runBenchmark`, `cancelBenchmark` or `cleanup` on the generic endpoint |
| 429    | `RATE_LIMITED`                                                                   | More than 8 active commands on the node                                |
| 409    | `LOG_STREAM_UNSUPPORTED`                                                         | The agent does not implement `logStream.v1`                            |
| 429    | `LOG_STREAM_LIMIT`                                                               | Too many log streams or browsers (account, node or stream)             |
| 410    | `LOG_STREAM_GONE`                                                                | The stream to resume ended long ago or never existed                   |

## Limits and abuse protection

| Limit                                   | Value                                    |
| --------------------------------------- | ---------------------------------------- |
| Frame size                              | 65 536 bytes                             |
| Inbound rate per connection             | burst of 60, then 20 messages per second |
| Unprocessed inbound messages            | 64                                       |
| Outbound buffer                         | 256 KiB, then close 4430                 |
| Connection attempts per credential      | 20 per 10 seconds                        |
| Connections per process                 | 2 000, at most 100 handshakes in flight  |
| Delivered but unfinished per connection | 4 (`welcome.limits.maxInflightCommands`) |
| Active commands per node                | 8                                        |
| `resume` lists                          | 16 in-flight ids, 64 unconfirmed ids     |
| Protocol violations per connection      | 3, then close 4400                       |
| Log excerpt                             | 12 000 characters                        |
| Log stream chunk                        | 200 records, one frame                   |

A background maintenance pass every 20 seconds re-validates the credential of every live connection (rotation or deletion
closes it with 4401) and refreshes the presence stamp that `GET .../control` reports as `connected`.

## Deployment notes

- **Reverse proxies and Cloudflare:** the endpoint needs WebSocket upgrades (`Upgrade` and `Connection` headers) and an idle
  timeout above the 20 second heartbeat interval; the development nginx (`proxy/nginx.conf`, port 8083)
  forwards the upgrade for this path only and allows an hour of idle time. Intermediaries such as Cloudflare may close silent
  connections, which the 20 second heartbeat prevents.
- **Multiple instances:** a connection lives on one instance. Commands submitted on another instance reach the agent within
  one sweep (about one second) because the database, not memory, holds the queue. Log streams are held in memory next to the
  connection, so `GET .../logs/stream` has to reach the instance that holds the agent connection: use a single instance or
  route that path by node. Another instance answers `409` / `AGENT_OFFLINE`, never a wrong stream.
- **Server-sent events:** the endpoint sets `X-Accel-Buffering: no` and sends a keep alive every 15 seconds. A proxy in front
  must not buffer responses of `text/event-stream` and needs an idle timeout above 15 seconds.
- **Socket.IO:** the gateway listens on the HTTP server `upgrade` event for exactly `/api/monitor/control`. If a Socket.IO
  or other WebSocket gateway is added later, it must not destroy upgrades for foreign paths (engine.io does so by default;
  set `destroyUpgrade: false`), otherwise this endpoint is cut off.

## Agent implementation checklist

1. Connect with the node credential, offering `nodestats.control.v1`; send `hello` with capabilities and `resume` immediately.
2. Persist the ids of commands in progress and of results without `stored`; list them in `resume` after every reconnect.
3. Heartbeat every `heartbeatIntervalMs`; resend capabilities on `resync` and at least hourly.
4. Deduplicate by `id`, refuse after `expiresAt`, re-check local policy, `ack` early, answer with exactly one `result` and wait
   for `stored`.
5. Reconnect with exponential backoff and jitter; honor 4401 and 4426; keep the HTTP ingest path working as a fallback.
6. To support log streams, list `logStream.v1` in `hello.features`, answer `logSubscribe` with `logChunk` batches that stay below
   `limits`, report locally skipped lines in `dropped`, end with `logEnd` when the source is gone or denied, and stop at
   `expiresAt` or at the server `logEnd`. Never stream anything but the requested inventory `target`.
