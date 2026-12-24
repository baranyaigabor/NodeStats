# Task Manager upgrade

Status: ready to hand out, 2026-12-24. The owner approved D3 on 2026-12-24. For the other [decisions](#decisions) workers follow
the recommendation unless the owner changes it here.

Sister plan: [`app_upgrade.md`](app_upgrade.md). It depends on TM6 of this plan, see [Shared rules](#rules-for-the-orchestrator).

## Goal

| #   | Feature                        | Result for the user                                                                            |
| --- | ------------------------------ | ---------------------------------------------------------------------------------------------- |
| 1   | Complete process list          | Every process is listed, searchable and counted. Today the list stops at 200.                  |
| 2   | Tree and app grouping          | Chrome is one row with summed CPU and memory that opens into its processes.                    |
| 3   | Graceful quit                  | "Quit" lets a process save and exit. "Force quit" stays. Both can include the child processes. |
| 4   | History                        | A live chart of the selected process, and "what loaded this machine at 14:32?".                |
| 5   | More detail                    | Threads, open files, ports, container and service of the selected process.                     |
| 6   | More actions                   | Priority, suspend and resume, show the file in Finder, Explorer or the file manager.           |
| 7   | Startup items and services     | What starts with the machine, with a switch to turn it off and on again.                       |
| 8   | Per-process network on Windows | The Network column has values on Windows.                                                      |

Everything works in the local desktop view and on remote nodes, except "show the file", which is local only.

## What exists today

| Building block             | Where                                                                                                                          |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| Process snapshot and kill  | `client/src/tasks.rs`, `client/src/tasks/macos.rs`, `client/src/tasks_linux.rs`                                                |
| Local commands             | `LocalCommand::{Processes, ForceQuit}` in `client/src/main.rs`                                                                 |
| Local bridge               | `desktop/src/local-collector.cjs` (`tasks`, `forceQuit`), IPC in `desktop/src/main.cjs`                                        |
| Remote command             | `processForceQuit`: `client/src/control/executors/process.rs`, `backend/src/monitor/control/`, `shared/src/monitor-control.ts` |
| Remote list                | `tasks` of every sample, stored in `monitor_node.task_state`, read by `GET nodes/:id/tasks`                                    |
| Busiest processes          | `processSample` section, top 25 by CPU: `client/src/process_sample.rs`                                                         |
| Wire schemas               | `shared/src/monitor-tasks.ts`, `shared/src/monitor-sections.ts`                                                                |
| UI                         | `frontend/src/components/monitor/NodeTasks.tsx` (1164 lines), standalone `frontend/src/app/tasks/page.tsx`                     |
| Ports per process          | `client/src/listeners.rs` (opt-in `networkInventory`), owners carry pid and `started`                                          |
| Container of a pid (Linux) | `client/src/host/memory_breakdown/drilldown.rs`                                                                                |
| Service managers           | `client/src/host/failed_services/` (systemd, launchd, Windows services), read only                                             |
| Capability recipe          | Commit `2d90a1b3` added `allow_stress`; its file list is the checklist for a new capability                                    |

## Traps found in the code

Read these before starting. Each one breaks something silently.

1. **The kill path uses the truncated list.** `Tasks::snapshot()` keeps 200 rows, and `ProcessForceQuit::execute`,
   `Tasks::execute` and the desktop `forceQuit` all look the target up in such a snapshot. Listing more rows without changing this
   gives rows whose Force quit always answers "unavailable". The target must be resolved by pid and start identity.
2. **More than 200 rows stops an old setup.** `MonitorTaskReportSchema.processes` is `.max(200)`, so an older server rejects the
   whole sample with HTTP 400, and the agent **exits** on a 4xx (`client/src/main.rs`, "The server rejected this sample").
   The agent may send more only after the server said it can take it.
3. **The server checks the target against `task_state`.** `labelOf` in `command-gate.ts` refuses a target that is not in the
   stored list. It must read the complete list too.
4. **`started` has two meanings.** It is the kernel start identity for rows with `canQuit`, and the start time in seconds for
   the others. Details of a process the user cannot quit need the identity on every row.
5. **`processSample` is partial.** A process that is missing from it did not necessarily exit or drop to zero.
6. **Elevated agents refuse to signal by design** (`can_signal`): root on Unix, an elevated token on Windows. This stays. The UI
   has to say why the actions are missing on such a node.
7. **GUI apps and SIGTERM.** On macOS SIGTERM ends most GUI apps without the save dialog. Graceful quit needs the app route.

## Design

### 1. Complete list

**Agent.** `Tasks::snapshot()` returns every process, capped at 4096 as a safety limit. A new type carries the totals:

```text
TaskSnapshot { processes, totals: { count, running, sleeping, cpu, memory }, truncated }
```

- Totals are computed before any cut. "Processes" and the memory sum come from them.
- Callers that need fewer rows cut explicitly: the legacy sample at 200, `processSample` by its own rule (see 4).
- `platform::identity` is filled for every row where it can be read. `started` is always the identity when known.
- Per-process disk counters are now read for every process. Measure the cost on a machine with about 800 processes (the
  reference Mac had 790 when this plan was written).

**Local desktop.** The list goes over standard output as today, with all rows and the totals. No server limits apply.

**Remote.** The complete list is sent only while someone looks at it, because the normal sample goes out every 2 seconds:

- `GET nodes/:id/tasks` renews a viewer lease of 15 seconds for the node, kept in Redis so every API process sees it.
- While the lease is active the ingest response carries `taskList: "full"`. That field is also the proof that the server accepts
  the new format. Without it the agent keeps sending the current 200 rows.
- The agent then adds a new top-level field `taskList` with lean rows. `exe`, `command` and `virtualMemory` are left out and
  come with the details (5). The legacy `tasks` field stays, because the force quit check and the memory watches read it.
- The server stores it in its own table `monitor_node_task_list` (one row per node, replaced), not in `monitor_node`, whose row is
  locked and rewritten by every sample. Rows older than 60 seconds count as unavailable and are deleted by the retention job.
- The body limit of the API is 2 MB. Cap `taskList` at 1 MB before compression, drop the least busy rows beyond it and set
  `truncated`.

Search over path and command line works on the local list. For a remote node the search covers name, app, pid, user and status,
and the placeholder text says so.

**UI.** Virtualize the table body, since 800 or more live rows redraw every second. The header shows the real count, and
"Showing N of M" only when `truncated` is set.

### 2. Tree and app grouping

A segmented control offers **List**, **Apps** and **Tree**. The choice is remembered per device.

- **Apps** groups by `appName`. Processes without one join the group of their nearest ancestor that has an `appName`,
  otherwise they group by `name`. Nothing joins pid 1.
- **Tree** follows `parentPid`. A row whose parent is missing or started later than the child is a root (reused pid).
  Cycles must not hang the view.
- A group row shows the sum of CPU, memory, GPU, network and disk plus the number of processes. A sum with unknown members is
  marked as a lower bound. Memory sums count shared pages more than once, and the tooltip says so.
- Sorting works on the group values. Open groups stay open across refreshes, keyed by pid and `started`.
- A filter keeps the ancestors of a match visible but dimmed.
- Keyboard: `treegrid` role, left and right arrow close and open, up and down move.

The grouping is a pure module (`task-tree.ts`) with its own tests.

### 3 and 6. Process actions

One new command kind for everything, next to the old one:

```text
processAction { pid, started, action: "quit" | "forceQuit" | "suspend" | "resume" | "setPriority",
                scope: "process" | "tree", priority?: "low" | "belowNormal" | "normal" }
```

- Capability: `processKill`, family `process`. It needs the control channel. The agent lists `processAction.v1` in
  `hello.features`; for an older agent the UI offers only Force quit through `processForceQuit`.
- Locally: `LocalCommand::ProcessAction` with the same arguments and the same Rust implementation.
- `monitor_command.kind` has no check constraint, so the command itself needs no migration.
- Every action runs the checks of `can_quit_in` and compares the start identity right before acting, as force quit does.

| Action        | macOS                                                 | Linux                 | Windows                             |
| ------------- | ----------------------------------------------------- | --------------------- | ----------------------------------- |
| `quit`        | App: `NSRunningApplication.terminate`. Other: SIGTERM | SIGTERM through pidfd | `WM_CLOSE` to its top-level windows |
| `forceQuit`   | SIGKILL                                               | SIGKILL through pidfd | `TerminateProcess`                  |
| `suspend`     | SIGSTOP                                               | SIGSTOP through pidfd | `NtSuspendProcess`                  |
| `resume`      | SIGCONT                                               | SIGCONT through pidfd | `NtResumeProcess`                   |
| `setPriority` | `setpriority`                                         | `setpriority`         | `SetPriorityClass`                  |

- **Quit** waits up to 5 seconds and answers `exited` or `stillRunning`. With `stillRunning` the UI says that the app may be
  asking to save, and offers Force quit. It never escalates by itself.
- A Windows process without a window, or an agent running as a service in session 0, answers `notSupported` with the reason.
- **Tree.** The agent collects the descendants before the first signal, because children lose their parent when it exits. It then
  acts on the parent first, looks again for new children, at most three passes. Each member passes its own checks. The result
  lists `done`, `skipped` and `failed` counts. The dialog shows the processes that are affected.
- **Suspend** is refused for the agent, the desktop app and everything `protected_executable` covers. The row gets a
  "Suspended" badge and a Resume button. Suspended processes stay suspended when NodeStats closes, and the dialog says so.
- **Priority.** On Unix a normal user can lower the priority but usually not raise it again. The dialog warns before lowering,
  and a refused raise says why. There is no "high" or "realtime".
- **Show the file.** Desktop only. The renderer sends pid and `started`, never a path. The main process gets the path from the
  collector and calls `shell.showItemInFolder`.
- Destructive actions keep a confirmation. Resume, priority and show the file need none.

Verify early on macOS, on a build that is signed like the released one: does `NSRunningApplication.terminate` called from the
collector work without an Automation permission prompt? If not, call it from the Electron side or fall back to SIGTERM with a
warning in the dialog.

### 4. History

**Live chart.** `NodeTasks` keeps the last 5 minutes of CPU and memory of all listed processes in a ring buffer in the browser. The
details panel draws the selected process. No server work.

**Stored history.** It answers which processes were busy at a given minute.

- `processSample` changes its choice from "top 25 by CPU" to the union of the top 25 by CPU, top 15 by memory, top 10 by disk and
  top 10 by network, and reports the rule in the section. The schema already allows 200 rows.
- A sink of the section adds each sample to one row per node and minute: `monitor_process_minute(node_id, bucket_start, rows)`.
  It follows the sink pattern of `drift-sinks.ts`.
- One entry per app or process name: average and peak CPU, peak memory, disk and network bytes, process count, number of samples
  it was seen in. At most 40 entries per minute. No command lines, paths or user names.
- Kept for 7 days by default (`NODESTATS_PROCESS_HISTORY_DAYS`, 1 to 30). Estimate the size from a real node before release and
  write it into `docs/DATABASE.md`.
- Averages are over the samples the process was seen in. The UI shows the coverage and says "not among the busiest" for a
  missing process, never zero.
- `GET nodes/:id/processes/history?from&to` returns the top list of a window, and `&name=` returns the series of one entry.
- The desktop keeps the same data in `local-history.sqlite` (table `process_minutes`) through the same shared aggregation code.
  The local collector does not register the section today, so it has to be produced there as well.

**UI.** A History tab with a time picker and the top list of the chosen range. The CPU and memory charts of the host get "Show
processes at this time", which opens the tab at that minute.

### 5. More detail

A new on-demand request per process. Nothing here is collected continuously.

- Local: `LocalCommand::ProcessDetails { id, pid, started }`. Remote: command kind `processDetails` over the control channel,
  gated by a new control capability `processRead`, whose agent-side grant is `allow_task_management`. It is a read, so it stays
  allowed in read-only mode.
- It is its own command family, so reading details never blocks a kill. The UI asks once on selection and every 5 seconds while the
  panel is open.

| Field                        | macOS                         | Linux                        | Windows                          |
| ---------------------------- | ----------------------------- | ---------------------------- | -------------------------------- |
| Threads                      | `proc_pidinfo` task info      | `/proc/<pid>/status`         | `Toolhelp32` snapshot            |
| Open files (count, first 50) | `PROC_PIDLISTFDS`             | `/proc/<pid>/fd`             | Handle count only                |
| Ports, connection count      | Socket file descriptors       | fd inodes and `/proc/net`    | `GetExtendedTcpTable`, UDP table |
| Container                    | No (runs in a VM)             | cgroup, reuse `drilldown.rs` | No                               |
| Service                      | `launchctl list` label by pid | systemd unit from the cgroup | Service Control Manager by pid   |
| Full path, command, priority | Yes                           | Yes                          | Yes                              |

- Every field is a value or a reason (`permission`, `unsupported`, `gone`), never an empty value that looks like "none".
- The command line goes through `redact_command`. Environment variables are never read.
- Remote file paths and ports are sensitive. File paths are sent only locally, a remote node sends the count. Remote ports
  additionally need `networkInventory`, which already guards them today.
- The container links to its workload page.

### 7. Startup items and services

A new tab **Startup** in the Task Manager, fed by a slow section `startupItems` and a command `startupItemAction`.

| Platform | Read                                                                                       | Change                                                |
| -------- | ------------------------------------------------------------------------------------------ | ----------------------------------------------------- |
| macOS    | `~/Library/LaunchAgents`, `/Library/LaunchAgents`, `/Library/LaunchDaemons`, disabled list | `launchctl enable` and `disable` in the user domain   |
| Linux    | systemd system and user units, XDG autostart                                               | `systemctl --user enable` and `disable`, XDG `Hidden` |
| Windows  | Run keys, Startup folders, `StartupApproved`, automatic services, logon tasks              | `StartupApproved` of the current user                 |

- An item has: stable id, name, kind, publisher or path, scope (`user` or `system`), enabled, running, pid and `changeable` with a
  reason. Missing sources are named in `partialReasons`.
- macOS login items added through System Settings cannot be read reliably without root. The tab says so and links to the Login
  Items settings.
- Actions: `enable`, `disable`, and for services `start`, `stop`, `restart`. Items are switched off, **never deleted**.
- NodeStats never asks for elevation here. System items are shown read-only with "Needs administrator rights".
- New write capability `serviceControl` (`allow_service_control`), off by default. Listing needs a new read capability
  `startupInventory`, also off by default on remote nodes. The desktop asks with a native confirmation, like cleanup does.
- Protected and never changeable: NodeStats itself, everything under `/System`, Windows services of the core system, and on
  remote nodes the SSH, network and firewall units.
- After a change the agent reads the state again and reports what it sees, not what it asked for.

### 8. Per-process network on Windows

- Source: a real-time ETW session on the `Microsoft-Windows-Kernel-Network` provider, which covers TCP and UDP with the pid.
- Starting the session needs administrator rights or membership in "Performance Log Users". An agent installed as a service has
  them, the normal desktop app does not. Without them the column says "Needs administrator rights" instead of a dash.
- Module `client/src/windows/process_network.rs`, same shape as `process_gpu.rs`: starts on the first read, stops after the idle time
  used on macOS. The session has a fixed name, and a session left over from a crash is stopped at the next start.
- Fields stay `networkReceivedPerSec` and `networkSentPerSec`. Rates belong to pid **and** start identity.
- Confirm the provider, the event ids and the required rights on a real Windows 11 machine before writing the final code. If
  the lost event counter is not zero, report the reading as partial.

## Work packages

| WP   | Content                                                                                | Main files                                                         | After    | Size |
| ---- | -------------------------------------------------------------------------------------- | ------------------------------------------------------------------ | -------- | ---- |
| TM1  | Complete snapshot, totals, identity on every row, kill path by pid, local list         | `client/src/tasks*`, `executors/process.rs`, `local-collector.cjs` | none     | M    |
| TM2  | Split `NodeTasks.tsx` into model, table, details and dialogs without changing behavior | `frontend/src/components/monitor/tasks/`                           | none     | S    |
| TM3  | Remote complete list: viewer lease, `taskList`, table, target check                    | `shared/`, `backend/src/monitor/`, `client/src/main.rs`            | TM1      | M    |
| TM4  | Virtualized table, app and tree view, live chart                                       | `frontend/.../tasks/`                                              | TM1, TM2 | M    |
| TM5  | `processAction` in the agent, protocol, backend, desktop and UI                        | `client/src/tasks/`, `control/`, `desktop/src/`, `frontend/`       | TM3, TM4 | L    |
| TM6  | Stored history: `processSample` choice, sink, table, API, local store, History tab     | `client/src/process_sample.rs`, `backend/src/monitor/processes/`   | TM1, TM4 | L    |
| TM7  | `processDetails` with readers per platform and the details panel                       | `client/src/tasks/details/`, `control/`, `frontend/`               | TM5      | L    |
| TM8  | Startup items: read-only section and tab                                               | `client/src/startup_items/`, `shared/`, `frontend/`                | TM2      | M    |
| TM9  | Startup items: `serviceControl` capability and actions                                 | same, plus `policy.rs`, `control/`                                 | TM5, TM8 | M    |
| TM10 | Windows per-process network through ETW                                                | `client/src/windows/process_network.rs`                            | TM1      | M    |

```text
Wave 1: TM1, TM2
Wave 2: TM3, TM4, TM8, TM10
Wave 3: TM5, TM6
Wave 4: TM7, TM9
```

TM1 to TM4 are a useful release on their own.

## Rules for the orchestrator

- One worktree per package, based on the current feature branch. Merge a wave and run the full check before starting the next.
- **Files that conflict:** `backend/drizzle/` (migration numbers), `openapi.json`, `frontend/src/lib/api/generated/`,
  `shared/src/monitor-control.ts`, `shared/src/monitor-capabilities.ts`, `client/src/policy.rs`, `client/src/main.rs`. Of the
  packages running at the same time, in this plan **and** in `app_upgrade.md`, only one may add a migration. After every merge
  regenerate with `pnpm api:generate`; never merge generated files by hand.
- Compatibility is part of every package: new agent with old server, and old agent with new server. An unknown field is ignored, a
  missing feature is hidden in the UI with a reason.
- Read `frontend/AGENTS.md` before frontend work: this Next.js version differs from the documentation a model knows.
- Update the specs in the same change: `docs/spec/control-protocol.md`, `contracts.md`, a new `docs/spec/task-manager.md`, and
  `client/README.md` for new configuration keys.
- A worker reports: what changed, the check output, what was **not** tested on which platform. Code for a platform the worker
  could not run is marked as such, not reported as done.
- Give each worker: this file, its package row, the design section it implements and the traps.

## Acceptance

- [ ] On a machine with more than 200 processes an idle one is found by search and its Force quit works, locally and remotely.
- [ ] The process count matches the operating system, allowing for processes that start or stop in between.
- [ ] A new agent runs against a server without this change for 10 minutes without being rejected.
- [ ] With 1000 rows the table scrolls smoothly, and the agent CPU use with the Task Manager open is measured before and after.
- [ ] No complete list is sent when nobody has the Task Manager open.
- [ ] Quit on an editor with unsaved text shows its save dialog on macOS and Windows and does not lose the text.
- [ ] A tree action on a test process with children and grandchildren leaves none behind and touches nothing else.
- [ ] A reused pid is refused by every action.
- [ ] Read-only mode and `allow_process_kill = false` refuse every action, locally and remotely.
- [ ] "What ran at this minute" names a process that was started for the test 10 minutes earlier and has already exited.
- [ ] Switching a startup item off and on again restores the original state on all three platforms.
- [ ] Windows shows network rates in the service agent and a reason in the normal desktop app.

Checks for every package: `pnpm verify`, and in `client/` `cargo fmt --check`, `cargo clippy --locked --all-targets -- -D warnings`
and `cargo test --locked`. Packages with backend or browser flows also run `pnpm test:native`. The CI matrix covers Linux, macOS and
Windows for the agent.

## Out of scope

- Raising privileges, or acting on processes of other users.
- High or realtime priority, CPU affinity, memory dumps, debugging.
- Deleting startup items or installing services.
- Automatic actions such as "kill when above 90%". Alerts are part of `app_upgrade.md`.

## Decisions

| ID  | Question                                                   | Recommendation                                                               |
| --- | ---------------------------------------------------------- | ---------------------------------------------------------------------------- |
| D1  | Send the complete remote list always or only while viewed? | Only while viewed. It saves traffic and database writes on every node.       |
| D2  | New capability for suspend and priority?                   | No, `processKill` covers them. Whoever may kill a process may also pause it. |
| D3  | How long is process history kept?                          | **Approved 2026-12-24:** 7 days by default.                                  |
| D4  | Command lines in the stored history?                       | No. They can hold secrets the redaction does not know.                       |
| D5  | Startup items on remote nodes?                             | Yes, listing and changing are two separate switches, both off by default.    |
| D6  | Ask for administrator rights for system items?             | No. Show them read-only. Elevation would be its own security project.        |
| D7  | Open file paths of remote processes?                       | Only the count. Paths are shown locally.                                     |
