# Benchmark

This document specifies the benchmark feature (section 4.1): a user starts a short CPU, memory and disk benchmark on a
host from the web UI, follows it, cancels it and compares the results of runs that used the same test version. The wire
contract lives in `shared/src/monitor-benchmark.ts`, the backend in `backend/src/monitor/benchmark/`, the table is part of
migration `0019_benchmark_cleanup` and the UI in `frontend/src/components/monitor/benchmark/`. The agent implements the
command and report contract below; the control channel that carries it is specified in `docs/spec/control-protocol.md`.

## Principles

- **Explicit opt-in.** A benchmark loads the host on purpose. It only ever starts from an explicit request of the user, after
  a confirmation dialog that states the longest the run can take, the load of every selected test and what a cancel does. There
  is no schedule, no automatic run and no run on first connect.
- **Capability gated.** The host decides. A run is dispatched only when the effective `benchmark` capability of the node is on
  (default off in the local policy of the agent). The stress and stability modes need the separate effective `stress` capability (`allow_stress`, default off). A refusal carries the exact reason from the capability gate
  (`CAPABILITY_MISSING`, `CAPABILITY_READ_ONLY`, `NOT_SUPPORTED`, `CAPABILITY_UNKNOWN`, `CAPABILITY_STALE`, `AGENT_OFFLINE`) and
  stores nothing. The UI keeps the start button visible but disabled, with the reason next to it.
- **Bounded.** One run per node, a few per account, a fixed time budget that the agent enforces itself, a lease and a bounded history.
- **Comparable only like for like.** Results are compared per `testVersion`. Other versions are listed as not comparable and
  never merged.

## Limits

| Limit                                   | Value                                  | Constant                            |
| --------------------------------------- | -------------------------------------- | ----------------------------------- |
| Queued or running runs per node         | 1                                      | `BENCHMARK_IN_PROGRESS` (409)       |
| Queued or running runs per account      | 2                                      | `BENCHMARK_ACTIVE_RUNS_PER_ACCOUNT` |
| Time budget of a standard run           | 120 s, enforced by the agent           | `BENCHMARK_RUN_BUDGET_MS`           |
| Time budget of a stress run             | load phase + 5 min cool-down + 30 s    | `benchmarkBudgetMs`                 |
| Time budget of a stability run          | load phase + 30 s                      | `benchmarkBudgetMs`                 |
| Load phase of a stress or stability run | 10 s to 30 min (default 5 min)         | `BENCHMARK_MIN/MAX_LOAD_SECONDS`    |
| Rest between two load runs of a node    | 10 min                                 | `BENCHMARK_MIN_REST_MS`             |
| Lease of a running load run             | 90 s, renewed every 30 s               | `BENCHMARK_HEARTBEAT_LEASE_MS`      |
| Time to confirm the result after budget | 60 s (the lease and the command)       | `BENCHMARK_LEASE_GRACE_MS`          |
| Time to confirm a cancellation          | 30 s                                   | `BENCHMARK_CANCEL_GRACE_MS`         |
| Time a queued run may wait for dispatch | 120 s                                  | `BENCHMARK_DISPATCH_GRACE_MS`       |
| Runs kept per node                      | 100 (oldest finished ones are trimmed) | `BENCHMARK_HISTORY_PER_NODE`        |
| Runs in one comparison                  | 12                                     | `BENCHMARK_COMPARE_MAX_RUNS`        |

## Run lifecycle

A run is created `queued` by the start request and ends in exactly one final state. The state machine is pure
(`benchmark-lifecycle.ts`) and is applied under a row lock, so any backend instance may settle any run with the same outcome.

| Status      | Meaning                                                                                   |
| ----------- | ----------------------------------------------------------------------------------------- |
| `queued`    | Stored and handed to the control channel. The agent has not acknowledged the command yet. |
| `running`   | The agent acknowledged or started the command. `leaseUntil = startedAt + budget + 60 s`.  |
| `succeeded` | A report with status `completed` arrived, or the agent answered the command `succeeded`.  |
| `failed`    | The run produced no result. `failure.code` and `failure.message` say why.                 |
| `cancelled` | The user cancelled it, or the command was cancelled before delivery.                      |
| `expired`   | The command expired before the agent picked it up.                                        |

A run settles from three sources, all through the same lifecycle:

1. the optional `output.benchmark` report of the command result, in the same transaction as the result (the agent of this
   repository sends it with every run that measured, also a cancelled or failed one with the numbers it has);
