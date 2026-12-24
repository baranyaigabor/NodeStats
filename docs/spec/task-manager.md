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

## Extended process actions (`processAction`, TM5)

`processAction` extends the Task Manager with graceful quit, force quit, suspend/resume, priority changes, tree scope, and
local-only reveal-file support while keeping `processForceQuit` for older agents:

- **Command:** `processAction` with `{ pid, started, action: "quit" | "forceQuit" | "suspend" | "resume" | "setPriority", scope: "process" | "tree", priority?: "low" | "belowNormal" | "normal" }`.
  `priority` is required for `setPriority` and forbidden for all other actions; `high`/`realtime` are rejected.
- **Capability & feature gate:** requires `processKill` (family `process`) and a live control channel. Agents advertise
  `"processAction.v1"` in `hello.features`. `GET /api/monitor/nodes/:id/tasks` returns `processActionSupported`, and
  `POST /api/monitor/nodes/:id/tasks/action` returns `409` `PROCESS_ACTION_UNSUPPORTED` if the connected agent lacks it.
  Older agents fall back to Force quit via legacy `processForceQuit`.
- **Platform behavior (re-verifies `can_quit_in` + start identity right before every signal):**
    - `quit`: macOS attempts `NSRunningApplication.terminate` via AppKit (no Apple Events / Automation prompt; falls back to
      `SIGTERM` for non-GUI or prohibited helper processes); Linux uses `pidfd_send_signal(SIGTERM)`; Windows sends `WM_CLOSE`
      to visible top-level windows (returning `notSupported` with reason in session 0 or for windowless processes). Waits up
      to 5 seconds and returns `exited` or `stillRunning` without auto-escalating.
    - `forceQuit`: `SIGKILL` (Linux via `pidfd`) / Windows `TerminateProcess`.
    - `suspend` / `resume`: `SIGSTOP` / `SIGCONT` (Linux via `pidfd`) / Windows `NtSuspendProcess` / `NtResumeProcess`.
      Suspending the agent, the NodeStats desktop app, or anything matched by `protected_executable` is denied.
    - `setPriority`: Unix `setpriority` (`low` = 19, `belowNormal` = 10, `normal` = 0); Windows `SetPriorityClass`. On Unix,
      lowering succeeds for normal users while raising back up returns `denied` with an explanation.
- **Tree scope (`scope: "tree"`):** collects descendants before the first signal (guarding against cycles and reused parent
  PIDs), acts on parent first, then re-scans for newly spawned children up to 3 passes. Each member passes its own
  `can_quit_in` and start-identity check. Returns `{ status, counts: { done, skipped, failed }, reason? }`.
- **Local desktop & Show file:** `LocalCommand::ProcessAction` shares the exact same Rust execution path on a worker thread
  over IPC `desktop:local-process-action` (`localProcessAction`). `Show in Finder / Explorer / file manager` is local-only:
  the renderer sends only `(pid, started)` via `desktop:local-show-process-file` (`showLocalProcessFile`), the main process
  queries `LocalCommand::ProcessPath` for the verified live executable path, and invokes `shell.showItemInFolder(path)`.
- **UI:** row actions menu and details panel expose Quit, Force quit, Quit tree, Force quit tree, Suspend/Resume, Priority,
  and local-only Show file. Stopped rows show a **Suspended** badge and direct **Resume** button. Tree dialogs list affected
  descendants, Suspend dialogs note processes stay suspended when NodeStats closes, Unix priority changes warn before lowering,
  `stillRunning` offers an explicit Force quit button, and elevated agents (`engineDenied`) explain why actions are disabled.

## On-demand process details (`processDetails`, TM7)

`processDetails` inspects one process on demand without continuous collection:

- **Capability & feature gate:** read-only capability `processRead` (NOT in `WRITE_CAPABILITIES`, so `read_only = true` still
  allows it; agent maps it to `allow_task_management` and does not require `EngineKind::Processes`). Runs in its own command
  family `processRead`, so reading details never blocks or queues behind `processForceQuit` or `processAction`. Agents
  advertise `"processDetails.v1"` in `hello.features`.
