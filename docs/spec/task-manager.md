# Task Manager

This document specifies the Task Manager behavior implemented in the agent and desktop bridge. It covers complete process
snapshots, totals, process start identities, direct kill resolution, and legacy remote compatibility (TM1).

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
  network on Linux/macOS, GPU and ETW network on Windows) are requested for the kept rows whose kernel start identity was read. On Linux, the
  existing descriptor scan budget (`100 ms`) bounds work so the busiest rows (first after sorting) are read first.

## Windows per-process network (ETW)

`client/src/windows/process_network.rs` mirrors `client/src/windows/process_gpu.rs` to populate the existing
`networkReceivedPerSec` and `networkSentPerSec` fields on Windows without changing the snapshot wire format:

- **Source:** real-time ETW session named `NodeStatsProcessNetwork` subscribed to `Microsoft-Windows-Kernel-Network`
  (`{7dd42a49-5329-4832-8dfd-43d979153a88}`) with keywords `0x10` (IPv4) and `0x20` (IPv6). Parses TCP and UDP send/receive
  data events (`10, 11, 26, 27, 42, 43, 58, 59`) carrying little-endian `PID` (`u32`, offset `0`) and `size` (`u32`, offset `4`).
  Control events (connect, disconnect, accept, retransmit) are ignored so traffic is not double-counted.
- **Lifecycle:** starts lazily on the first `ProcessNetwork::read` call, refreshes every `1 s`, expires cached snapshots after
  `3 s`, stops the session cleanly after `65 s` without reads (`ACTIVE_FOR`, matching `process_gpu.rs` and macOS remote idle),
  and stops any leftover `NodeStatsProcessNetwork` session from a prior crash before starting a new one. Dropping `ProcessNetwork`
  signals the worker to stop and tear down the ETW session.
- **PID + start identity:** events and rates are keyed by `(pid, started)` using the `GetProcessTimes` creation `FILETIME`
  identity. Session `WNODE_HEADER.ClientContext` is set to `2` (system time / `FILETIME`, 100 ns ticks) so events whose timestamp
  precedes the current process's creation time are dropped, preventing delayed events or reused PIDs from being misattributed.
- **Privileges and unavailability:** starting a real-time ETW session requires administrator rights, membership in
  `Performance Log Users`, or a system service account. If `ControlTraceW`, `StartTraceW`, or `EnableTraceEx2` fails with
  `ERROR_ACCESS_DENIED` (`5`) or `ERROR_PRIVILEGE_NOT_HELD` (`1314`), `ProcessNetwork` transitions once to
  `Availability::Unavailable(UnavailableReason::NeedsAdmin)`, logs the transition, and exposes
  `unavailable_reason() == Some("Needs administrator rights")` for diagnostics/future UI instead of silently dropping data.
  Other session errors are surfaced as `ETW session unavailable (error <code>)` and retried every `30 s`.
- **Partial readings (lost events):** each interval queries `EVENT_TRACE_PROPERTIES` (`EventsLost`, `LogBuffersLost`,
  `RealTimeBuffersLost`) combined with the consumer's `EVENT_TRACE_LOGFILEW.EventsLost` via `max` to avoid double-counting.
  When the per-interval delta is non-zero (including after a counter reset), `NetworkSnapshot::partial()` is `true` and
  `lost_events()` reports the dropped count.
- **Windows 11 verification status:** provider GUID, event IDs, payload offsets, `ClientContext = 2` timestamp units, and
  elevated service vs. unelevated desktop behavior must still be verified on a real Windows 11 host.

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
  with HTTP 400.
- **`processSample` section:** keeps its existing `PROCESS_SAMPLE_LIMIT` (`25`) cut in `client/src/process_sample.rs`.
- **Local desktop (`LocalCommand::Processes`):** writes `{ id, processes, totals, truncated }` as a single newline-delimited
  JSON line with all rows up to `MAX_PROCESSES` (`4096`). The desktop bridge reads stdout with `readline.createInterface`,
  which imposes no fixed `maxBuffer` limit and handles multi-chunk lines with 1,000+ rows cleanly. `localCollector.tasks()`
  forwards `available`, `processes`, `job`, and when present `totals` and `truncated`.

## Startup items (read-only, TM8)

The **Startup** tab in the Task Manager displays startup items and services reported by the slow-tier `startupItems` section
(`shared/src/sections/startup-items.ts`, `client/src/startup_items/`).

- **Capability:** gated by the read capability `startupInventory` (`allow_startup_inventory` /
  `NODESTATS_ALLOW_STARTUP_INVENTORY`). It is `false` by default on remote host agents (`EntryPoint::Host`), `true` by default
  on the local desktop collector (`EntryPoint::DesktopLocal`), and unaffected by `read_only` mode.
- **Section payload (`StartupItemsPayloadSchema`):** `platform`, `items` (capped at `512` and budgeted to fit
  `SECTION_BUDGET_BYTES`), `partialReasons: string[]`, optional `total` and `truncated`. Each item has a deterministic `id`,
  `name`, `kind` (`launchAgent`, `launchDaemon`, `systemdUnit`, `xdgAutostart`, `registryRun`, `startupFolder`,
  `windowsService`, `scheduledTask`), optional `publisher`, optional `path`, `scope` (`user` | `system`), `enabled`,
  `running`, optional `pid`, `changeable`, and optional `changeReason`.
- **Platform sources (no root/elevation requested):**
    - **macOS:** `~/Library/LaunchAgents`, `/Library/LaunchAgents`, `/Library/LaunchDaemons`, `launchctl print-disabled`
      overrides (`gui/<uid>`/`user/<uid>` and `system`), and `launchctl list` PIDs. Unreadable directories, plist parse errors,
      or failed `launchctl` probes are listed in `partialReasons`. The UI notes that Login Items added through System Settings
      cannot be read reliably without root and links to System Settings → General → Login Items.
    - **Linux:** `systemctl` system and user units (`list-unit-files`, `list-units`, `MainPID`) and XDG autostart `.desktop`
      files (`~/.config/autostart` or `$XDG_CONFIG_HOME/autostart`, `/etc/xdg/autostart`).
    - **Windows:** `HKCU`/`HKLM`/`HKLM\WOW6432Node` Run keys, user/common Startup folders, `StartupApproved` byte flags,
      automatic `Win32_Service` entries, and logon scheduled tasks (`MSFT_TaskLogonTrigger`) via PowerShell.
- **Protection rules:** `changeable` is `false` with a `changeReason` for NodeStats itself, `/System/*` paths, Windows core
  services, SSH/network/firewall units on remote nodes, and system-scoped items (`"Needs administrator rights"`).
- **Read-only UI:** `TaskStartupTab.tsx` provides scope/status filtering, search, `partialReasons` alerts, capability-off
  guidance, and read-only rows. Write actions (`serviceControl` / `startupItemAction`) are deferred to TM9.