2. the `benchmark` sample section (`lastResult`), which is how the numbers of a run reach the server. The agent delivers the
   section on change, in its slow tier (every 5 to 15 minutes by default), so the numbers can arrive minutes after the run;
3. the state of the command on a periodic pass (every 2 s): a lost dispatch, an expired command, a failed or cancelled command,
   an agent restart, a lease that ran out and a cancellation the agent never confirmed.

A command the agent answers `succeeded` without a report finishes the run as `succeeded` with `report: null` at once, because
the agent said so. The section report then completes it (`testVersion`, settings, figures) and the run becomes comparable. A
run that never gets its numbers (a newer run replaced the single `lastResult` before it was delivered) stays `succeeded`
without figures and is skipped by the comparison. A report that arrives inside the result but does not parse settles the run
`failed` with `invalidReport`.

A final run that failed only changes again through a late report, and only when it ended for lack of news (`timeout`,
`leaseExpired`, `agentRestarted`, `cancelUnconfirmed`, `invalidReport`). A report for another run id changes nothing.

### Failure codes

| Code                          | Reason shown in the history                                                                             |
| ----------------------------- | ------------------------------------------------------------------------------------------------------- |
| `benchmarkFailed`             | The agent reported a failed run. The message is the reason of the failed test, for example a full disk. |
| `timeBudget`                  | The run used up its time budget without a cancellation.                                                 |
| `cancelledByUser`             | The user cancelled the run.                                                                             |
| `cancelUnconfirmed`           | The cancellation was requested but the agent never confirmed it.                                        |
| `leaseExpired`                | The run did not finish within its lease.                                                                |
| `agentRestarted`              | The agent restarted and lost the run.                                                                   |
| `timeout`                     | The agent did not report a result in time.                                                              |
| `commandExpired`              | The agent did not pick the run up in time (final status `expired`).                                     |
| `dispatchLost`                | The run was never handed to the control channel.                                                        |
| `policyDenied`                | The local policy of the agent refused the run.                                                          |
| `targetUnavailable`           | The agent could not run the benchmark.                                                                  |
| `invalidReport`               | The agent finished without a valid report.                                                              |
| `capabilityRevoked`           | The benchmark capability was withdrawn before the run started.                                          |
| `agentError`                  | The agent reported an error.                                                                            |
| `benchmarkVerificationFailed` | The machine computed or stored a result wrongly (stress with verification, stability).                  |
| `benchmarkResting`            | The machine has not rested 10 minutes since its last load run (the agent refused it).                   |
| `benchmarkTemperature`        | The agent stopped the run because the machine got too hot.                                              |
| `benchmarkThermal`            | The agent stopped the run because the operating system reported a critical thermal state.               |
| `benchmarkSpeedLimit`         | The agent stopped the run because the processor was held below 40 % of its speed for 30 s.              |
| `benchmarkBattery`            | The agent stopped the run, or refused it, because the machine runs on battery power.                    |
| `benchmarkMemory`             | The agent stopped the run, or refused it, because available memory fell under its reserve.              |
| `benchmarkDisk`               | The agent stopped the run, or refused it, because free disk space fell under its reserve.               |
| `benchmarkChannelLost`        | The agent stopped the run because it lost the control channel.                                          |

A full disk is a normal failure, not a crash: the disk test reports the reason (`reason` of its case), the run ends `failed`
with `benchmarkFailed` and the reason is shown in the history row.

### Cancel

`POST .../cancel` marks the run (`cancelRequestedAt`). A run no agent holds yet is cancelled at once (the queued command is
cancelled and the run settles `cancelled`). A delivered run gets a `cancelBenchmark` command and the run stays `running` until
the agent confirms the stop:

1. The agent stops the run it is measuring and answers `cancelBenchmark` with `succeeded` once the run has really stopped. A run
   that does not stop within 10 s answers `failed` / `benchmarkStopPending`, a run that is not measuring on the agent
   `unavailable` / `benchmarkNotRunning` (for example when the cancel overtakes the start), a container agent
   `unavailable` / `notSupported`.
2. The `runBenchmark` command then ends `failed` with `benchmarkCancelled` and carries the report of what was measured, with status
   `cancelled`, in `output.benchmark`. The server settles the run `cancelled` with `cancelledByUser` and keeps that report: the
   tests that completed before the stop keep their figures (a cancelled report is shown but never compared).
