# Memory growth detection

This document specifies the memory leak and anomaly detection (section 4.2). The wire contract lives in
`shared/src/anomaly.ts`, the backend in `backend/src/monitor/anomaly/`, the interface in
`frontend/src/components/monitor/anomaly/` and the migration is `0013_memory_anomaly`. The rule is one more rule of the shared
alert engine (`docs/spec/alerts.md`), so events, snoozes, deduplication, quiet hours, channels and the no-data policy behave like
every other rule.

## What fires and what does not

A rule fires when the memory of one workload or one explicitly watched process grows **in a steady line** over the regression
window. Accepted shapes of a six hour series (all of them are synthetic series in `backend/test/anomaly-fit.test.mjs`):

| Shape                          | Result                                                |
| ------------------------------ | ----------------------------------------------------- |
| Steady rise                    | `growing`, fires after the confirmation time.         |
| Flat series                    | `steady`, never fires.                                |
| Noisy series with a weak drift | `steady` (fit quality below the threshold).           |
| Single step jump, at any place | `steady` (a step is a poor straight line).            |
| Restart reset sawtooth         | `restarted`, never fires. The drop is not a recovery. |
| Gap in the data                | `insufficient`, decided by the no-data policy.        |
| New process start identifier   | `restarted`, a new series starts.                     |
| Replica count or limit change  | `restarted`, the window is split.                     |

## History

Each node keeps a bounded memory history, written from the ingest path (`MonitorService.ingest`, one additive line, failures are
logged and never fail the ingest). The raw sample of the node is not changed.

| Table                    | Purpose                                                                                 |
| ------------------------ | --------------------------------------------------------------------------------------- |
| `monitor_memory_subject` | One series per node: `workload.<docker\|kubernetes>.<hex>` or `process.<slug>.<8 hex>`. |
| `monitor_memory_point`   | One point per series and sample slot: `bytes`, `epoch`, `limit_bytes`, `replicas`.      |
| `monitor_anomaly_rule`   | Rule settings of an account and its `next_evaluation_at` claim.                         |
| `monitor_anomaly_watch`  | Processes an account explicitly watches, unique per node and process name.              |

Sources:

- **Workloads:** the known `workload.*.memory.used` readings (unit `B`) of the sample. The workload name comes from the
  `.present` metric, the limit from `.memory.limit` and the replica count from `.storage.coverage.expected`.
- **Processes:** the `watchedProcesses` section (preferred when its status is current, covering quiet processes outside the top busiest by scanning the full process table; an entry with `instances: 0` yields no reading instead of falling back to a stale snapshot) and, for older agents or uncovered names, the `processSample` section (`partial`, top N by CPU) while its status is current (`ok` or absent; `stale`, `denied`, `unsupported` and `unknown` are never replayed) or the Task Manager list of the sample, only for names the account watches on that node. For `watchedProcesses` the summed `memory` bytes and `newestStarted ?? oldestStarted` epoch are recorded; for `processSample`, when several instances share a name the largest one is followed and its start identifier (`started`) becomes the `epoch` of the point.

Rules of the history:

- An unknown or invalid reading (`null`, negative, not a byte unit, not finite) is **never stored** and never becomes zero.
- A process that is missing from the partial snapshot yields no point. Absence never means exit or a zero.
- A point is stored at most once per series and sample slot (`ON CONFLICT DO NOTHING`), so any number of workers and replays record
  the same history. A per node in-memory throttle (at most 10 000 nodes) skips slots that were already written.
