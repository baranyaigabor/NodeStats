# Light feed for the tray and the quick panel

This document specifies the account feed that keeps the quick panel and the tray indicator current without polling
(section 1.2). The wire contract and the client reducer live in `shared/src/monitor-summary-feed.ts`. The server is in
`backend/src/monitor/summary-feed/`, the desktop consumer in `frontend/src/components/desktop/summary-feed-*.ts` and
`panel-summary.ts`.

## Decision

The feed is Server-Sent Events over `GET /api/monitor/summary-feed`, not a WebSocket and not a long poll.

- It is one direction. The panel never sends anything, so there is no message protocol to validate on the way in.
- It is plain HTTP. The same session cookie or bearer token, the same CORS and origin rules and the same reverse proxy
  apply as for every other endpoint. A WebSocket would need its own authentication and origin handling.
- A refusal is an ordinary status code (`401`, `404`, `429`, `503`) and the existing summary API stays the fallback.

The summary API `GET /monitor/tree?summary=1` remains the first load and the fallback. The feed is an optimisation that
can be absent, refused or interrupted at any time without the panel noticing anything but a slower update.

## Request

```
GET /api/monitor/summary-feed?metrics=cpu,gpu,memory,network&workloads=false
```

| Query       | Meaning                                                                                                                    |
| ----------- | -------------------------------------------------------------------------------------------------------------------------- |
| `metrics`   | Comma separated groups out of `cpu`, `gpu`, `memory`, `network`, `power`, `temperature`, `storage`, `system`. Default all. |
| `workloads` | `true` to include the workload inventory of each node. Default `false`.                                                    |

Unselected groups are left out of every node. Identity, state, timestamps and capabilities are always present. The panel
selects utilization always, the extra groups it shows, `storage` for the disk rule, `network` for the transfer rules and
workloads only when the restart rule is on (`panelFeedSelection`).

Responses: `200` event stream, `400` invalid query, `401` no session, `429` the account already has four streams open,
`503` the process is at its stream limit. Nothing is written before a refusal, so the body is the normal JSON error.

## Frames

Every frame is a JSON object with `v: 1`, validated by `summaryFeedEventSchema`. The SSE event name is the frame `type`
and the SSE id is the sequence. The first line of a stream is `retry: 3000`.

| Frame      | Fields                                             | Meaning                                                           |
| ---------- | -------------------------------------------------- | ----------------------------------------------------------------- |
| `snapshot` | `seq` 0, `at`, `nodes`, `alerts`                   | The complete state. Replaces everything the client knows.         |
| `change`   | `seq`, `at`, optional `nodes`, `removed`, `alerts` | Nodes that changed, ids of removed nodes, the new list of alerts. |
| `end`      | `at`, `reason`                                     | The server closes the stream. The client reconnects.              |

A node is the summary node plus `state`: `live`, `offline` or `paired` (never reported). The server derives it with the rule
the dashboard uses (`summaryFeedNodeState`), so a node that falls silent produces a `change` without any report arriving.
`alerts` lists the incidents that are firing as `{ nodeId, rule }`, at most 200. Nodes are limited to 500 per frame.

Comment lines (`: keepalive`) are sent every 15 seconds on an idle stream.

### Sequence and resynchronisation

The sequence is per connection. A `change` must carry exactly the previous sequence plus one. The client reducer
(`applySummaryFeedEvent`) answers any other number with `resync`, and the client then drops its mirror, cancels the stream
and reconnects after 500 ms to receive a fresh snapshot. A change that arrives before a snapshot is treated the same way.
There is no resume: the stream does not replay, because a snapshot is cheap and always correct.

### End reasons

| Reason        | Cause                                              | Client                                                                                    |
| ------------- | -------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| `lifetime`    | The stream reached five minutes.                   | Reconnects at once.                                                                       |
| `expired`     | The session ends before the lifetime does.         | Reconnects after 500 ms. A dead session is answered with `401` and the client waits 60 s. |
| `shutdown`    | The server is stopping.                            | Reconnects after 500 ms.                                                                  |
| `overflow`    | The client did not read for 10 s.                  | Reconnects with backoff.                                                                  |
| `unavailable` | The account could not be read five times in a row. | Reconnects with backoff.                                                                  |

The five minute lifetime bounds how long a revoked session or a deleted account can keep receiving data.

## Server