3. If the agent does not confirm within 30 s the server settles the run as `cancelled` with `cancelUnconfirmed`, and the numbers the
   agent delivers later still complete it (a `succeeded` run with figures, or the cancelled report of the late result). A command
   that fails with `benchmarkCancelled` settles `cancelled` when the user asked to stop, and otherwise `failed` with `timeBudget`.

Cancelling a finished run changes nothing.

**Gates.** Stopping needs no capability, neither on the agent nor on the server: it only ends work the local policy and the `benchmark`
grant already allowed to start. The agent runs `cancelBenchmark` in read-only mode and after the `benchmark` grant was withdrawn on the
host, and the server sends the command whenever the control channel of the node is alive. It does **not** apply the effective
`benchmark` capability to it (`capabilityForCommand` returns `null` for `cancelBenchmark`, so neither the admission check nor the
delivery check of queued commands asks for a grant); starting a run (`runBenchmark`) keeps the full gate. Only when the channel is not
connected is the stop not sent: the cancel request is still stored (`cancelRequested`), no command is queued, and the run settles
`cancelled` / `cancelUnconfirmed` after 30 s while the agent keeps measuring until its own 120 s ceiling.

The UI says all of this. While waiting it shows "Stop requested: waiting for the agent to confirm that the run has stopped, at most
30 s". A confirmed stop reads "Cancelled, the agent confirmed that the run stopped (n of m tests completed)", an unconfirmed one keeps
the reason of the server ("The cancellation was requested but the agent never confirmed it."), and the start dialog states the same
before a run begins.

### Restart handling

A restart of the agent loses the run in memory. The control channel marks the command it can no longer find failed with
`agentRestarted` (or `timeout`); the run settles `failed`. If the agent finished and stored the
report before it restarted, the next sample carries it in the `benchmark` section and the run is corrected to `succeeded`.
A restart of the backend loses nothing: the state is in PostgreSQL and the periodic pass settles what is overdue.

### Repeated dispatch

A start request names a run id or lets the server generate it. Repeating a run id returns the stored run and queues nothing
(`(node_id, id)` is the primary key). The command carries `requestKey = runId`, so the control channel's own idempotency
also holds. The agent must treat a repeated `runId` the same way (see the agent contract).

## API

All routes are account scoped. A run of another account is `404`.

| Route                                                  | Purpose                                                        |
| ------------------------------------------------------ | -------------------------------------------------------------- |
| `GET  /api/monitor/nodes/:id/benchmarks`               | History of the node, newest first.                             |
| `POST /api/monitor/nodes/:id/benchmarks`               | Start a run. Body `{ runId?, settings? }`. `202` with the run. |
| `GET  /api/monitor/nodes/:id/benchmarks/:runId`        | One run.                                                       |
| `POST /api/monitor/nodes/:id/benchmarks/:runId/cancel` | Ask a run to stop. `202` with the run.                         |
| `GET  /api/monitor/benchmarks/compare?runIds=a,b`      | Compare runs of the account, within a node or across nodes.    |

Refusals: `409 BENCHMARK_IN_PROGRESS`, `429 BENCHMARK_LIMIT`, `403`/`409` capability codes, `404` unknown node or run, `400` for
a body that does not match the schema. `settings` is validated and every field is optional and bounded (`cases` from `cpu`, `memory`, `disk`, `cpuIterations`,
`threads`, `memoryBytes`, `diskBytes`, `blockBytes`, `randomReads`); unknown keys of `settings` are dropped, unknown keys of the body are
refused.

### Comparison

The comparison reads finished runs with a report. It returns `comparable`, a `reason` (`noResults`, `testVersion` or
`tooFewRuns`), the `versions` found, one entry per run (node name, finish time, settings, I/O mode, a note when the run has no
result), one entry per metric (per run value, the best run when the unit tells a better direction) and what differs between the
runs: `differingSettings` and `mixedIoModes` (some runs read the disk through the page cache). Runs of different test versions
are reported with `reason: testVersion` and carry no metrics.

## Agent contract

The agent side is specified in `docs/spec/sections/workloads.md` (`benchmark`) and implemented in `client/src/benchmark/`
(`benchmark::job::execute` is its authorized entry for the control channel). The wire shapes are `BenchmarkSectionSchema`,
`BenchmarkReportSchema` and `BenchmarkSettingsSchema` of `shared/src/sections/workloads.ts`; the server reads them through
`BenchmarkRunReportSchema`, which only makes the effective settings tolerant of a missing field.

Commands (see `docs/spec/control-protocol.md` for the envelope, acknowledgement and result frames):