- A node keeps at most `NODESTATS_ANOMALY_SUBJECTS_PER_NODE` series (default 64). A sample reports its largest workloads first, and a
  new series takes a place by the rules of [Series slots](#series-slots), never by the order it arrived in.

### Series slots

A series that is already stored keeps recording. When a sample brings a new series and the node holds its cap, the new series is
served as follows, largest memory first, one newcomer at a time:

1. **Free room** goes to the newcomer.
2. Otherwise the stored series that was **not recorded for the longest time, and for over an hour**, is dropped with its points and
   the newcomer takes its place. A series that reports in the same sample is seen, so it is never dropped by this rule.
3. Otherwise the newcomer takes the place of the stored series that **uses the least memory now** only if it uses **more**. The stored
   series is ranked by what the sample reports for it, or by its latest stored point when it is not in the sample. A tie on the usage
   goes to the stored series with the larger growth (latest point minus first point of its history, never negative); a newcomer has no
   history, so it never wins a tie. A newcomer that outranks nothing is not stored and the next newcomer is not weighed either, as they
   are smaller still.

A watched process is chosen by the user, so it outranks every workload: it may take the place of the smallest workload, and a workload
never takes the place of a process by its size alone. A series the sample no longer reports stays stored until the retention removes
it or a newcomer takes its place by rule 2 or 3. Writers of the same node take turns (transaction lock), so the cap holds with any
number of workers. A cap that was lowered does not drop stored series; the node simply admits no new series until it is below the cap.

A container that starts late and leaks therefore gets a series among a hundred foreign workloads as soon as it uses more than the
smallest stored one, which an arrival order allocation never allowed. The price is that a series near the limit can be swapped out when
a larger one appears, and its history starts again if it returns.

### Configuration

| Variable                              | Default | Allowed   | Meaning                                                                                   |
| ------------------------------------- | ------- | --------- | ----------------------------------------------------------------------------------------- |
| `NODESTATS_ANOMALY_RETENTION_HOURS`   | 24      | 6–168     | How long points are kept. The widest window must fit in.                                  |
| `NODESTATS_ANOMALY_SAMPLE_SECONDS`    | 60      | 30–600    | Spacing of the sample slots.                                                              |
| `NODESTATS_ANOMALY_MAX_POINTS`        | 2000    | 100–20000 | Cap of points per series. Startup fails when it is too low for the retention and spacing. |
| `NODESTATS_ANOMALY_SUBJECTS_PER_NODE` | 64      | 8–256     | Cap of series per node.                                                                   |

An invalid value stops the server with `Invalid <VARIABLE>: …`. The step `expireMemoryHistory` of the shared retention job (advisory
lock `519250022`) deletes points past the retention and series that did not report within the retention, in batches of 5000. The
point cap holds by construction because a slot holds one point.

## Regression

`assessMemoryGrowth` (`memory-fit.ts`) is pure. It judges the newest **unbroken segment** of the points inside the window.

Boundaries that cut a series, checked between neighbouring points:

| Boundary | Cut when                                                                                   |
| -------- | ------------------------------------------------------------------------------------------ |
| `epoch`  | The process start identifier changes.                                                      |
| `gap`    | Two points are more than 5 sample intervals apart.                                         |
| `scale`  | The known replica count or the known memory limit changes.                                 |
| `reset`  | The reading drops by at least 50 % of the previous reading (a restart without identifier). |

Fit: ordinary least squares of bytes over hours. `R²` is 0 for a constant series. `coverage` is the share of the window's sample slots
that hold a point; the denominator is the **whole window**, so a segment that is cut short can never reach the minimum coverage.

Verdicts:

- `growing`: growth ≥ minimum growth **and** R² ≥ minimum fit quality.
- `steady`: enough data, but not growing.
- `restarted`: a non-gap boundary cut the segment too short to judge. It is a healthy observation, because the instance that grew is
  gone, and the new instance needs a full window again.
- `insufficient`: `no-data`, `stale` (the newest point is older than 5 intervals), `gap`, `samples` or `coverage`. It is an unknown
  observation and the no-data policy of the rule decides.

### Rule settings

Stored per account (`GET`/`PUT /monitor/anomaly/config`). The rule is **off by default**.

| Field                   | Default | Limits                                 |
| ----------------------- | ------- | -------------------------------------- |
| `enabled`               | `false` |                                        |
| `windowHours`           | 6       | 1–48 and not longer than the retention |
| `minRSquared`           | 0.85    | 0.5–0.99                               |
| `minGrowthBytesPerHour` | 50 MiB  | 1 MiB–100 GiB                          |
| `minSamples`            | 60      | 10–5000                                |
| `minCoverage`           | 0.8     | 0.5–1                                  |
| `confirmMinutes`        | 15      | 0–180                                  |
| `noData`                | `keep`  | `keep`, `resolve`, `fire`              |

The template **Sustained memory growth** is the defaults with `enabled: true`.

## Alert path

- Rule key `memory_growth:<subject id>`; the incident belongs to `(account, rule, node)` like every other incident. The mute family is
  `memory_growth`.
- The rule is **server only**: `alertDeliverySource` returns `server` for every signed-in account whatever `server_evaluation` says,
  because the history exists only on the server. Local evaluators never produce it.
- While firing, the incident holds inside a hysteresis band (growth ≥ 80 % of the minimum, R² ≥ minimum − 0.05) so a rate near the
  threshold does not flap.
- The detector (`MemoryGrowthDetector`) ticks every 30 seconds. It claims at most 10 due accounts with `FOR UPDATE SKIP LOCKED` on
  `next_evaluation_at` (now + 5 minutes), evaluates at most 512 nodes per account and calls `AlertEngine.apply` in chunks of 200
  targets. Everything lives in the database, so a restart resumes and any number of processes share the work. The engine's
  idempotency key makes a repeated pass record nothing.
- A series that was pruned while its incident is open is closed with `The workload or process no longer reports its memory.`
  Disabling the rule closes its open incidents with `Alert rule disabled.`
- The event carries **structured data** (new nullable `monitor_alert_event.data`), also in the webhook payload and in the alert overview:

```json
{
    "type": "alert.firing",
    "rule": "memory_growth:workload.docker.0123456789ab",
    "title": "Sustained memory growth alert",
    "body": "web-1 · api memory grows 120.0 MiB/h over 6 h (R² 1.00, 361 samples, 100% coverage).",
    "data": {
        "kind": "memory_growth",
        "subject": { "kind": "workload", "id": "workload.docker.0123456789ab", "name": "api" },
        "growthBytesPerHour": 125829120,
        "windowSeconds": 21600,
        "rSquared": 0.9998,
        "samples": 361,
        "coverage": 1
    }
}
```

## API

| Method and path                         | Purpose                                                                                                               |
| --------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `GET`/`PUT /monitor/anomaly/config`     | Read or change the rule. Disabling closes open incidents. A longer window than the retention is refused.              |
| `GET /monitor/anomaly/suspects?nodeId=` | Series that grow right now, fastest first (at most 100), each with a trend of at most 96 points.                      |
| `GET`/`POST /monitor/anomaly/watches`   | List or add a watched process (`nodeId`, `processName`). At most 20 per account; adding twice returns the same watch. |
| `DELETE /monitor/anomaly/watches/{id}`  | Stop watching.                                                                                                        |

Everything is bound to the authenticated account. A node of another account answers `404`.

## Interface

- **Chip.** The workload view of a non-local node shows **Possible memory growth** with the growth per hour and the window, a small
  trend line and a tooltip (hover and keyboard focus) with R², sample count, coverage and the latest reading. It appears only for
  a flagged workload.
- **Rule editor.** The alert settings gain the **Sustained memory growth** section: enable, every parameter, the no-data selector and the
  template button. The host rule editor gains **When data is missing** with one selector per server host rule
  (`PUT /monitor/alerts/settings`, `noData`). The Prometheus alert editor gains **When the query returns no data** (`noData`).
- **Command palette.** The provider `memory-growth` adds **Show memory growth suspects** (opens the fastest growing suspect) and one
  entry per suspect. The snooze list gains the family **Sustained memory growth**.

## Tests

- `backend/test/anomaly-fit.test.mjs`: the five shapes, gaps, restarts, scaling, unknown values, window and threshold options and a
  randomized check that no fit ever spans a gap, a restart or a drop.
- `backend/test/anomaly-readings.test.mjs`: readings, process choice, subject ids, the environment policy and the delivery source.
- `backend/test/integration/anomaly.mjs` (native PostgreSQL): recording per slot, the series cap, firing of the steady rise while the
  other shapes stay silent, suspects, the webhook payload, concurrent detectors and a restart, a restarted workload, the confirmation
  time, watched processes and their limits, validation, pruned series, disabling, retention and node deletion.
- `frontend/test/memory-growth.test.mjs`: the chip, the tooltip, the rule editor option, both no-data selectors, the palette provider,
  the client store and the additive hooks.

## Limits and decisions

- The history is kept on the server for the configured retention only (24 hours by default). The trend of a suspect comes from this
  history, not from the rollup tiers, because per-container byte readings are not part of the rollups.
- A restart resolves an open incident: the instance that leaked is gone, and the new instance has to show a full window of growth
  before it fires again.
- Processes are watched explicitly through the API. The `watched-processes` panel of the host detail is the picker: it lists the busiest
  processes of the `processSample` section by name and adds or removes a watch (see [`cleanup.md`](cleanup.md#process-selector)).
