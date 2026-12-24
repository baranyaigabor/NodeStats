# App upgrade: no lost data, process alerts, causes and trusted cleanup

Status: ready to hand out, 2026-12-24. The owner approved part B (process alerts) and Q5 on 2026-12-24. For the other
[decisions](#decisions) workers follow the recommendation unless the owner changes it here.

Sister plan: [`taskmanager_upgrade.md`](taskmanager_upgrade.md). Feature C reads the process history that its package TM6 builds.

## Goal

| Part | Feature                      | Result for the user                                                                         |
| ---- | ---------------------------- | ------------------------------------------------------------------------------------------- |
| A    | Buffer in the agent          | When the server or the network is down, the charts have no hole afterwards.                 |
| B    | Process alerts               | "postgres stopped on web-1", "node uses more than 90% CPU for 10 minutes".                  |
| C    | Likely cause in alerts       | "CPU 97%" also says which processes were on top and what changed shortly before.            |
| D    | Smart cleanup, phases 4 to 6 | Pinned objects cannot be removed, related objects go together, and it learns from mistakes. |

The four parts are independent, except that C needs TM6.

---

## A. Buffer in the agent

### Today

The loop in `run()` (`client/src/main.rs`) takes a sample, sends it and, when that fails, takes the next one. Samples taken during
an outage are gone. The server is almost ready for late data: `ingest` accepts samples up to 24 hours old, stores them without
moving `sample_at` backwards, and the rollup merges late samples into existing minute buckets.

### Traps found in the code

1. **Double counting.** `ON CONFLICT DO NOTHING` only protects while the raw sample still exists, which is up to 60 minutes.
   Later it lives in a minute bucket, and sending it again adds it a second time. A replay needs a receipt.
2. **A 4xx ends the agent.** The normal path returns an error for every 4xx other than 429. The backfill path must never do that.
3. **Order with fast nodes.** Under one second refresh, `lastHistoryWrite` drops every sample older than the newest one.
4. **The rate limit** of `POST /api/monitor/samples` is per node. A replay through it would block the live samples.
5. **Side effects.** Replayed data must not change `last_seen`, trigger alerts, deliver commands or replace sections.
6. **The energy report** follows a cursor that is already past the outage. It will not count late samples by itself.

### Design

**Agent** (`client/src/backlog.rs`, new):

- A failed send with a transport error, 429 or 5xx puts the sample into the backlog, at most one every 10 seconds. The charts show minute
  averages after an hour anyway.
- Stored: `at` and `metrics` only. No tasks, commands, workload control or sections.
- If the connection broke **after** the body was sent, it is unknown whether the server has the sample. It is dropped, not
  buffered: one missing sample is better than one counted twice.
- Files: append-only gzip segments with a random id in `<state dir>/backlog/`, mode 0600, one segment per 5 minutes. A damaged end
  of a segment is cut off, a damaged segment is deleted with a log line.
- Limits: 24 hours and 64 MB, oldest first out. Configurable as `[backlog] enabled, max_mb` and visible in the agent settings.
  Writing stops when the disk has less than 500 MB free. A write error never disturbs live reporting.
- Sending starts when a live sample succeeded. Newest segment first, one request every 2 seconds, and it backs off on any error.
  Live samples always have priority.
- The backlog survives a restart. It belongs to one node id and is deleted when the agent is paired again.
- The same loop serves the headless agent and the paired desktop app, so both get it.

**Server:**

- New endpoint `POST /api/monitor/samples/backfill` with the node credential, `{ segmentId, samples[] }`, at most 60 samples and
  the usual 2 MB. It has its own rate limit bucket.
- One transaction inserts the samples and a row in `monitor_backfill_receipt(node_id, segment_id, received_at)`. A known segment
  answers `duplicate` and writes nothing. Receipts are deleted after 48 hours.
- The reply counts `stored`, `duplicate` and `rejected`. Samples older than 24 hours or more than 60 seconds in the future are rejected one by
  one, not the whole segment.
- It filters readings through the same function as `ingest`; move that filter out of `ingest` instead of copying it.
- The agent deletes a segment after any final answer. For 404 (older server) it keeps the backlog and tries again every hour.
  400 and 413 drop that segment with a log line.

**Not refilled in this version:** energy cost, memory growth history, process history and sections. The gap stays visible there. The
energy report must keep showing reduced coverage instead of a wrong total; add a test for it.

**UI.** The connection view of a node shows "Uploading 3 h of stored readings" from a small `backlog` field in the live
sample, and the timeline notes "Readings of 14:02 to 17:10 were delivered later".

### Packages

| WP  | Content                                                         | Main files                                      | After | Size |
| --- | --------------------------------------------------------------- | ----------------------------------------------- | ----- | ---- |
| A1  | Backfill endpoint, receipts, shared reading filter, energy test | `backend/src/monitor/`, `shared/src/monitor.ts` | none  | M    |
| A2  | Backlog store and sender in the agent, configuration            | `client/src/backlog.rs`, `main.rs`, `config.rs` | A1    | M    |
| A3  | Status and timeline note, agent settings entry                  | `frontend/`, `desktop/src/agent-settings.cjs`   | A2    | S    |

### Acceptance

- [ ] Server down for 2 hours in a test with shortened times: the charts have no gap, and minute averages equal those of an
      uninterrupted control run within the 10 second sampling.
- [ ] The same segment sent three times, including once after its samples were rolled up, changes nothing.
- [ ] No alert, notification or command results from a replay, and `last_seen` does not change.
- [ ] Killing the agent in the middle of a write loses at most the last segment tail.
- [ ] A full disk and a read-only state directory do not stop live reporting.

---

## B. Process alerts

### What it means

Alerts today know the host (CPU, memory, disk, offline), uptime checks, failed logins, hardware health and memory that grows
steadily. A single process can only be watched for memory growth. If `postgres` crashes while the machine itself is fine, nothing
happens. Process alerts add rules for **one named process on one node**:

| Rule          | Example                                                          |
| ------------- | ---------------------------------------------------------------- |
| `notRunning`  | "Tell me when `postgres` has not been running for 1 minute."     |
| `cpuAbove`    | "Tell me when `node` uses more than 90% CPU for 10 minutes."     |
| `memoryAbove` | "Tell me when `java` uses more than 4 GB for 5 minutes."         |
| `restarting`  | "Tell me when `worker` started again 3 times within 10 minutes." |

It only notifies. It never restarts or kills anything.

### The main problem

`processSample` holds only the busiest processes. A quiet `postgres` is missing from it although it runs, so `notRunning` cannot be
built on it. The agent has to look for the watched names explicitly.

### Design

- **Names to the agent.** The ingest response gets `processWatches: string[]`, next to `refreshIntervalMs`, at most 20 per node. Older
  agents ignore it. The server knows the node supports it once the section below arrives.
- **Section `watchedProcesses`** (medium tier, `allow_task_management`): for each name the number of instances, summed CPU and memory, the
  oldest and newest start identity, and `starts` seen since the last report. It is computed over **all** processes. It is
  `complete` only when the whole process table could be read.
- **Matching** is on the exact process name or `appName`, ignoring case on Windows and macOS. No patterns and no command lines in
  this version.
- **CPU unit.** 100% is one full core, as in the Task Manager. The editor says so and shows the current value of the process.
- **Rules** follow the uptime rules: table `monitor_process_rule`, key `process:<rule id>:<node id>`, worker modeled on
  `uptime-rule-worker.service.ts`, incidents through `AlertEngine`. So snoozes, quiet hours, channels and the event log work
  unchanged.
- **No data is not "stopped".** A node that is offline, a stale section or a revoked permission gives `noData`, default `keep`.
  Only a current and complete section with zero instances counts as not running.
- `notRunning` starts to count once the process was seen at least once, or after the user confirmed the name in the editor.
  This avoids an alert for a typing mistake.
- **Restarts** come from a change of the start identity while the number of instances stays the same or drops. Programs with many short-lived
  children are not suited, and the editor warns when the name already has more than 5 instances.
- Existing memory watches (`monitor_anomaly_watch`) stay. Their names join the same list, so they no longer depend on the
  process being among the busiest.

**UI.** "Create alert" in the details panel of the Task Manager with name and current values filled in, a section in the alert
settings, and names in `rule-labels.ts` and `alert-message.ts`. Rules need a signed-in account and are evaluated on the server.

### Packages

| WP  | Content                                                       | Main files                                               | After   | Size |
| --- | ------------------------------------------------------------- | -------------------------------------------------------- | ------- | ---- |
| B1  | Watch list in the ingest response, `watchedProcesses` section | `client/src/watched_processes.rs`, `shared/`, `backend/` | TM1     | M    |
| B2  | Rule table, API, worker, messages, snooze family              | `backend/src/monitor/processes/`, `shared/src/alerts.ts` | B1      | M    |
| B3  | Rule editor, labels, entry in the Task Manager                | `frontend/src/components/monitor/`                       | B2, TM4 | M    |

B1 waits for TM1 because both change how `client/src/tasks.rs` returns processes.

### Acceptance

- [ ] An idle process outside the top 200 is stopped: exactly one alert, and one recovery after it starts again.
- [ ] Node offline, agent restart, revoked task sharing and a stale section never produce "not running".
- [ ] A CPU peak shorter than the configured time does not alert.
- [ ] A rule of one account cannot name or read a node of another account.

---

## C. Likely cause in alerts

### Design

When a host rule or a process rule starts firing, the server collects evidence once and stores it with the event:

> **CPU usage alert**
> web-1 · CPU 97%.
> Top: ffmpeg 612%, postgres 88%, node 41%
> Shortly before: container `api` updated 1.4.2 → 1.5.0 (6 min earlier)

- **Processes.** Top 3 for the resource of the rule: CPU rules by CPU, memory by memory, disk usage by bytes written, upload and
  download by network. Source is the process history of TM6, falling back to a current `processSample`. Data older than 60 seconds before the
  alert is not used.
- **Changes** in the 30 minutes before: drift events (kernel, image, engine), container restarts, commands the user ran through NodeStats,
  agent updates, cleanup jobs and uptime failures. At most 3, ranked by closeness in time and by whether they concern one of the
  top processes.
- **Wording.** "Top" and "Shortly before", never "caused by". These are facts close in time, not a proof.
- **Never delay an alert.** Evidence has 500 ms and any error sends the alert without it. It is collected before the event is
  written, so a retried delivery carries the same text.
- It uses the existing nullable `monitor_alert_event.data` with a new `kind: "evidence"`. Memory growth events already use the
  field for their own kind, so the evidence goes under its own key and existing webhook receivers keep working.
- The text respects `DETAIL_LIMIT` (300 characters) and `sanitizeText`; process names are untrusted input. The complete evidence is
  shown in the alert inbox with links to the History tab and the timeline.
- Offline alerts show the last known top processes and changes, marked with their age.
- **Privacy.** Process and container names leave the server through Discord, Slack and others. A switch "Include likely cause" per
  channel controls it: on by default for email, off for every other channel. Command lines and paths are never included.
- The switch covers only the evidence. A process alert (part B) always names the process it watches, on every channel, because the
  user created the rule for that name. The rule editor says so.

Alerts evaluated on the desktop itself get the top processes only, from the local history.

### Packages

| WP  | Content                                                     | Main files                                        | After   | Size |
| --- | ----------------------------------------------------------- | ------------------------------------------------- | ------- | ---- |
| C1  | Evidence collector with ranking, stored with the event      | `backend/src/monitor/alerts/evidence/`, `shared/` | TM6     | M    |
| C2  | Text for every channel, webhook payload, switch per channel | `alert-message.ts`, `providers/`, `frontend/`     | C1      | S    |
| C3  | Evidence in the inbox with links, desktop evaluator         | `frontend/`, `desktop/src/alert-monitor.cjs`      | C1, TM6 | S    |

### Acceptance

- [ ] A test load named `loadtest` drives the CPU rule into firing: the notification names it first.
- [ ] With the evidence query failing or slow, the alert arrives on time without it.
- [ ] A process named with control characters or Markdown does not change the layout of any channel.
- [ ] With the switch off, no evidence reaches the channel, including the webhook `data`. Only the watched name of a process
      rule is sent.
- [ ] A new email channel has the switch on, every other new or existing channel has it off.
- [ ] Evidence never contains data of another account or node.

---

## D. Smart cleanup, phases 4 to 6

The design is already approved in [`smart-cleanup.md`](smart-cleanup.md), sections D, E and F. Phases 1 to 3 are done (commit
`25f5e972`). This part only turns the rest into packages and adds what the code check showed.

| WP  | Phase | Content                                                                                   | After | Size |
| --- | ----- | ----------------------------------------------------------------------------------------- | ----- | ---- |
| D1  | 4     | Pins, name patterns, the label `nodestats.cleanup=keep`, refusal with `409 PROTECTED`, UI | none  | M    |
| D2  | 5     | Bundles: stopped container with its own images and volumes, ordered removal in the agent  | D1    | L    |
| D3  | 6     | Last seen running, regret signal, pin suggestions                                         | D1    | M    |

Additional rules:

- **Protection is checked at the dry run and again at the approval.** The approval path in `cleanup.service.ts` reads the inventory
  again, and a pin added in between must win.
- **The desktop must enforce it too.** Local cleanup does not pass the server. Pins live in `local-history.sqlite` and are checked in
  `desktop/src/local-cleanup.cjs`, not only in the renderer.
- **Label in the agent.** An object with the keep label is refused by the agent itself, whatever the server or the browser asks.
- **An image id changes on every rebuild.** Pinning the image `api:latest` therefore offers "this image" and "every image of `api`", and
  recommends the second.
- **Bundles change the rule "in use is never selectable"**, in the server, the local transport and the agent. An older agent keeps
  the old rule: the server allows bundles only for an agent that reports support for them.
- **D2 needs a Docker lab test** with a failing container removal: image and volume must stay (`skippedInUse`).
- **Regret window.** An object that comes back within 48 hours counts, matched by repository and tag or by volume name. Objects
  recreated by the same compose project within 5 minutes of the cleanup do not count, since that is a normal restart.

### Acceptance

- [ ] A pinned object cannot be removed from the web, the desktop, a stale browser tab or by calling the API directly.
- [ ] Pins survive an agent restart and a new inventory.
- [ ] A bundle removes container, image and volume in one job, and a failure in the first step keeps the others.
- [ ] An image pulled again after a cleanup is no longer recommended, and the reason names it.

---

## Order

```text
Wave 1: A1, D1        next to TM1 and TM2 of the Task Manager plan
Wave 2: A2, D3        next to TM3, TM4 and TM10
Wave 3: A3, B1, D2    next to TM5 and TM6
Wave 4: B2, C1        next to TM7 and TM9
Wave 5: B3, C2, C3
```

A and D1 come first because they prevent the loss of data. A1, D1, D3, B2, TM3 and TM6 each add a migration, so within a wave
they are merged one after the other and the later one renumbers its migration. The rules under "Rules for the orchestrator" in
[`taskmanager_upgrade.md`](taskmanager_upgrade.md#rules-for-the-orchestrator) apply to this plan as well: worktrees, conflicting files,
generated code, compatibility, reports and checks.

Specs to update in the same change: `docs/spec/contracts.md` and `docs/DATABASE.md` (A), a new `docs/spec/process-alerts.md` and
`docs/spec/alerts.md` (B, C), `docs/spec/cleanup.md` (D).

## Out of scope

- Backups of the production database, monitoring from outside, mobile push and team accounts. They were proposed, not ordered.
- Automatic reactions to an alert, such as restarting a process.
- Alerts on command line patterns.
- A language model that explains causes.

## Decisions

| ID  | Question                                            | Recommendation                                                                                |
| --- | --------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| Q1  | How much does the agent keep during an outage?      | 24 hours or 64 MB, one sample every 10 seconds. The server does not accept older data.        |
| Q2  | Is the buffer on by default?                        | Yes. It holds only readings that would have been sent anyway.                                 |
| Q3  | Refill the energy cost as well?                     | Not now. Show reduced coverage. Recalculating the past is a separate change.                  |
| Q4  | Which process rules first?                          | **Approved 2026-12-24:** part B is in, with all four rules.                                   |
| Q5  | Process names in external notifications by default? | **Approved 2026-12-24:** on for email, off for the other channels until the user turns it on. |
| Q6  | Bundles in the same release as pins?                | No. Pins first, bundles after they have proven themselves.                                    |