| Kind              | `args`                                                                                                                                                                   | Notes                                                                                                                                                                                                                                                                                                           |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `runBenchmark`    | `{ runId, mode?, cases?, threads?, cpuIterations?, memoryBytes?, diskBytes?, blockBytes?, randomReads?, durationSeconds?, workloads?, verifyResults?, allowOnBattery? }` | Flat, unknown keys are refused (`invalidArguments`). Runs only when the local policy allows `benchmark` (standard) or `stress` (the two load modes). `timeoutMs` is the budget of the mode plus 60 s (180 000 for the standard test).                                                                           |
| `cancelBenchmark` | `{ runId }`                                                                                                                                                              | Needs no capability: not on the agent (read-only mode is fine) and not for the server dispatch, only a live channel. The agent answers `succeeded` once the run stopped, `failed` / `benchmarkStopPending` when it did not stop within 10 s, `unavailable` / `benchmarkNotRunning` when it is not measuring it. |

The agent answers a run with `succeeded` (the report in `output.benchmark`, delivered again by the `benchmark` section), `failed` with `benchmarkFailed`,
`benchmarkCancelled` (a confirmed `cancelBenchmark`, its own 120 s ceiling or a shutdown) or `benchmarkStorage`, `unavailable` with `benchmarkBusy` (another
run holds the lock) or `notSupported` (a container agent), or `denied`. Every result of a run that measured carries the
report in `output.benchmark`, also `benchmarkFailed` and `benchmarkCancelled`; a refused run carries none.

The agent:

- authorizes the `benchmark` capability at the moment of the run (a write capability: read-only mode turns it off), so nothing is
  measured when it is not granted;
- runs one benchmark at a time (an exclusive lock) and answers a second start with `busy`; the server allows one active run per
  node, so this only happens when a run was started on the command line;
- **refuses** settings outside its limits and never clamps them: threads at most the logical cores and 8, memory between 1 MiB and
  512 MiB (and a quarter of the free memory), disk at most 1 GiB, a block size that is a multiple of 4096 up to 16 MiB, a disk size
  that is a multiple of the block size, at most 100 000 random reads and 4 000 000 000 CPU iterations. The server validates the
  same bounds before it queues anything, so a request outside them is a `400`, not a failed run;
- answers a repeated `runId` with the stored result and never measures it again (it keeps the 20 newest results). The id is 1 to 64
  letters, digits, `-` or `_`; the server always uses a UUID;
- checks a cancel flag between units of work, keeps the report of a cancelled run, marks the interrupted test `cancelled` and the
  rest `skipped`;
- checks the free space (the file size plus a 1 GiB reserve) before the disk test and ends it `skipped` with the reason when there is
  not enough; a write that fails because the disk filled up ends the test `failed` with the reason;
- removes the scratch directory of the disk test when the run ends, however it ends;
- delivers the last finished run in the `benchmark` section (`{ version, lastResult }`, `lastResult` is `null` until one finished),
  on change and at the latest every 6 hours, so a lost result frame can be recovered. A run started on the command line shows up
  there too; its id matches no run of the server and changes nothing;
- bumps `testVersion` whenever a change makes figures incomparable with older ones (different workload, algorithm, seeds).
  Changing only the settings does not change the version, they are part of the report.

The command result carries `output.benchmark`, a report of version 1 (the agent of this repository sends it, see above):

```json
{
    "version": 1,
    "runId": "5d7b2a6e-3f60-4e43-9d4b-9d2d6c3f6d11",
    "testVersion": "1",
    "status": "completed",
    "startedAt": "2026-12-14T10:00:00.000Z",
    "finishedAt": "2026-12-14T10:01:10.500Z",
    "host": { "os": "linux", "arch": "aarch64", "logicalCores": 8 },
    "settings": {
        "cases": ["cpu", "memory", "disk"],
        "cpuIterations": 150000000,
        "threads": 4,
        "memoryBytes": 134217728,
        "diskBytes": 134217728,
        "blockBytes": 1048576,
        "randomReads": 2048
    },
    "cases": [
        {
            "case": "cpu",
            "status": "ok",
            "durationMs": 21300,
            "metrics": [
                { "name": "singleThread", "value": 118.412, "unit": "Mops/s" },
                { "name": "multiThread", "value": 402.991, "unit": "Mops/s" }
            ],
            "checksum": "9f2c1d7a4b3e5f60"
        },
        { "case": "memory", "status": "skipped", "reason": "Not enough free memory", "durationMs": 0 },
        {
            "case": "disk",
            "status": "ok",
            "durationMs": 30000,
            "metrics": [
                { "name": "sequentialWrite", "value": 812.5, "unit": "MiB/s" },
                { "name": "sequentialRead", "value": 3140.2, "unit": "MiB/s" },
                { "name": "randomRead", "value": 41200.25, "unit": "IOPS" }
            ],
            "ioMode": { "directIo": true, "method": "o_direct" }
        }
    ]
}
```

