# Log viewer

The log viewer is the browser side of the read-only log stream (spec 4.3). It follows the log of one container or
pod as it is written, in the detail of a selected workload. The wire protocol is documented in
`docs/spec/control-protocol.md` ("Log streams"), the schemas are in `shared/src/monitor-log-stream.ts`. The viewer
lives in `frontend/src/components/monitor/logs/` and touches no other screen.

## Where it appears

The panel is registered with the panel registry (`docs/spec/frontend-panels.md`) in the `workload` placement:

| Field                | Value                                                                          |
| -------------------- | ------------------------------------------------------------------------------ |
| `id`                 | `workload-logs`                                                                |
| `group`, `order`     | `system`, `90`                                                                 |
| `sectionNames`       | `['capabilities']`                                                             |
| `requiresCapability` | `logRead`                                                                      |
| registration         | one line in `sections/panels.ts`: `export * as logs from '../logs/logs-panel'` |

The registry mounts a panel only once a declared section has data. Every agent that speaks the control channel
reports `capabilities`, so the panel appears as soon as the host is known, and the stream itself says whether the
agent can serve the log. The capability gate of the registry decides the rest: a host that explicitly lacks
`logRead` for a reason the host never offers (`capabilityMissing`, `notSupported`) does not show the panel, every other
denial shows "Permission missing" with the reason, and a host that never reported its capabilities keeps the panel.
The local desktop node has no section API and no log stream, so it shows no panel.

`resolveLogTarget` (`log-target.ts`) turns the selected workload into one of three outcomes:

- **ready**: a container or pod whose id matches `WorkloadTargetSchema` streams its own log.
- **choose**: a group (Compose project, service, runtime, namespace, cluster) offers its readable members, at most
  50, in a picker. Nothing streams until a member is chosen.
- **unavailable**: a virtual machine, a group without readable members or a workload without a log says why.

The viewer is keyed by account, node and workload. Another account, node or workload gets a fresh viewer, and the
stream of the previous one is cancelled when its component unmounts.

## Stream session

`log-stream-session.ts` is a small state machine without React. It opens `GET /api/monitor/nodes/:id/logs/stream`
with `fetch` and reads the response body, so cookies and the native bearer token work like for every other call
(`EventSource` could do neither).

| Situation       | Behavior                                                                                                                                  |
| --------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| Start           | `?target=…&windowSeconds=60\|300\|900`. The view is cleared first. Default window 300 s.                                                  |
| `open` event    | Status `live` with the `streamId` and the end of the window. A `resumed` open says so in the badge.                                       |
| Connection lost | Status `reconnecting`. The viewer asks for `?streamId=…` with `Last-Event-ID`; events up to that id are skipped.                          |
| Backoff         | `retryMs` from the server times 2 to the attempt, capped at 30 s, with 0.8 to 1.2 jitter, at most 6 attempts in a row and 100 per stream. |
| Silence         | No event, not even `keepalive`, for 45 s counts as a lost connection.                                                                     |
| `410` on resume | The server no longer holds the stream: ended with "The stream is no longer available".                                                    |
| 5xx, 408, 425   | Transient, retried with the same backoff. Every other refusal ends the attempt and shows its `code`.                                      |
| Window          | The viewer also checks the end of the window locally, so a missed `end` event cannot leave it "live".                                     |
| Stop, unmount   | The request is aborted and `DELETE …/logs/streams/:streamId` (`keepalive`) ends the stream on the server.                                 |

Events are deduplicated by `sequence`. A reconnect therefore never doubles a line, and the gap free sequence of the
server makes a lost line visible: a `resumeGap` skipped marker stands for lines the server could not replay.

## Buffers and limits

Everything the viewer holds is bounded (`log-limits.ts`).

| Limit                     | Value  | What happens at the limit                                                                |
| ------------------------- | ------ | ---------------------------------------------------------------------------------------- |
| Lines kept                | 5000   | The oldest entry leaves. The counter shows "N older removed".                            |
| Lines held while paused   | 2000   | Further lines are counted and come back as one `pauseBuffer` skipped marker on resume.   |
| Characters shown per line | 4096   | The line is cut, marked with an ellipsis, and exports as cut.                            |
| Sources in the filter     | 32     | The picker lists the first 32 sources it saw.                                            |
| Pending event text        | 1 MiB  | An event without a terminator that grows beyond it ends the attempt as a protocol error. |
| Render rate               | 100 ms | Lines are applied in batches, so a fast stream costs one render per interval.            |

The list is virtual: a fixed row height (20 px), only the rows near the viewport (plus 12 spare) exist in the page,
and the scroll height is the row count times the row height. `aria-rowcount` carries the real count.

Text is sanitized before it is stored: ANSI escape sequences, control characters and bidirectional override
characters are removed, the rest is rendered as text, never as markup. Log lines are never written to the console,
to storage or to the URL.

## Skipped lines

Lines that did not arrive are shown where they would have been, as a marker row, `42 lines skipped · the log was
faster than the line limit`. The reason is one of the `dropped` reasons of the protocol plus the local
`pauseBuffer`:

| Reason         | Wording                                |
| -------------- | -------------------------------------- |
| `rateLimit`    | the log was faster than the line limit |
| `byteLimit`    | the byte limit was reached             |
| `accountLimit` | the limit of your account was reached  |
| `overflow`     | the server buffer overflowed           |
| `late`         | they arrived too late to be ordered    |
| `agent`        | the agent skipped them                 |
| `resumeGap`    | they were lost while reconnecting      |
| `pauseBuffer`  | the paused view was full               |

