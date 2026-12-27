# Changelog

All notable changes to the NodeStats Rust collector CLI are documented in this file.

## [0.4.0] - 2026-12-27

### Added
- `nodestats esxi setup`: watch a VMware ESXi host and its virtual machines from a Linux machine over the read-only vSphere API. The host appears as its own node. The certificate is pinned by its fingerprint, and setup installs its own service next to the normal agent. `nodestats esxi check` tests a login without storing anything.
- `nodestats setup --allow` chooses what the dashboard may do on this host beyond watching.
- Samples are kept on disk while the server is unreachable and are sent afterwards (`[backlog]`).
- Stress and stability runs, a storage test on a chosen volume, live progress and a network speed test. The stress runs need `allow_stress`.
- Hardware health: a `hardwareHealth` section with fan readings, more NVMe and SATA SMART fields, battery temperature and manufacture date.
- Storage: external drives with their health or the reason it is missing, operations per second and errors per drive, read-only volumes, and an on-request scan of what takes up the space of a volume. Names and paths of that scan stay on the machine.
- Task management: complete process snapshots, details on request, suspend, resume, priority and process trees, watched processes, and a list of startup items (`allow_startup_inventory`, `allow_service_control`).
- Docker network rates per container and per project.
- Cleanup: pins, protection patterns, keep labels, and a risk level per item.
- macOS: GPU clock states, Neural Engine activity, GPU time per process, and file descriptor usage.

### Changed
- `nodestats setup` pairs with `https://api.nodestats.hu` when no `--server` is given. Existing pairings are not affected.
- The nominal core clock of Apple Silicon is no longer reported as a measurement.

### Fixed
- SMART self-test outcomes are read correctly, and SMART is checked at startup.
- Log streams end when a replica restarts, and terminal control codes are dropped as a whole.
- A volume shows the readings of its physical drive under its own key.

## [0.3.0] - 2026-12-14

### Added
- Tiered sampling: every provider collects on its own thread into a timestamped slot at a fast, medium or slow cadence, so a stalled tool never delays the live readings. The medium and slow cadences are set with `medium_interval_secs` and `slow_interval_secs` (or `NODESTATS_MEDIUM_INTERVAL_SECS` and `NODESTATS_SLOW_INTERVAL_SECS`). A value that is not refreshed keeps its `collectedAt` and is reported `stale`, and a source the agent may not read or the machine does not have is reported `denied` or `unsupported` instead of an empty value.
- One capability policy for every entry point: `--read-only`, `NODESTATS_<KEY>` variables and `config.toml` keys (`allow_task_management`, `allow_workload_management`, `allow_docker_control`, `allow_k8s_control`, `allow_process_kill`, `allow_log_read`, `allow_benchmark`, `allow_updater`, `allow_cleanup`, and the opt-in switches below). The policy is enforced again when a command runs, an invalid or unreadable `config.toml` fails closed into read-only mode, and a `capabilities` section reports the policy, the reachable engines and the effective result.
- Pluggable top-level sample sections with per-section `tier`, `status`, `collectedAt` and `intervalMs` metadata, plus a `processSample` section with the 25 busiest processes while task sharing is allowed.
- `nodestats status --json` for status bars such as Waybar and Polybar. It reads a small status cache the running agent keeps, in the state directory and in a world-readable system location written by the background service, and never starts a collector (`--exit-zero` keeps a bar module visible while the agent is stale or offline).
- Agent-initiated control channel (a WebSocket to `/api/monitor/control`, subprotocol `nodestats.control.v1`) with the commands `processForceQuit`, `workloadAction`, `workloadLogs`, `selfUpdate`, `runBenchmark`, `cancelBenchmark` and `cleanup`, read-only Docker log streams, a persistent ledger that runs every command at most once across reconnects and restarts, reconnect with backoff, and a `control_enabled` switch. HTTP command delivery stays as the fallback.
- `nodestats update` and the `selfUpdate` command: a signed release is staged through the background service and the installed binary stays as the rollback anchor when the new release does not confirm its start.
- `nodestats enroll` and `nodestats run --enroll-token` (`NODESTATS_ENROLL_TOKEN`) to redeem a one-time dashboard enrollment token, including on the first start of a container. `kubernetes.yaml` reads an optional `nodestats-enrollment` Secret.
- `nodestats benchmark run` and `nodestats benchmark compare`: a bounded, deterministic processor, memory and disk benchmark with stored, comparable results, Ctrl+C cancellation and a `benchmark` section.
- Workload sections: `workloadDeep` (container exits, waiting reasons, volume claims), `serviceMap` (Docker network and Kubernetes Service topology), `workloadInventory` (the image of every workload), `cleanupInventory` with a per-item cleanup engine that re-checks every item before removing it and measures what was freed, and an opt-in `imageFreshness` check (`[registry_check]`).
- Observed `serviceMap` edges from established TCP connections, off by default (`allow_traffic_summary = true`). Linux attributes connections to Docker containers and Kubernetes pods without extra privileges, macOS (`netstat` or `lsof`) and Windows only count the connections of the machine.
- Host sections `cpuTopology`, `memoryBreakdown`, `powerSources` (with an energy counter epoch), `osLimits` (inode and file descriptor use) and `failedServices`, and disk queue depth and in-flight metrics (`storage.<id>.queue_depth`, `storage.<id>.inflight`) on Linux and Windows.
- Hardware sections `appleSilicon` (IOReport chip power and memory pressure), `gpuDetails` (NVML, DRM sysfs, Windows counters, macOS registry) and `power` (batteries and an optional Network UPS Tools server named by `[nut]`).
- Opt-in network sections: `listeners` (`allow_network_inventory`), `meshVpn` for WireGuard and Tailscale (`allow_vpn_inventory`), `authEvents` from the journal, `auth.log`, the Windows Security log and the macOS unified log (`allow_audit_events`), `uptimeChecks` from `[[uptime.check]]` entries, and an always-on metadata `inventory`.
- `nodestats setup --audit-log-access` on Windows, which lets the background service read the Security event log. `nodestats unregister-startup` revokes the access again only when setup granted it.