`status` is `completed`, `cancelled` or `failed`. A case has `status` `ok`, `skipped`, `failed` or `cancelled`, an optional `reason`
and, for a test that measured, its `metrics`. The report states the **effective** settings, not the requested ones. The disk case
states how it reached the device in `ioMode`: `directIo: true` with the method (`o_direct`, `f_nocache`, `no_buffering`), or
`directIo: false` with the method `buffered` and a `fallbackReason` when the file system refuses direct I/O. A buffered disk run
may measure memory speed, so the UI says so whenever runs with different I/O modes are compared.

Every metric the agent reports is a throughput (`Mops/s`, `MiB/s`, `IOPS`), so a larger value is better. The server ranks a unit
that ends in `/s` or is `IOPS`, `ops`, `score` or `points` as "higher is better", a time unit (`ns`, `us`, `ms`, `s`) as "lower
is better" and shows every other unit without a ranking.

## Stress and stability modes

Two more modes hold a sustained load on the machine. They never touch the standard test: they use their own test versions
(`stress-1`, `stability-1`), so a stress run is never compared with a standard run (the comparison reports `testVersion`).

A request carries `mode` (`standard` by default, `stress` or `stability`) and, only in the two load modes, `durationSeconds`
(10 to 1800), `workloads` (`cpu`, `memory`, `disk`, `combined`; unique), `verifyResults` and `allowOnBattery`. `cases` belongs to the
standard mode only, and a load run may use up to 64 threads (the agent default is the logical cores minus one, at the lowest
priority). The server refuses a load setting on a standard request and `cases` on a load request with `400`.

**Gate.** `capabilityForCommand` returns `stress` for a `runBenchmark` whose mode is `stress` or `stability`, and `benchmark` for the
standard test. The two grants are independent: `allow_benchmark` never allows a long load, `allow_stress` never allows the
standard test. The desktop settings page asks for a native confirmation before `allow_stress` is switched on.

**Budget and lease.** `benchmarkBudgetMs` gives the budget of a run: 120 s for the standard test, load phase + 5 min cool-down + 30 s
for stress, load phase + 30 s for stability. It is stored as `max_duration_ms`, it is the execution timeout of the command (plus the
60 s of grace) and it is the hard limit of the lease. A running load run does not get that whole lease at once. Its lease is 90 s
and the settlement pass renews it to `now + 90 s`, at most once per 30 s, while the control channel of the node is alive
(`control_seen_at` within the presence window) and the hard limit is not reached. A node that goes silent therefore frees the run
after at most 90 s with `leaseExpired`, and a report that arrives later still corrects it.

**Rest.** After a load run that measured, the node rests 10 minutes. The server refuses the next stress or stability start with
`409 BENCHMARK_RESTING` and says how long to wait, and the agent refuses it itself (`benchmarkResting`, no run, nothing stored)
whatever the source of the start.

**Series.** A stress report carries per-second series (throughput per workload, temperature per sensor group, thermal level,
fan speed, load of other processes) of at most 1800 points on one time axis (`intervalSeconds`, `loadPoints`); a signal the
machine cannot read is `null`. The command result shrinks the series to fit 40 KiB, and the full report is delivered by the
`benchmark` section.

**Figures.** The stress part states for every workload the burst (first 10 s), the sustained value (last 60 s), their ratio, the
time to throttle (the rolling average below 90 % of burst), the peak and steady temperatures, the thermal state reached, the fan
response when a fan reader is available, the recovery time after the load and the interference of other processes, and one
sentence as the verdict.

**Auto-stop.** The agent ends a run on its own, keeps the report and names the reason (`stopReason`, mapped to a failure code):