The counters under the toolbar keep the numbers apart: lines, shown (when a filter is active), skipped, older
removed and, while paused, how many new lines wait. Zero is shown as zero, never as a missing value.

## Filter

The filter has a text mode (substring) and a pattern mode, both case insensitive until "Match case" is on, and a
source picker once more than one source was seen. A skipped marker stays visible unless the source filter excludes
its source.

Patterns do not run on the JavaScript regular expression engine, which can take exponential time on a pattern such
as `(a+)+$`. `safe-regex.ts` compiles a subset to a small program and runs it as a Pike virtual machine whose cost
is proportional to the line length times the program length, whatever the pattern:

- Supported: literals, `.`, classes and the escapes `\d \D \w \W \s \S \b \B \t \n \r \f \v`, `\xHH`, `\uHHHH`, `^`, `$`,
  groups (capturing and `(?:…)`), alternation and the quantifiers `* + ?`, `{n}`, `{n,}`, `{n,m}` (lazy forms behave
  like greedy ones because only "does it match" matters).
- Rejected with a message and a position: back references, look ahead and look behind, named groups, `\p{…}`, `\k`,
  `\c`, repeats above 100, nesting deeper than 16, a pattern longer than 200 characters and a program above 400
  instructions.
- A refused pattern keeps the previous filter in effect and says why under the field.
- The filter judges lines in slices of at most 8 ms, so a large buffer never blocks the page.

Because the engine cannot blow up, classically catastrophic patterns are accepted: they answer in linear time.

## Notices

An ended or refused stream is explained in a notice above the list, and the lines stay.

| Cause                                                      | Message                                                                                                           |
| ---------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `windowEnded`                                              | The log window ended. Start a new window to keep following the log.                                               |
| `permissionRevoked`                                        | Log access was revoked (alert).                                                                                   |
| `credentialRevoked`                                        | The host credentials were revoked (alert, no restart offered).                                                    |
| `nodeOffline`                                              | The agent went offline.                                                                                           |
| `finished`, `sourceGone`, `denied`, `unsupported`, `error` | The log ended, the source disappeared, the agent may not read it, cannot stream this workload, could not read it. |
| `cancelled`, `serverShutdown`, `idle`, `slowConsumer`      | Closed elsewhere, server restarting, quiet period, connection too slow.                                           |
| HTTP `409 AGENT_OFFLINE`                                   | The agent is offline.                                                                                             |
| HTTP `409 LOG_STREAM_UNSUPPORTED`                          | The agent is too old for live logs.                                                                               |
| HTTP `409 TARGET_UNAVAILABLE`                              | This workload cannot be streamed.                                                                                 |
| HTTP `429 LOG_STREAM_LIMIT`                                | Too many log streams are open.                                                                                    |
| HTTP `403 CAPABILITY_*`, `NOT_SUPPORTED`                   | Log access is not available, with the reason (missing, read only, stale, unknown).                                |
| HTTP `401`                                                 | Your session ended.                                                                                               |

## Copy and export

"Copy" and "Export" take exactly the lines that are visible with the current filter, one per line as
`<time> [<source>] <text>`, and skipped markers as their text. Export downloads `logs-<workload>-<yyyymmdd-hhmmss>.txt`
with a file name reduced to safe characters. At most 5000 lines can be exported, the size of the buffer.

## Command palette

While the panel is mounted it registers one provider (`logs:<nodeId>:<target>`) with one entry, "Open logs", badge
"Live log". Running it scrolls the viewer into view and starts a stream if none is running. The entry exists only
for the signed-in account and only while the panel is on screen, so it can never point at a log the host does not
offer. The existing "Show logs for …" entry of the workspace palette keeps opening the recent excerpt of the
workload actions.

## Account isolation

The endpoint authenticates with the session and checks node ownership on the server, so another account receives
`404` for a node it does not own and never a stream. In the browser the viewer state lives in a controller owned by
the component, which is keyed by the account id: a different account never sees the buffer of the previous one.

## Tests

- `frontend/test/log-regex.test.mjs`: the safe engine, rejected constructs, linear time on catastrophic patterns.
- `frontend/test/log-viewer-core.test.mjs`: sanitizing, level detection, bounded list, buffer eviction, pause and
  resume, filter modes and slicing, wording, export, virtual window.
- `frontend/test/log-stream-session.test.mjs`: framing, open, resume with `Last-Event-ID`, deduplication, backoff,
  silence watchdog, window end, refusals, controller flow with a fake clock and transport.
- `frontend/test/log-viewer-ui.test.mjs`: target resolution, view model, palette entry, registry declaration and
  gating, rendered markup of the idle, live, ended, refused and paused states.
- The browser flow (Chromium and WebKit) runs the real Next.js frontend against the real log stream endpoint
  (`LogsController`, `LogStreamManager`, PostgreSQL) with a fake agent (`ControlTestClient`) on the real control
  WebSocket. It covers start and stop, lines and levels, source labels, filter and refused patterns, pause, follow,
  the virtual list, copy and export, the skipped marker of an oversized flow, the cut connection with resume, the
  palette entry, the window end, a revoked permission, an offline and an old agent, an unavailable target, two
  accounts and the release of the stream when the page is left.