- `SummaryFeedHub` runs one read loop per account while that account has at least one stream. The loop reads
  `MonitorService.tree(account, true)` and `AlertOverviewService.firing(account)` every 2 seconds and hands the reading to
  every stream of the account. An account with no stream costs nothing.
- Every query is bound to the account of the session, so a stream can only ever contain that account's nodes and alerts.
  Two accounts never share a reading.
- `FeedProjection` keeps what one client was told. A `change` is the difference between the new reading and what was sent
  to this client, so a reading that was skipped for a slow client loses nothing.
- Limits: 4 streams per account, 500 per process, 500 nodes and 200 alerts per frame. A write that the socket refuses marks
  the stream as blocked, further readings are not queued, and a stream that stays blocked for 10 seconds ends with
  `overflow`. Memory per stream is therefore one copy of the last sent state.
- The first reading is shared when it is younger than one second, so a reconnect storm after a restart costs one query per
  account and not one per stream.

## Desktop consumer

`createSummaryFeedClient` owns the stream:

- It connects with `apiStreamFetch` (the same session handling as `apiFetch` but without the fifteen second request
  timeout), parses the stream with `createSseParser` (bounded to 4 MiB of unfinished text) and validates every frame.
- `read()` returns the mirror only while the feed is `live`. In every other state (`connecting`, `waiting`, `stopped`) it
  returns nothing and the panel polls.
- A stream that delivers no bytes for 45 seconds (three missed keepalives) is aborted and reopened.
- Retries: 1 s doubling to 30 s with jitter after a failure and after `overflow` or `unavailable`; the delay resets with
  the next snapshot. `401` and `403` wait 60 s, `404`, `405` and `501` (an older server, or a proxy that does not stream)
  wait 10 minutes, `429` and `503` honour `Retry-After`.

`createPanelSummary` chooses the source per read. While the feed is live the panel reads the mirror and makes no request
at all. Otherwise it polls `GET /monitor/tree?summary=1` as before and reads `GET /monitor/alerts/overview?events=1` at
most every 30 seconds for the firing incidents. A frame wakes the existing refresh of the panel, so the tray, the panel
and the alert evaluators see a change within about two seconds of the server noticing it.

### Idle behaviour

The WP8 behaviour is unchanged. The panel makes no detail request (`/live`, `/tasks`, `/workload-actions`) while it is
closed, and the details of a node are still fetched only for the node the user opens. The feed carries the summary only.
With the feed live, the refresh timers of the panel read the local mirror instead of the network.

### Active alerts

The red dot of the tray and the alert marks of the cards come from two sources that are merged and de-duplicated:

1. the local alert history of this window (`createLocalActiveAlerts`), and
2. the firing incidents of the account (`createServerActiveAlerts`), from the feed or the overview. Account wide rules
   without a node are skipped, and an alert of the paired copy of this machine is shown on the local entry.

Delivery to notification channels is unaffected: one source delivers each incident, as the delivery source table in
`docs/spec/alerts.md` defines. The feed only shows state.

## Operations

- Reverse proxies must not buffer the stream. The server sends `Cache-Control: no-store, no-transform` and
  `X-Accel-Buffering: no`. A proxy that buffers makes the client see no bytes, abort after 45 seconds and fall back to
  polling, so the panel keeps working. Check the streaming behaviour of each deployment with the manual steps below.
- Every stream holds one HTTP connection and one entry in the hub. The per account and per process limits are constants
  in `summary-feed.constants.ts`.

## Verification

- `backend/test/summary-feed.test.mjs`: projection, backpressure, frame format, hub limits and isolation, expiry.
- `backend/test/integration/summary-feed.mjs`: a real HTTP server, the real services and a native PostgreSQL. Two accounts,
  changes, removals and firing alerts, reconnect with a fresh snapshot, limits and no reads while nobody listens.
- `frontend/test/summary-feed.test.mjs`: parser, reconnect, resynchronisation, stale stream, refusals and two accounts with
  a fake feed server and a fake clock. `frontend/test/panel-summary.test.mjs`: selection, source choice, alert merging and a
  panel read that makes no request while the feed is live.

Manual: sign in on the desktop app, open the panel and watch the network log of the workspace window. After the first
snapshot there is one open `summary-feed` request and no `/tree` request. Turn the network off for a minute and the panel
keeps showing the last nodes, then recovers with a fresh snapshot. Snooze and resume still work. Stop the backend feed route
(for example with an older server) and the panel returns to polling.