| `stopReason`      | Rule                                                                                   | `failure.code`         |
| ----------------- | -------------------------------------------------------------------------------------- | ---------------------- |
| `temperature`     | CPU or SoC sensor at 95 °C, or within 5 °C of its own critical temperature             | `benchmarkTemperature` |
| `thermalCritical` | macOS reports the critical thermal state                                               | `benchmarkThermal`     |
| `speedLimit`      | Windows processor speed limit under 40 % for 30 s                                      | `benchmarkSpeedLimit`  |
| `onBattery`       | The machine switches to battery power (a start on battery is refused without override) | `benchmarkBattery`     |
| `lowMemory`       | Available memory under the 512 MiB reserve                                             | `benchmarkMemory`      |
| `lowDisk`         | Free disk space under the 1 GiB reserve                                                | `benchmarkDisk`        |
| `channelLost`     | The control channel of the agent went down                                             | `benchmarkChannelLost` |
| `timeBudget`      | The budget of the run ran out                                                          | `timeBudget`           |
| `cancelled`       | The user asked to stop                                                                 | `cancelledByUser`      |

A run that is refused before it starts (battery, resting, low memory or disk) ends `failed` with the same code and no report.
A wrong result (`verification.passed` is `false`) ends the run `failed` with `benchmarkVerificationFailed` and keeps the report.

**Stability.** The run verifies the machine instead of timing it: a checksum per processor worker (pinned to its own core where
the system allows it: Linux and Windows, `pinning` says `pinned`, `partial` or `unsupported`), the memory with walking ones,
alternating bits, address-in-address and a seeded random pattern over the smaller of a quarter of the available memory and the memory
limit, and the disk with write, flush and a direct read-back compared with what was written. The report states pass or fail with the
number of mismatches and the first 32 locations (worker, offset, pattern, expected and actual value).

**CLI.** `nodestats benchmark run --mode stress --duration 30 --json` (and `--mode stability`, `--workloads`, `--verify`,
`--allow-on-battery`, `--min-rest-seconds`). The command line allows a load phase of up to 6 hours (the control channel stays at 30 minutes); a run
started there is bound by the same safety rules and the same rest between runs.

## Database

Table `monitor_benchmark_run` (primary key `(node_id, id)`, deleted with the node or the account): `status`, `test_version`,
`requested_settings`, `max_duration_ms`, `report` (jsonb), `failure_code`, `failure_message`, `cancel_requested_at`, the
timestamps and `lease_until`. Partial indexes cover the active runs per account and for the settlement pass. The report is
validated again on read, so a corrupted row cannot break the history.

## UI

The panel `frontend/src/components/monitor/benchmark/BenchmarkPanel.tsx` is a registered panel of the node detail
(`benchmark-panel.ts`, one line in `sections/panels.ts`; see [`frontend-panels.md`](frontend-panels.md)). It reads the
`benchmark` section, so it is drawn once the host has reported that section, and a host with an older agent does not show it.
The declaration sets `requiresServer`: the local desktop machine ("This machine") is not a node of a server, so its frame says
"Requires a connected server and a paired agent." and the panel never loads or calls the server. The declaration sets no `requiresCapability` on purpose: the registry would hide the panel on a host
that does not offer the capability, while the history must stay readable and the start button must say why it is disabled.
The frame, title and section status come from the registry. It shows:

- the start button, which opens the confirmation (tests, time budget, load statement) and is disabled with an explanation when
  the host does not allow benchmarks, runs an agent without control channel support, is not connected, has not reported yet or
  already has an active run;
- progress of the active run (time used of the budget, "Cancelling…" after a cancel) with a cancel button;
- the history table: start time, status, test version, duration, outcome or failure reason, first figures, settings and I/O mode;
- the comparison: tick runs, add the latest result of another host, a bar chart per metric with the best run marked, the settings
  of every compared run, and a "not comparable" message for a mix of test versions.

The history is read every 2 s while a run is active and every 15 s otherwise, only while the workspace is visible.

## Tests

- Unit: `backend/test/benchmark-model.test.mjs`, `backend/test/benchmark-lifecycle.test.mjs` (including the heartbeat lease and the stop codes), `shared/test/benchmark-load.test.mjs` (real stress and stability reports from `client/src/benchmark/golden/`), `frontend/test/benchmark-model.test.mjs`,
  `frontend/test/operation-gate.test.mjs`, `frontend/test/benchmark-cleanup-panels.test.mjs`.
- Integration (native PostgreSQL, `ControlTestClient`): `backend/test/integration/benchmark.mjs` covers start, cancel, restart,
  a full disk, repeated dispatch, the capability refusals, the caps, two accounts and the same-version comparison.
- Browser (Chromium and WebKit, mock backend): history, comparison, version mismatch, cross-node comparison, confirmation,
  progress, cancel, full disk, restart, disabled states and account isolation.
