# Hardware testing: health report, sustained load test, stability check and slowdown tracking

Status: approved for implementation 2026-12-21, every decision as recommended (see [Decisions](#decisions-approved-2026-12-21-all-as-recommended)).

## Goal

Every desktop app (macOS, Windows, Linux) can answer four questions about the machine it runs on, and the same works on remote
nodes through the existing control channel:

1. **Is the hardware healthy right now?** A quick, read-only health report with no load.
2. **How does it behave under sustained load?** A stress mode that shows burst versus sustained speed, throttling, temperatures,
   fans and recovery.
3. **Does it compute correctly under load?** A stability check that catches unstable cores, memory faults and disk corruption.
4. **Is it getting slower over time?** Results of the standard benchmark compared across weeks and months.

A plain stress tool only applies load. NodeStats already records temperatures, throttling, power and per-process usage, so it
can also explain why performance dropped. That correlation is the core value of this plan.

## What already exists

| Building block                     | Where                                                                                         | Reuse                                                                                   |
| ---------------------------------- | --------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| Deterministic CPU/memory/disk test | `client/src/benchmark/` (`cpu.rs`, `memory.rs`, `disk.rs`, `direct_io.rs`, `scratch.rs`)      | Workloads, cancellation (`control.rs`), scratch directory cleanup, limits (`model.rs`)  |
| Benchmark contract and lifecycle   | `docs/spec/benchmark.md`, `shared/src/monitor-benchmark.ts`, `backend/src/monitor/benchmark/` | Run lifecycle, failure codes, history, comparison per `testVersion`                     |
| Benchmark UI                       | `frontend/src/components/monitor/benchmark/`                                                  | Start dialog, progress, history, comparison                                             |
| CPU checksum                       | `client/src/benchmark/cpu.rs` (`Spin.checksum`, fixed `SEED`)                                 | The expected value is fixed, so the stability check compares it, no new workload needed |
| Capability gate                    | `client/src/policy.rs` (`Capability::Benchmark`, `allow_benchmark`)                           | Same gate for the stress and stability modes                                            |
| Throttling signals                 | `desktop/src/throttle-monitor.cjs`                                                            | macOS thermal state, Windows speed limit, Linux throttle counters, frequency cap        |
| Temperatures                       | `client/src/metrics.rs` (`temperature.sensor`)                                                | Timeline next to the load                                                               |
| Battery health inputs              | `client/src/hardware/power_devices/` (IOKit `CycleCount`, `DesignCapacity`, WMI, sysfs)       | Health report: cycle count, capacity versus design                                      |
| SMART and SSD wear                 | `client/src/smart.rs`                                                                         | Health report                                                                           |
| GPU energy, details                | `client/src/hardware/apple_silicon*`, `hardware/gpu_details/`                                 | Optional context in the stress report                                                   |
| Local command pattern              | `LocalCommand::Cleanup` in `client/src/main.rs`, `desktop/src/local-cleanup.cjs`              | Run without signing in, native confirm, one job at a time                               |
| Fan research                       | `docs/plans/settings-and-data-gaps-research.md` (B6)                                          | macOS fan keys (`FNum`, `F<n>Ac`) are readable without root, not implemented yet        |

Known platform limits that shape the design (from the earlier research):

- On macOS, real CPU frequency and CPU/DRAM power need root. Throttling therefore cannot be detected from frequency on a Mac.
  Throughput per second (work done each second under constant load) is the signal that works everywhere without root.
- macOS reports a coarse thermal state (nominal, fair, serious, critical), which is used as supporting evidence.
- An app cannot test all physical RAM. It can only test the memory the OS gives it. The UI must say so.

## Features

### H. Hardware health report (read-only, no load)

A single "Health" card that gathers existing and a few new signals and gives each a green, yellow or red verdict with the
reason. It takes seconds, loads nothing and needs no capability beyond the existing sections.

| Check                     | macOS                                | Windows                          | Linux                                          | New work                       |
| ------------------------- | ------------------------------------ | -------------------------------- | ---------------------------------------------- | ------------------------------ |
| Disk SMART status, errors | `smart.rs` (where smartctl works)    | `smart.rs`                       | `smart.rs`                                     | Verdict rules only             |
| SSD wear (percent used)   | `smart.rs`                           | `smart.rs`                       | `smart.rs`                                     | Verdict rules only             |
| Battery capacity, cycles  | IOKit `MaxCapacity`/`DesignCapacity` | WMI `BatteryFullChargedCapacity` | sysfs `energy_full`/`energy_full_design`       | Ratio and thresholds           |
| Memory errors (ECC)       | not available                        | WHEA event log (best effort)     | EDAC `/sys/devices/system/edac/mc/*/ce_count`  | New reader                     |
| CPU machine checks        | not available                        | WHEA event log                   | `/sys/devices/system/machinecheck`, kernel log | New reader                     |
| Disk I/O errors in logs   | unified log (`log show`, bounded)    | System event log, disk source    | kernel log (`journalctl -k`, bounded)          | New reader, bounded and cached |
| Thermal state now         | thermal state                        | speed limit                      | throttle counters                              | From `throttle-monitor.cjs`    |
| Fans                      | SMC keys (B6)                        | WMI where present                | hwmon `fan*_input`                             | B6 implementation              |

Rules:

- Every check reports `ok`, `warning`, `critical` or `unavailable` with a reason. An unavailable check never counts as a pass.
- Thresholds live in one shared table (`shared/src/monitor-health.ts`) so the UI, alerts and tests agree. Starting values:
  battery capacity below 80% of design is a warning and below 60% critical; SSD wear above 80% is a warning and above 95%
  critical; any SMART failure or any uncorrected ECC error is critical; corrected ECC errors rising in the last 24 h is a warning.
- Log readers are bounded (time window, line count, timeout) and run in the slow tier, not every second.
- New section `hardwareHealth` in the agent, delivered on change in the slow tier. Contract in `shared`.
- Alerts: each `critical` verdict can feed the existing alert rules (decision D5).

### L. Local benchmark (prerequisite)

The plan `settings-and-data-gaps.md` already names this: make the existing benchmark run without signing in, using the
Cleanup pattern.

- `LocalCommand::Benchmark { id, settings }` in `client/src/main.rs`, executed through the same runner and `Store`.
- `desktop/src/local-benchmark.cjs`: native confirmation dialog that states the longest duration and load, one run at a time,
  cancellation through the local channel, results stored in `local-history.cjs` (bounded table, like `cleanup_jobs`).
- Frontend: a local transport for `benchmark-client.ts` and the `localTransport` flag in `section-types.ts`, the same way
  `cleanup-transport.ts` works.
- The local path keeps the `allow_benchmark` policy check. On the desktop the user turns it on in the Settings menu
  (WP46 W3 already lists it under the control permissions, with a native confirm).

### S. Sustained load test (stress mode)

A new run mode of the benchmark, not a separate tool, so it reuses the workloads, limits, cancellation, lifecycle and history.

**What runs**

- CPU: the existing `cpu.rs` spin on N threads (default: logical cores minus one).
- Memory: the existing bandwidth workload in a loop over a bounded buffer.
- Disk (optional, off by default): sequential write and read loop in the scratch directory, bounded by `max_disk_bytes`.
- Combined: CPU and memory together, the realistic worst case for heat.
- Durations: 5, 15 or 30 minutes (decision D2 on the maximum), then a cool-down phase of up to 5 minutes with no load.

**What is measured, once per second**

- Throughput of each workload in its own unit (Mops/s, GB/s, MB/s), summed across threads. This is the primary signal.
- From the existing sampler, on the same time axis: CPU usage, temperatures, thermal state or throttle counters, fans (after
  B6), GPU and package power where readable, frequency where readable (Linux, Windows).
- Interference: CPU used by other processes during the run, so a drop caused by another app is not reported as throttling.

**What the report says**

| Figure                | Definition                                                                                                   |
| --------------------- | ------------------------------------------------------------------------------------------------------------ |
| Burst throughput      | Median of the first 10 seconds                                                                               |
| Sustained throughput  | Median of the last 60 seconds of the load phase                                                              |
| Sustained ratio       | Sustained divided by burst, in percent                                                                       |
| Time to throttle      | First second after which a 10 s rolling median stays below 90% of burst, or "did not throttle"               |
| Peak and steady temp  | Maximum and the median of the last 60 s, per sensor group (CPU, GPU, SoC)                                    |
| Thermal state reached | Highest macOS thermal state, Windows speed limit or Linux throttle event count                               |
| Fan response          | Idle, peak and steady rpm, when fans are readable                                                            |
| Recovery time         | Seconds after the load until temperature is within 5 °C of the starting value, capped at the cool-down       |
| Interference          | Share of the run with other processes above 10% CPU, and a warning when it may distort the result            |
| Verdict               | One sentence, for example "Throttles after 3 min 20 s, sustains 78% of burst, reached serious thermal state" |

**UI**

- A "Stress" tab in the benchmark panel with a duration picker, workload checkboxes and the safety summary.
- A live chart: throughput line with temperature and fan lines on a second axis, the burst level as a reference line and the
  throttle point marked.
- The finished run is kept in the history with its per-second series (downsampled to at most 1800 points) so two machines or
  two dates can be overlaid.

**Contract changes**

- `Settings` gets `mode: "standard" | "stress" | "stability"`, `durationSeconds` and `workloads`.
- Results of the stress mode carry a `series` (time, throughput, temperature summary, thermal level) and the figures above.
- Stress results get their own `testVersion` line (for example `stress-1`) so they are never compared with standard results.
- The server-side limits in `docs/spec/benchmark.md` (120 s budget, 60 s lease grace) are per mode: the stress budget is the
  chosen duration plus cool-down, and the lease is extended by a heartbeat every 30 s instead of a single long lease.

### V. Stability check

Detects machines that are fast but compute wrongly, a sign of unstable overclocking or undervolting, a faulty core, failing
memory or overheating. Runs as `mode: "stability"`, or as an option on a stress run (decision D3).

- **CPU:** every worker runs the fixed spin and compares its checksum with the expected value for its seed and round count.
  The expected values are computed once at build time or on the first run of the same binary and test version. Any mismatch is
  reported with the worker index, so a single bad core is visible. Workers are pinned to cores where the OS allows it (Linux,
  Windows). macOS does not allow pinning, which the report states.
- **Memory:** allocate a bounded buffer (default 25% of available memory, capped by `max_memory_bytes`), write patterns
  (walking ones, alternating bits, address-in-address, random from a fixed seed), read back and compare, several passes. The UI
  says clearly that this tests only the memory given to the app, not all RAM, and points to memtest86 for a full test.
- **Disk:** write a scratch file with a seeded pattern, flush it, read it back with direct I/O where available
  (`direct_io.rs`) and compare. Bounded by `max_disk_bytes` and `reserved_free_bytes`.
- **Result:** pass, or fail with the count and location of the errors. A failure is shown as a red health verdict and can
  raise an alert (D5).

### T. Slowdown tracking over time

The standard benchmark is deterministic and comparable within one `testVersion`, and the comparison UI already exists.

- A trend chart per node: standard benchmark results over time, with a band for normal run-to-run noise (measured from the
  first five runs).
- A verdict when the latest result is more than 10% below the median of the earlier runs of the same version, with
  likely causes: higher temperatures at the same load, throttling, a background process, a changed power profile.
- Optional scheduled runs (decision D1), only when the machine is idle, on AC power and within a user-set time window. Today
  the spec says "There is no schedule, no automatic run". A schedule is therefore a deliberate change of that principle,
  default off, and per node opt-in.

## Safety

These rules apply to every mode that creates load (L, S, V, scheduled T).

- **Explicit start.** Native confirmation on the desktop, the existing confirmation dialog on the web. The dialog states the
  longest duration, the workloads, the expected heat and noise and what Stop does.
- **Capability.** `allow_benchmark` must be on, locally or in the node policy. A new `allow_stress` capability is a decision
  (D4).
- **Automatic stop.** The run stops by itself when:
    - a CPU or SoC temperature passes a hard limit (default 95 °C, or 5 °C under the platform critical value when known);
    - macOS reaches the critical thermal state, or Windows reports a speed limit below 40% for 30 s;
    - the machine switches to battery power (laptops on battery are refused at start unless the user overrides it);
    - free memory drops under the reserve, or free disk drops under `reserved_free_bytes`;
    - the time budget runs out, or the agent loses its control channel to the server (remote runs only).
- **Usable machine.** One logical core stays free by default, workers run at the lowest priority (`nice 19`, Windows idle
  priority class), and the desktop shows a Stop button in the tray while a run is active.
- **One run at a time** per node, the existing per-account limit on the server, and a cool-down of at least 10 minutes between
  stress runs on the same node.
- **Clean up.** The scratch directory is removed at the end and on the next start after a crash (existing `scratch.rs`).
- **Servers.** On a remote node the start dialog also shows the current load and warns when the node runs production
  workloads (containers or services with traffic). Stress runs never start automatically on servers.

## Work packages

| WP  | Content                                                                                                    | Depends on | Size |
| --- | ---------------------------------------------------------------------------------------------------------- | ---------- | ---- |
| W1  | H: health section in the agent (EDAC, machine checks, bounded log readers, verdicts), contract in `shared` | none       | M    |
| W2  | H: Health card in the frontend, links to SMART, power and thermal panels, optional alerts                  | W1         | S    |
| W3  | B6: macOS fan reading (SMC), hwmon and WMI fans, `fan.<n>.rpm` metrics                                     | none       | S    |
| W4  | L: local benchmark (`LocalCommand::Benchmark`, `local-benchmark.cjs`, local transport)                     | none       | M    |
| W5  | S: stress mode in the agent (loop runner, per-second series, auto-stop rules, heartbeat lease)             | W4         | L    |
| W6  | S: contract, backend lifecycle changes per mode, history storage of the series                             | W5         | M    |
| W7  | S: Stress tab, live chart, report and overlay comparison                                                   | W5, W6, W3 | M    |
| W8  | V: stability mode (checksum verification, memory patterns, disk verify), report and health verdict         | W5         | M    |
| W9  | T: trend chart and slowdown verdict, optional idle-time schedule (after D1)                                | W4         | S–M  |

Suggested order: W1, W3 and W4 in parallel; then W2 and W5; then W6, W7 and W8; W9 last. W1, W3 and W4 touch separate
files and fit the worktree-per-worker orchestration used for WP46.

## Testing

- Unit tests with fixtures for every reader (EDAC directories, WHEA and kernel log excerpts, SMC key dumps, battery values).
- Deterministic tests for the report figures (burst, sustained, time to throttle, recovery) from synthetic series.
- Auto-stop tests with injected readings: temperature limit, thermal state, battery switch, low memory, lost channel.
- Stability tests that inject a wrong checksum, a flipped memory bit and a corrupted disk block and expect a failure with the
  right location.
- A short real stress run (30 s) in CI on Linux to prove the loop, the series and the cleanup; longer runs only manually.
- Manual matrix before release: an Apple Silicon laptop with and without a fan, a Windows laptop, a Linux server with ECC.

## Out of scope

- GPU stress. It needs a compute backend per platform (Metal, Vulkan or DirectX), a large dependency for one feature. Revisit
  after S ships, possibly using an optional external tool when installed.
- Full RAM testing (memtest86-style). Not possible from inside a running OS.
- Overclocking or fan control. NodeStats observes and never changes hardware settings.
- Disk surface scans that read the whole device. Too long and too heavy for a monitoring agent; SMART self-tests can be
  triggered instead in a later step.

## Decisions (approved 2026-12-21: all as recommended)

| ID  | Question                                                                        | Recommendation                                                                                       |
| --- | ------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| D1  | Allow scheduled standard runs for slowdown tracking?                            | Yes, default off, per node opt-in, only idle, on AC power and inside a time window. Update the spec. |
| D2  | Longest stress duration?                                                        | 30 min on the desktop and remote nodes; longer only through the CLI.                                 |
| D3  | Stability as its own mode or as an option on a stress run?                      | Both: its own short mode (about 5 min), and a "verify results" checkbox on stress runs.              |
| D4  | Separate `allow_stress` capability or reuse `allow_benchmark`?                  | Separate `allow_stress`, because a 30 min full load is a different risk than a 2 min benchmark.      |
| D5  | Should critical health verdicts and stability failures raise alerts by default? | Yes for SMART failure, uncorrected ECC and stability failure; the rest is shown but not alerted.     |
| D6  | Default temperature hard limit?                                                 | 95 °C, or 5 °C under the platform critical value when the platform reports one.                      |