- **Target check:** verifies `(pid, started)` before and after reading (returning `reason: "gone"` for every field on mismatch
  or exit). Server `labelOf` allows inspecting `canQuit: false` processes in both `task_state` and fresh `taskList`.
- **Value-or-reason contract (`ProcessDetailsSchema`):** every field (`threads`, `openFiles`, `ports`, `container`, `service`,
  `exe`, `command`, `priority`) returns `{ ok: true, value }` or `{ ok: false, reason: "permission" | "unsupported" | "gone" }`.
  `container` and `service` use `value: null` when the source was read cleanly and no container/service owns the process.
- **Privacy gates (Decision D7):**
    - Command lines always pass through `redact_command`. Environment variables are never read.
    - Open file paths (first 50) are returned **only** for `LocalCommand::ProcessDetails` (`desktop:local-process-details` /
      `localProcessDetails`). Remote `processDetails` sends the open file `count` only (never paths).
    - Remote `ports` additionally require `networkInventory` (`allow_network_inventory`); without it, `ports` returns
      `{ ok: false, reason: "permission" }`.
- **Per-platform readers (`client/src/tasks/details/`):**
    - **macOS:** `proc_pidinfo(PROC_PIDTASKINFO)` threads, `PROC_PIDLISTFDS` (+ `PROC_PIDFDVNODEPATHINFO` locally),
      `PROC_PIDFDSOCKETINFO` IPv4/IPv6 TCP/UDP sockets, `container` `unsupported`, `launchctl list` service label by PID,
      `proc_pidpath` exe, redacted cmdline, `getpriority`.
    - **Linux:** `/proc/<pid>/status` `Threads`, `/proc/<pid>/fd` count (+ first 50 local symlink targets), socket inodes +
      `/proc/net/{tcp,tcp6,udp,udp6}`, `/proc/<pid>/cgroup` container (reusing `drilldown::container_group`, linking Docker
      containers to `workload.docker.<shortId>`) and systemd `.service` unit, `/proc/<pid>/exe`, redacted `/proc/<pid>/cmdline`,
      `/proc/<pid>/stat` nice value.
    - **Windows:** `Toolhelp32` thread snapshot, `GetProcessHandleCount` (paths `unsupported`), `GetExtendedTcpTable` /
      `GetExtendedUdpTable` IPv4/IPv6, `container` `unsupported`, Service Control Manager (`EnumServicesStatusExW`) by PID,
      `QueryFullProcessImageNameW` exe, redacted cmdline, `GetPriorityClass`.
- **API & UI:** `POST /api/monitor/nodes/:id/tasks/details` submits a request,
  `GET /api/monitor/nodes/:id/tasks/details/:commandId` returns status and validated `details`, and `GET .../tasks` reports
  `processDetailsSupported`. `TaskDetailsPanel.tsx` fetches once on selection and refreshes every 5 seconds while open
  (aborting immediately on close/deselect), displays clear reason labels, links Docker containers to their workload page, and
  stays hidden on older remote agents without `processDetails.v1`.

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
- **`processSample` section (TM6):** selects the union of the top 25 by CPU, top 15 by memory, top 10 by disk (read + written,
  non-zero only), and top 10 by network (received + sent per second, non-zero only), capped safely under `MAX_SECTION_BYTES`,
  and reports `selection: { cpu: 25, memory: 15, disk: 10, network: 10 }` alongside `limit: 60`. `desktop_local` now registers
  `ProcessSampler` so local desktop also records `processSample`.
