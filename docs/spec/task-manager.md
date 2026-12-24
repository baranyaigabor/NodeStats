# Task Manager

This document specifies the Task Manager behavior implemented in the agent, desktop bridge, and backend. It covers complete
process snapshots, totals, process start identities, direct kill resolution, legacy remote compatibility (TM1), and the
on-demand remote complete process list (TM3).

## Process snapshot (`Tasks::snapshot`)

`Tasks::snapshot()` in `client/src/tasks.rs` enumerates every OS process with a PID in `1..=i32::MAX` and returns:

```text
TaskSnapshot {
  processes: TaskProcess[],   // sorted by cpu desc, memory desc, pid asc; capped at MAX_PROCESSES (4096)
  totals: {
    count: u32,               // total processes seen before capping
    running: u32,             // processes with status "Running"
    sleeping: u32,            // processes with status "Sleeping" or "Idle"
    cpu: f64,                 // sum of finite non-negative CPU percentages before capping
    memory: u64,              // sum of RSS bytes before capping, clamped to MAX_JS_SAFE_INT
  },
  truncated: bool,            // true iff more than MAX_PROCESSES (4096) processes existed
}
```

- **Totals before cut:** `totals` is computed over the full enumerated set before sorting or applying `MAX_PROCESSES`.
- **Sorting and safety cap:** rows are sorted by `cpu` descending, `memory` descending, then `pid` ascending. Only if the
  count exceeds `MAX_PROCESSES` (`4096`) are rows dropped and `truncated` set to `true`.
- **Resource counters:** per-process disk I/O totals and deltas (`ProcessIo::sample`) and platform resource readings (GPU and
  network on Linux/macOS, GPU on Windows) are requested for the kept rows whose kernel start identity was read. On Linux, the
  existing descriptor scan budget (`100 ms`) bounds work so the busiest rows (first after sorting) are read first.

## Start identity (`started`)

`platform::identity(pid)` is read for every enumerated row where the OS permits it, not only for rows where `canQuit` is true:

- **macOS:** `proc_pidinfo(PROC_PIDTBSDINFO)` start time in microseconds (`pbi_start_tvsec * 1_000_000 + pbi_start_tvusec`).
- **Linux:** field 22 (`starttime`) from `/proc/<pid>/stat` (parsed after the final `)`).
- **Windows:** `GetProcessTimes` creation `FILETIME` combined into a `u64`.

When `platform::identity(pid)` succeeds, `started` holds that kernel start identity string (and `canQuit` reflects
`can_quit_in`). When it cannot be read, `started` falls back to `sysinfo::Process::start_time()`, `canQuit` is `false`, and the
row is excluded from identity-keyed I/O and platform resource sampling.

## Direct target resolution for force quit

Force quit never looks up a target inside a previously captured or truncated process list:

- **`Tasks::force_quit(command, authority)`** validates policy (`Capability::ProcessKill`, `EngineKind::Processes`, expiry),
  rejects PIDs outside `2..=i32::MAX` or non-numeric `started`, and compares `platform::identity(pid)` against `started`.
- It then refreshes a fresh `sysinfo::System` containing the target process, the agent's own process, and the agent's ancestor
  chain (up to 128 hops) and runs `can_quit_in` (non-elevated account, matching owner UID/EUID, not self or an ancestor,
  absolute executable path not under a protected path).
- Immediately before signaling, the platform layer verifies the start identity again (`pidfd_open` + identity re-check +
  `pidfd_send_signal` on Linux, identity re-check + `kill` on macOS, `OpenProcess` + `GetProcessTimes` check +
  `TerminateProcess` on Windows). A reused or changed PID returns `unavailable`.
- **`ProcessForceQuit::execute`** (`client/src/control/executors/process.rs`) authorizes preflight, re-authorizes, and calls
  `Tasks::new().force_quit(command, &authority)` directly without sleeping for CPU settle or capturing full snapshots.