### Changed
- A section advertises its real delivery cadence as `intervalMs`: the sampling interval for sections sent with every collection and the larger of that interval and the refresh period for sections sent on change.
- The Windows background service runs as Local Service from private service storage, can write its own state files, restarts within a minute after a crash, keeps a stop across reboots, and is removed completely by `nodestats unregister-startup`.
- Windows process lists show the owner as `DOMAIN\name`, or the SID text when the account cannot be resolved.
- The first journal read of `authEvents` is paged, so a busy host catches up over a few samples.
- New dependencies for the control channel and the configuration file: `tungstenite` with `rustls` and the bundled web roots, and `toml`.
- The RPM packages published to the DNF repository are now GPG-signed with the repository key, as `gpgcheck=1` in `nodestats.repo` requires.

### Fixed
- Helper processes of a stalled vendor tool (for example `docker`) are stopped together with the probe instead of leaking.
- The Task Manager reads processes that have no threads instead of skipping them.

## [0.2.5] - 2026-11-27

### Added
- Package metadata and artifacts for Homebrew (`homebrew-core` and tap formulas), Debian/Ubuntu `.deb` (`cargo-deb`), Fedora/RHEL `.rpm` (`cargo-generate-rpm`), and POSIX `scripts/install.sh`.
- Systemd template unit (`packaging/systemd/nodestats@.service`) and APT/RPM repository configuration files.
- Rich process telemetry fields for Task Manager (command lines with redacted flags/tokens, user attribution, disk throughput, executable metadata, and parent/child relationships).
- Sub-second per-node refresh cadence propagation down to `10ms` (`0.01s–60s`) across energy integration and subsystem collectors.

### Changed
- `nodestats setup` preserves package-manager-managed binary paths (`/opt/homebrew/bin/nodestats`, `/usr/bin/nodestats`, `/usr/local/bin/nodestats`) when registering `launchd`, `systemd`, or `OpenRC`, preventing upgrade drift.

## [0.2.4] - 2026-11-23

### Added
- Signed self-update verification using Ed25519 manifest signatures and SHA-256 verification.
- Cloudflare Access service token support (`cloudflare-access.json`) for Zero Trust protected servers.
- Task Manager process inspection and confirmed force-quit action support behind `--allow-task-management`.

## [0.2.0] - 2026-11-08

### Added
- Docker Compose, single-node Kubernetes, Multipass, and QEMU/libvirt workload discovery and telemetry.
- Remote workload controls (`Start`, `Stop`, `Restart`, `Get logs`) gated behind `--allow-workload-management`.
- Native background service installers (`launchd`, `systemd`, `OpenRC`, and Windows Task Scheduler).

## [0.1.0] - 2026-10-27

### Added
- Initial cross-platform Rust collector for macOS, Linux, Windows, Docker, and Kubernetes.
- One-time pairing flow, gzip-adaptive metric streaming, and local sample snapshot mode.