- **Stored process history (TM6):**
    - Shared pure minute aggregation in `shared/src/process-history-core.cts` (re-exported from `shared/src/process-history.ts`
      and loaded via `desktop/src/process-history.cjs`) groups rows by `appName || name` and keeps at most **40 entries per UTC
      minute**: `{ name, cpuAvg, cpuPeak, memoryPeak, diskBytes, networkBytes, maxProcesses, seenSamples }` plus `sampleCount`.
      Command lines, paths, PIDs, and user names are never stored (Decision D4). `cpuAvg` is computed over `seenSamples`.
    - **Backend:** `monitor_process_minute(node_id, bucket_start, sample_count, rows)` (migration `0027_process_history`), fed
      by `ProcessSampleSink` (`backend/src/monitor/processes/process-sample-sink.ts`). Retention is controlled by
      `NODESTATS_PROCESS_HISTORY_DAYS` (1..30, default `7`) via `expireProcessHistory` in `rollup-steps.ts`. Account-scoped read
      API: `GET /api/monitor/nodes/:id/processes/history?from=<iso>&to=<iso>[&name=<name>][&limit=<n>]`.
    - **Desktop:** `process_minutes(bucket_start INTEGER PRIMARY KEY, sample_count INTEGER, rows TEXT)` in
      `local-history.sqlite` (7-day retention), fed by `local-collector.cjs` on fresh `processSample` events and exposed via
      `desktop:local-process-history` (`localProcessHistory`).
    - **UI:** the **History** tab (`TaskHistoryTab.tsx`) offers presets, a minute picker, top list with coverage
      (`seenSamples / totalSamples`), per-entry drilldown charts with explicit gaps (`present: false`), and explicit
      `"Not among the busiest"` wording for missing entries (never zero). Host CPU and memory charts include a
      `"Show processes at this time"` button opening Task Manager on the History tab focused on that minute.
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
- **UI and actions (`serviceControl` / `startupItemAction`, TM9):** `TaskStartupTab.tsx` provides scope/status filtering,
  search, `partialReasons` alerts, capability-off guidance, enable/disable switches, and service start/stop/restart controls.
    - **Capability:** write capability `serviceControl` (`allow_service_control` / `NODESTATS_ALLOW_SERVICE_CONTROL`), off by
      default (`false`) on both `Host` and `DesktopLocal`, and blocked by `read_only = true`.
    - **Command & feature gate:** `startupItemAction` (`{ id, action: "enable" | "disable" | "start" | "stop" | "restart" }`)
      in family `startup`, requiring the control channel and `startupItemAction.v1` in `hello.features`. Exposed via
      `GET /api/monitor/nodes/:id/startup-items/control`, `POST /api/monitor/nodes/:id/startup-items/action`, and
      `GET /api/monitor/nodes/:id/startup-items/actions/:commandId`. Older agents without `startupItemAction.v1` keep controls
      hidden/read-only.
    - **Safety rules (never delete, never elevate):** protection rules are re-verified right before acting (refusing system
      scope with `"Needs administrator rights"`, NodeStats itself, `/System/*`, Windows core services, and SSH/network/firewall
      units on remote nodes). After executing, the agent re-reads the item's live state and returns `observed: { enabled,
running, pid }` — never the requested state.
    - **Platform mutations:**
        - **macOS:** `launchctl enable|disable|kickstart|kill SIGTERM|kickstart -k` in the user domain (`gui/<uid>`, fallback
          `user/<uid>`).
        - **Linux:** `systemctl --user enable|disable|start|stop|restart -- <unit>` for user units; atomic `Hidden=true`/`false`
          toggle in `~/.config/autostart/*.desktop` (also resetting `X-GNOME-Autostart-enabled=false` to `true` when enabling).
        - **Windows:** flips byte 0 (`0x02` enabled / `0x03` disabled) of `HKCU\...\Explorer\StartupApproved\{Run,StartupFolder}`
          while preserving trailing bytes.
    - **Desktop confirmation:** `desktop:local-startup-action` (`localStartupAction`) prompts with a native Electron
      `dialog.showMessageBox` confirmation dialog before sending `LocalCommand::StartupItemAction` to the collector.