- **Desktop `forceQuit`** (`desktop/src/local-collector.cjs`) sends `{ type: 'forceQuit', id, pid, started }` straight to the
  local collector without re-fetching or searching `processes`. It uses the cached display name from the last `tasks()` call
  if available, or `Process <pid>` otherwise.

## Compatibility and transport

- **Legacy remote sample (`sample.tasks.processes`):** explicitly truncated to `LEGACY_TASK_LIMIT` (`200`) rows in
  `client/src/main.rs` so older servers validating `MonitorTaskReportSchema.processes` (`.max(200)`) never reject the sample
  with HTTP 400. It remains populated even when `taskList` is sent so force quit checks and memory watches stay compatible.
- **On-demand remote complete list (TM3):**
    - `GET /api/monitor/nodes/:id/tasks` renews a 15-second Redis viewer lease keyed at `monitor:tasks:lease:<nodeId>` (degrading
      to an in-memory map if Redis is unavailable). Unauthorized or unsupported nodes return `404` without renewing the lease.
    - While the lease is active for a native host node, `POST /api/monitor/samples` returns `taskList: "full"` in
      `MonitorIngestResultSchema`. That field is also proof that the server accepts `taskList`: without it, the agent never sends
      more than the legacy 200-row `tasks` field. Once the lease expires and the server omits `taskList: "full"`, the agent stops
      sending `taskList`.
    - When `taskList: "full"` is active, the agent attaches top-level `taskList: { processes, totals, truncated }` with lean rows
      that omit `exe`, `command`, and `virtualMemory` (fetched on demand in TM7). `taskList` is capped at **1 MB**
      (`TASK_LIST_MAX_BYTES` = `1_048_576`) serialized before compression; rows beyond the cap are dropped from the end (least busy
      first) and `truncated` is set to `true` while `totals` retains the pre-cut counts. `taskList` is reserved in
      `RESERVED_SECTION_NAMES` so the sample section registry ignores it.
    - `MonitorSampleSchema` parses `taskList` tolerantly (`.optional().catch(undefined)`), so a malformed payload is ignored
      without rejecting telemetry samples. Oversized (`> 1 MB`) payloads are likewise skipped on ingest.
    - The server upserts the latest lean list into its own table `monitor_node_task_list(node_id PK FK -> monitor_node ON DELETE
CASCADE, collected_at timestamptz, payload jsonb)` (never bloating `monitor_node`). Rows older than **60 seconds**
      (`MONITOR_TASK_LIST_MAX_AGE_MS`) count as unavailable and are pruned in batches of 1,000 by `expireTaskLists` in
      `backend/src/monitor/rollup/rollup-steps.ts`.
    - `GET /api/monitor/nodes/:id/tasks` serves a fresh (`<= 60s`) `monitor_node_task_list` row with `available: true`,
      `complete: true`, `lean: true`, `totals`, and `truncated`, falling back to `monitor_node.task_state` when no fresh row
      exists (for example, old agents or right after the lease opens).
    - Target validation in `backend/src/monitor/control/command-gate.ts` (`labelOf`) checks fresh `monitor_node_task_list` rows
      in addition to `monitor_node.task_state` (loaded by `CommandService` for `processForceQuit`), so remote Force quit works on
      `canQuit: true` processes outside the top 200 while still rejecting `canQuit: false` and mismatched `started` identities.
- **`processSample` section:** keeps its existing `PROCESS_SAMPLE_LIMIT` (`25`) cut in `client/src/process_sample.rs`.
- **Local desktop (`LocalCommand::Processes`):** writes `{ id, processes, totals, truncated }` as a single newline-delimited
  JSON line with all rows up to `MAX_PROCESSES` (`4096`). The desktop bridge reads stdout with `readline.createInterface`,
  which imposes no fixed `maxBuffer` limit and handles multi-chunk lines with 1,000+ rows cleanly. `localCollector.tasks()`
  forwards `available`, `processes`, `job`, and when present `totals` and `truncated`.
