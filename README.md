<div align="center">
  <img src="assets/logo.svg" alt="NodeStats" width="72" height="72" />
  <h1>NodeStats</h1>
  <p>
    <strong>Lightweight, local-first system telemetry agent written in Rust.</strong>
  </p>
  <p>
    Streams CPU, GPU, memory, power, thermal, disk, network, container, and process telemetry from macOS, Linux, Windows, Docker, and Kubernetes to your paired NodeStats workspace.
  </p>

  <p>
    <a href="https://github.com/baranyaigabor/NodeStats/actions/workflows/ci.yml"><img src="https://github.com/baranyaigabor/NodeStats/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
    <a href="https://github.com/baranyaigabor/NodeStats/releases/latest"><img src="https://img.shields.io/github/v/release/baranyaigabor/NodeStats?color=ff783d" alt="Latest Release" /></a>
    <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT License" /></a>
    <img src="https://img.shields.io/badge/rust-2024-orange.svg" alt="Rust 2024" />
    <img src="https://img.shields.io/badge/platforms-macOS%20%C2%B7%20Linux%20%C2%B7%20Windows-2b2d34" alt="Platforms" />
  </p>
</div>

---

## Quick Install

### macOS (Homebrew)

```sh
brew install nodestats
```

*(If installing directly from the tap before core acceptance: `brew install baranyaigabor/tap/nodestats`.)*

### Debian / Ubuntu (APT)

```sh
curl -fsSL https://baranyaigabor.github.io/NodeStats/apt/gpg.key | sudo gpg --dearmor -o /usr/share/keyrings/nodestats.gpg
echo "deb [signed-by=/usr/share/keyrings/nodestats.gpg] https://baranyaigabor.github.io/NodeStats/apt stable main" | sudo tee /etc/apt/sources.list.d/nodestats.list
sudo apt update && sudo apt install -y nodestats
```

### Fedora / RHEL / Rocky Linux (DNF)

```sh
sudo curl -fsSL https://raw.githubusercontent.com/baranyaigabor/NodeStats/main/packaging/rpm/nodestats.repo -o /etc/yum.repos.d/nodestats.repo
sudo dnf install -y nodestats
```

### Universal Shell Installer (macOS & Linux)

Auto-detects your OS and CPU architecture (`x86_64` / `arm64`), verifies SHA-256 checksums against `SHA256SUMS.txt`, and installs `nodestats` into `/usr/local/bin`:

```sh
curl -fsSL https://raw.githubusercontent.com/baranyaigabor/NodeStats/main/scripts/install.sh | sh
```

### From Source (Cargo)

```sh
cargo install --locked --git https://github.com/baranyaigabor/NodeStats
```

---

## Pair & Start in 30 Seconds

Run setup as your regular user (never as root—the installer prompts for `sudo` only when registering the system service):

```sh
nodestats setup
```

1. Copy the printed one-time pairing code.
2. Open your NodeStats dashboard and click **Connect node**.
3. Approve startup when prompted. You can close the terminal afterward.

Prefer not to copy a code? The dashboard can generate an install command with a one-time enrollment token. `nodestats enroll --token <TOKEN> --server https://api.nodestats.hu` redeems it and stores the credential, and a container started with `NODESTATS_ENROLL_TOKEN` redeems it on its first start.

When `nodestats` was installed via Homebrew (`/opt/homebrew/bin/nodestats`) or `apt`/`dnf` (`/usr/bin/nodestats`), `setup` wires the startup service directly to the package-managed binary so `brew upgrade`, `apt upgrade`, and `dnf upgrade` keep the background agent up to date automatically.

### Background service

After setup you can close the terminal. `setup` registers the agent for machine startup and reuses an existing pairing:

- **macOS:** `launchd` starts NodeStats at machine startup. The service runs as your user and never prompts for the optional chip power sampler.
- **Linux:** `systemd` or OpenRC starts the collector at boot under your account. Setup uses `sudo` to register the service and installs the extracted executable in `/usr/local/bin`. On a system with a different init, run `nodestats run` under its supervisor.
- **Windows:** Task Scheduler starts the collector at boot as Local Service and again within a minute whenever the process has ended. Setup copies the pairing and the optional Cloudflare Access file into private service storage under `C:\Program Files\NodeStats Agent\state`. The service can read `identity.json`, `cloudflare-access.json` and an existing `config.toml` there but not change them, and other local accounts have no access. Run setup again after changing a credential or after creating `config.toml`.
- **Docker and Kubernetes:** keep the collector in the foreground inside the container. The restart policy or the Deployment supervises it and the mounted state preserves pairing.

Use `nodestats status`, `nodestats stop`, and `nodestats start` to manage the service. Stopping pauses it until you start it again or reboot (on Windows the stop also holds across a reboot). Stop the running service before rerunning setup, and use `nodestats run` for foreground diagnostics.

To remove the agent on Windows, the uninstaller runs `nodestats unregister-startup`, which removes the startup task, the copy under `C:\Program Files\NodeStats Agent` with its pairing, and `C:\ProgramData\NodeStats`. On Linux and macOS there is no removal command yet. Remove the service by hand, then delete the state directory (`~/.config/NodeStats` on Linux, `~/Library/Application Support/NodeStats` on macOS) to forget the pairing:

```sh
sudo systemctl disable --now nodestats
sudo rm /etc/systemd/system/nodestats.service /usr/local/bin/nodestats
sudo systemctl daemon-reload
```

On OpenRC use `sudo rc-service nodestats stop`, `sudo rc-update del nodestats default` and remove `/etc/init.d/nodestats`. On macOS use `sudo launchctl bootout system/com.nodestats.agent` and `sudo launchctl bootout system/com.nodestats.agent.prepare`, then remove the two plists of those names from `/Library/LaunchDaemons`.

---

## Watch a VMware ESXi host

The agent does not run on ESXi. A second instance on another machine reads the host over its vSphere API and reports it as its own node, with its virtual machines below it. It only reads, and it needs a local ESXi user with the **Read-only** role.

```sh
nodestats esxi setup --host esxi.example
```

Setup shows the SHA-256 fingerprint of the host's certificate. Compare it with the certificate in the ESXi web interface (Host > Manage > Security & users > Certificates), answer `y` to trust it, and type the password of the user. It then pairs the host and starts `nodestats-esxi-<id>.service`, which runs as you and starts at boot. Every later connection has to present the same certificate.

- Scripts and containers pass `--fingerprint <SHA-256>` and `--password-file <file>` (or `-`) instead. Without a terminal, setup asks for both.
- `--no-service` pairs the host and prints the `nodestats esxi run --state-dir …` command instead. Without systemd (OpenRC, macOS, Windows) no service is installed, so start `run` yourself. On Windows, pass `--password-file`.
- Run setup again for the same host to change the settings. The pairing is kept and the service restarts.
- `systemctl status <unit>` and `journalctl -u <unit>` show it. Setup prints how to remove it: `sudo systemctl disable --now <unit>`, delete `/etc/systemd/system/<unit>`, then delete the state directory.
- `setup` stores the address, the user and the password in `esxi.json` in its state directory, readable only by you. An agent that watches the machine itself is not affected.
- ESXi measures every 20 seconds. The memory a machine uses is an estimate by ESXi, and its share of the host is the memory ESXi really gave it.
- After a refused login the collector waits for new settings, because repeated attempts lock the ESXi account.
- vCenter is not supported.

---

## CLI Commands

| Command | Purpose |
| --- | --- |
| `nodestats setup` | Pair this host and register the background boot service (`launchd`, `systemd`, `OpenRC`, or Windows Task Scheduler). `--audit-log-access` (Windows) also lets the service read the Security event log |
| `nodestats esxi setup` / `check` / `run` | Watch a VMware ESXi host from this machine, see [Watch a VMware ESXi host](#watch-a-vmware-esxi-host) |
| `nodestats enroll` | Redeem a one-time enrollment token from the dashboard (`--token`, `--server`, `--name`, `--force`) |
| `nodestats status` | Check the background agent's status. `--json` prints the latest readings for status bars, see [Status for status bars](#status-for-status-bars) |
| `nodestats start` | Start the configured background service |
| `nodestats stop` | Pause the background service until started again or rebooted |
| `nodestats run` | Stream live metrics in the foreground (supports `--server`, `--name`, `--workload`, `--state-dir`, `--enroll-token`, `--allow-task-management`, `--allow-workload-management`, `--read-only`) |
| `nodestats update` | Apply a signed update through the background service (`--channel`, `--version`, `--no-restart`), or show how the last one ended (`--status`) |
| `nodestats snapshot` | Collect and print a single JSON telemetry snapshot locally without pairing or uploading |
| `nodestats benchmark run` / `compare` | Run the fixed processor, memory and disk benchmark once, or compare two stored results, see [Workload sections, benchmark and cleanup](#workload-sections-benchmark-and-cleanup) |

---

## Sampling Tiers & Sections

Every provider collects on its own thread into a timestamped slot, so a slow tool never delays the live readings.

| Tier | Cadence | Providers |
| --- | --- | --- |
| Fast | The refresh interval the server sets (0.01 s to 60 s), or the desktop local interval. The default is one to two seconds | CPU and per-core load, RAM, network throughput, volumes and temperatures, hardware sensors and power, NVIDIA boards, Apple Silicon chip power |
| Medium | 10 seconds by default, 2 to 120 seconds | Workload discovery for Docker, Kubernetes, Multipass and libvirt, engine reachability, the background process sample, mesh VPN peers, login and audit events, uptime checks, GPU and battery details, memory breakdown |
| Slow | 5 minutes by default, 1 to 60 minutes | S.M.A.R.T., listening sockets, machine inventory, workload and cleanup inventories |

- Ticks sit on a fixed grid. A provider that overruns skips the ticks it missed and never runs a burst of catch-up collections.
- A value older than its freshness window keeps its original `collectedAt` and is reported with `status: "stale"`. It is dropped after ten times its cadence. A provider that never finished reports `unknown`, a source the agent may not read reports `denied`, and a source the machine does not have reports `unsupported`. A real zero is a number and never one of these.
- Besides the metrics, a sample carries optional top-level **sections** (`capabilities`, `processSample`, `serviceMap`, `inventory`, `benchmark`, and more). Each section states its `tier`, `status`, `collectedAt` and `intervalMs`, the longest time between two deliveries. Servers that do not know a section ignore it.
- Set the cadences in `config.toml` (`medium_interval_secs`, `slow_interval_secs`) or with `NODESTATS_MEDIUM_INTERVAL_SECS` and `NODESTATS_SLOW_INTERVAL_SECS`. Values outside the range are clamped and a running agent follows a change within a couple of seconds.
- S.M.A.R.T. runs in the desktop app. On a service or foreground host it is off until you opt in with `enable_smart = true`, and the values are then uploaded.
- Host sections describe the machine beyond the live metrics: `cpuTopology`, `memoryBreakdown`, `powerSources` (with an energy counter epoch), `osLimits` (inodes and file descriptors), `failedServices`, `appleSilicon` (IOReport chip power and memory pressure), `gpuDetails` and `power` (batteries, and a Network UPS Tools server only when `[nut]` or `NODESTATS_NUT_HOST` names one).

---

## Platform & Sensor Coverage

| Subsystem | macOS | Linux | Windows | Docker / Kubernetes |
| --- | --- | --- | --- | --- |
| **CPU** | Total & per-core utilization, frequencies | Total & per-core utilization, clock frequencies | Total & per-core utilization, clock speeds | cgroup v1/v2 CPU usage & quota |
| **GPU** | IOAccelerator device/renderer/tiler, GPU RAM | DRM GPU counters & `nvidia-smi` | Driver GPU engine usage & `nvidia-smi` | Passed-through devices when exposed |
| **Memory** | Active, wired, swap, network buffer | RAM, swap, TCP buffer memory | Physical memory & commit charge | Container memory & limit |
| **Power & Energy** | Battery, system draw, integrated Wh, optional `powermetrics` | `hwmon`, `powercap` RAPL energy domains, battery, integrated Wh | ACPI power meters, battery discharge, board watts | Container energy counters when accessible |
| **Thermals** | CPU/GPU die & fan sensors | Kernel `hwmon` temperatures & fan RPMs | ACPI thermal zones & GPU temps | Host sensors if readable |
| **Storage & Network** | Volume usage, disk throughput, per-interface Rx/Tx, TCP ping | Volume usage, block I/O and queue depth, per-interface Rx/Tx, TCP ping | Drive usage, I/O and queue length, per-interface Rx/Tx, TCP ping | Container storage & interface throughput |
| **Workloads** | Docker Compose/containers, local K8s, Multipass, QEMU | Docker Compose/containers, local K8s, Multipass, QEMU/libvirt | Docker Desktop, local K8s | Reports its own workload scope |

- **Cadence**: Default remote reporting cadence is configurable per node from the dashboard between **0.01s and 60s**. Payloads automatically gzip-compress when beneficial and fall back to plain JSON if a proxy rejects `Content-Encoding: gzip`.
- **Power and energy** are separate series. The agent integrates each available watts reading into a session energy estimate in Wh that resets when the agent restarts, and gaps longer than eight seconds are excluded. CPU, GPU, battery and whole-system sensors can overlap, so their values should not be added together.
- **Unknown values**: the available counters depend on drivers, hardware, virtualization, permissions and OS version. A metric that cannot be read carries an availability reason, and a numerical zero is always a sampled value.
- **Task Manager**: Pass `--allow-task-management` when running interactively to share the top 200 processes (CPU, memory, disk I/O, executable, owner) and permit confirmed force-quit requests from the dashboard. On Windows only an unelevated agent can force quit a process.
- **Remote Workload Controls**: Pass `--allow-workload-management` to enable confirmed `Start`, `Stop`, `Restart`, and recent `Get logs` inspection for local Docker containers and single-node Kubernetes Deployments.

---

## Capability Policy & Opt-in Switches

One policy decides what the agent may do, whatever started it. Every capability is off in a host agent until you allow it. The desktop app on its own machine keeps the controls it always had.

The policy sources, from the strongest to the weakest:

1. `read_only`, from `--read-only`, `NODESTATS_READ_ONLY` or `config.toml`. It is sticky: once any source sets it, nothing clears it. Write capabilities (force quit, Docker and Kubernetes control, benchmark, updater, cleanup) are refused, while reading (task list, logs) continues.
2. Command-line switches (`--allow-task-management`, `--allow-workload-management`).
3. Environment variables, the upper-case key name with the `NODESTATS_` prefix, for example `NODESTATS_ALLOW_DOCKER_CONTROL=true`. Booleans accept `1`, `true`, `yes`, `on` and their opposites.
4. `config.toml` in the state directory, the same directory as `identity.json`.
5. The defaults of the entry point.

```toml
read_only = false
allow_task_management = true
allow_workload_management = true
allow_docker_control = true
allow_k8s_control = false
allow_process_kill = true
allow_log_read = true
allow_benchmark = false
allow_updater = false
allow_cleanup = false
control_enabled = true
medium_interval_secs = 10
slow_interval_secs = 300
enable_smart = false
allow_network_inventory = false
allow_vpn_inventory = false
allow_audit_events = false
allow_traffic_summary = false
```

`allow_remote_exec` is reserved: it can never be enabled, and setting it to `true` fails closed. A file that cannot be read, is larger than 64 KiB, is not valid TOML or contains an unknown key (a typo must not silently relax a safeguard) fails closed too: the agent forces read-only, logs the reason once, and applies the file again as soon as it is valid. A malformed environment variable behaves the same way.

Within one source a specific key refines a legacy switch of the same source (`allow_workload_management = true` with `allow_docker_control = false` leaves Docker control off), and a switch of a stronger source wins over a key of a weaker one. A flag grant is therefore revoked at runtime with `read_only = true` in `config.toml`, or by restarting without the flag.

| Switch | Capabilities it grants |
| --- | --- |
| `--allow-task-management` or `allow_task_management` | `taskManagement`, `processKill` |
| `--allow-workload-management` or `allow_workload_management` | `workloadManagement`, `dockerControl`, `kubernetesControl`, `logRead` |
| No switch, desktop app (`desktop-local`) | `taskManagement`, `workloadManagement`, `dockerControl`, `kubernetesControl`, `processKill`, `logRead` |

`benchmark` gates `runBenchmark`, `updater` gates `selfUpdate`, and `cleanup` gates `cleanup` together with `dockerControl`.

### Privacy switches

These read capabilities are off by default, read-only mode does not revoke them, and the matching section stays silent and reads nothing while its switch is off.

| Switch | Section | What it reads |
| --- | --- | --- |
| `allow_network_inventory` | `listeners` | Listening TCP/UDP sockets with their owning processes |
| `allow_vpn_inventory` | `meshVpn` | WireGuard and Tailscale interfaces and peers |
| `allow_audit_events` | `authEvents` | Counts of logins, failures and sessions from the system log |
| `allow_traffic_summary` | `serviceMap` (`observed` edges) | Established TCP connections between workloads, no payloads and no byte counts |
| `[registry_check] enabled = true` | `imageFreshness` | Asks image registries anonymously whether a running tag moved |
| `[[uptime.check]]` | `uptimeChecks` | Probes only the targets you list |

### What is reported and enforced

- The agent reports its `capabilities` at startup, whenever the policy or an engine's reachability changes, and at least once an hour. `effective` is the intersection of the policy, the reachable engines and read-only mode, and `engines` shows `available`, `unavailable`, `denied` or `unknown` for Docker, Kubernetes and processes.
- The policy is read again for every command, so a revoked capability applies to the next command. The agent refuses a command whose capability is not granted, whose engine cannot be reached, whose `expiresAt` has passed or whose targeted state is older than the allowed window. A refused command is reported with the reason and logged.

---

## Control Channel

`nodestats run` opens one persistent, agent-initiated WebSocket to `ws(s)://<server>/api/monitor/control` (subprotocol `nodestats.control.v1`). Nothing listens on the machine. The node credential travels in the `Authorization` header of the upgrade request, so a revoked credential never gets a socket. `https://` servers use `wss://` with the bundled web PKI roots, plain `ws://` is only used for loopback origins, and the Cloudflare Access headers of the paired credentials are sent as well.

The channel delivers the commands `processForceQuit`, `workloadAction`, `workloadLogs`, `selfUpdate`, `runBenchmark`, `cancelBenchmark` and `cleanup`, and read-only Docker log streams (at most four at a time, a window of at most 15 minutes). Every command goes through the same policy check as the HTTP path, and a refusal is sent back with its exact reason (`capabilityMissing`, `readOnly`, `engineUnavailable`, `expired`, ...).

- **Single execution.** A bounded ledger (256 commands) records every command id. A repeated delivery replays the stored result and never runs the command twice. The ledger is saved to `control-ledger.json` in the state directory, so this also holds across restarts. A command still running when the process ended is settled as `failed` with `agentRestarted` and never run again.
- **Reconnect.** The agent follows the server's reconnect guidance (exponential backoff with jitter), honours `Retry-After`, and backs off for longer after a rejected credential or an unsupported version.
- **Fallback and switch.** While the socket is down, commands keep arriving through the HTTP ingest response. `control_enabled = false` in `config.toml` or `NODESTATS_CONTROL_ENABLED=false` turns the channel off, and the agent then behaves like one without a control channel.
- **Limits.** Frames are text only and at most 64 KiB, at most four commands run at once, and results that do not fit shrink step by step instead of being dropped.

---

## Updates

A managed agent built with the release public key checks for a signed update before starting. The update feed carries an Ed25519 signature and every binary a SHA-256 hash, both verified before anything is replaced. If the update host is unavailable, the agent continues with a verified cached release or the installed binary. Use a new container image to update Docker and Kubernetes deployments.

- `nodestats update` stages a signed release through the background service and restarts it (`--no-restart` leaves the restart to the next start, `--version` and `--channel` select a release, `--status` prints how the last update ended).
- The update job from the dashboard (`selfUpdate`) needs the `updater` capability and a managed agent. The staged release is started by the installed binary, which stays untouched as the rollback anchor: when the new release does not confirm its start, the agent rolls back and reports `updateRolledBack`. Containers, the desktop app, unmanaged agents and elevated agents report `updateUnsupported`.

---

## Network, VPN, Audit, Uptime & Inventory Sections

Five sections describe the network side of a machine. An old server ignores them, a missing section means "no change" and never "gone", and each one carries `tier`, `status`, `collectedAt` and `intervalMs`.

| Section | Tier | Platforms | Enabled by |
| --- | --- | --- | --- |
| `listeners` | Slow | Linux, macOS, Windows | `allow_network_inventory = true` |
| `meshVpn` | Medium | Linux, macOS, Windows | `allow_vpn_inventory = true` |
| `authEvents` | Medium | Linux, macOS, Windows | `allow_audit_events = true` |
| `uptimeChecks` | Medium | Linux, macOS, Windows | at least one `[[uptime.check]]` |
| `inventory` | Slow | Linux, macOS, Windows | always on, metadata only |

```toml
[vpn]
wireguard = true
tailscale = true
tailscale_ping = false
tailscale_ping_interval_secs = 300

[audit]
include_sources = false

[[uptime.check]]
name = "public site"
kind = "http"
target = "https://example.com/health"
interval_s = 60
timeout_s = 10
expect_status = 200
failure_threshold = 2

[[uptime.check]]
name = "database port"
kind = "tcp"
target = "10.0.0.5:5432"
allow_private = true
```

- `listeners` needs no extra privilege: sockets of other accounts are listed without owners and the section is marked `partial` with the reason.
- `[vpn]` switches each adapter. `tailscale_ping` runs `tailscale ping` against online peers on its own cadence (60 to 3600 seconds) and is off by default. WireGuard keys, endpoints, Tailscale login names, addresses and authentication URLs are never read into the report, and a peer is identified by a hash.
- `authEvents` reports counts per kind, service and five minute bucket, and the active login sessions. Linux reads the journal (or `auth.log` and `secure` when the journal is not readable), Windows reads the Security event log through `wevtutil` and macOS reads the unified log through `log show`. The position is persisted in `auth-events.json`, so a restart or a log rotation neither loses nor repeats events. User names and source addresses are sent only with `audit.include_sources = true`, and a source the account may not read is reported as `denied`, never as "no events". On a systemd host add the account to `systemd-journal` or `adm`. On Windows the Security log needs an elevated administrator or membership of the `Event Log Readers` group: run `nodestats setup --audit-log-access` so the background service can read it, and `nodestats unregister-startup` takes the membership away again only when setup added it.
- `[[uptime.check]]` entries are probed by at most four worker threads (at most 32 checks, `interval_s` clamped to 10 seconds to 24 hours). A check turns `down` only after `failure_threshold` failures. Redirects are limited to three and never lead to a private network unless the target is private and `allow_private = true`. HTTPS checks validate the certificate chain and report `notAfter` and the days remaining. Credentials in a target are refused and the query string is never reported.
- `inventory` is versioned, delivered at start and whenever it changes, and states `complete` and the list of `uncollected` fields. Disks are identified by a hash of the serial or WWN, never by a device node.

---

## Workload Sections, Benchmark & Cleanup

Besides the metrics, the agent sends read-only workload sections on the medium and slow tiers: `workloadDeep` (container exits, waiting reasons, claim usage), `serviceMap` (configured Docker network and Kubernetes Service topology), `cleanupInventory` (what could be removed and how much it frees), `workloadInventory` (which image every workload runs) and `imageFreshness`. They read Docker and Kubernetes through the `docker` and `kubectl` tools with a timeout and an output cap, and a source the agent may not read is reported as `denied` instead of an empty list.

- **Observed service map edges.** With `allow_traffic_summary = true`, `serviceMap` also draws `observed` edges from the established TCP connections. On Linux the agent reads them without extra privileges in the network namespace of every running workload (`/proc/<pid>/net/tcp`) and maps the addresses to the workloads of the same snapshot, per network. An edge counts connections (never requests or bytes, because no attributable per-connection counter exists), the sample is a point in time, and what cannot be attributed is counted under `traffic` instead of being guessed. On macOS (`netstat`, or `lsof` when the system shows `netstat` an empty table) and Windows (the native TCP table) the containers live in a virtual machine, so attribution is `unsupported` and only the connections of the machine are counted.
- **Image freshness** is off by default because it asks image registries whether the tag of a running image moved. Turn it on in `config.toml` with `[registry_check]` and `enabled = true` (`interval_secs` sets the cadence). The check is anonymous, HTTPS only, cached and limited to a few lookups per collection, and a registry that asks for credentials leaves the image `unknown`.
- **Benchmark.** `nodestats benchmark run --json` runs a fixed processor, memory and disk benchmark once and prints the result. It is bounded in time, threads, memory and disk space, removes its scratch directory under `<state dir>/benchmark/` when it ends, and a repeated `--run-id` returns the stored result without measuring again. `nodestats benchmark compare BASE CANDIDATE` compares two stored results of the same test version, and the `benchmark` section delivers the last result. Running it from the dashboard needs the `benchmark` capability, and Ctrl+C cancels a run.
- **Cleanup.** The dashboard can ask the agent to remove selected items from `cleanupInventory` (at most 200 per command, dry runs supported). It needs the `cleanup` and `dockerControl` capabilities. The agent probes every item again right before it acts, so an object that is gone, was recreated or became used is skipped and reported, never removed. Freed space is measured, never assumed.

---

## Status for Status Bars

`nodestats status --json` prints the latest readings of the running agent as one line of JSON. It only reads a small file, `status.json`, that the agent rewrites on every fast tick. It never starts a collector, so polling it is cheap.

The agent publishes the file in two places: the private state directory (owner only) and a system location that every user can read (`/run/nodestats/status.json` on Linux, `/var/run/nodestats/status.json` on macOS, `%ProgramData%\NodeStats\status\status.json` on Windows), which the background service installed by `nodestats setup` writes. `status --json` checks the state directory first and then the system location. The file never holds a secret.

```json
{
  "text": "CPU 12% RAM 41%",
  "tooltip": "CPU 12.3%\nRAM 41.2%\nTemperature 55 °C (CPU die)\nUpdated 1 s ago",
  "class": "ok",
  "state": "fresh",
  "stale": false,
  "updatedAt": "2026-12-14T09:30:00.123Z",
  "cpu": 12.34,
  "ram": 41.2,
  "gpu": 5.0,
  "net": { "down": 1500.0, "up": 250000.0 },
  "power": { "watts": 12.5, "label": "Package" },
  "temperature": 55.0
}
```

`text`, `tooltip` and `class` are the fields of a Waybar module. `cpu`, `ram` and `gpu` are percentages, `net` is bytes per second, and a reading the machine does not have is left out, never reported as zero.

| `class` | `state` | Meaning | Exit code |
| --- | --- | --- | --- |
| `ok`, `warning`, `critical` | `fresh` | Updated within three reporting intervals, at least 10 seconds. `warning` starts at CPU 75%, RAM 85% or 80 °C, `critical` at CPU 90%, RAM 95% or 90 °C | 0 |
| `stale` | `stale` | The cache is older than that. The last values are still printed | 3 |
| `offline` | `missing` | The agent never published a cache | 4 |
| `offline` | `corrupt` | The file is unreadable, too large, malformed or has out-of-range values | 5 |

Add `--exit-zero` for status bars that hide a module whose command fails. A Waybar module:

```jsonc
"custom/nodestats": {
    "exec": "nodestats status --json --exit-zero",
    "return-type": "json",
    "interval": 2,
    "format": "{}",
    "tooltip": true
}
```

---

## Docker & Kubernetes

### Docker Compose

```yaml
services:
  nodestats-client:
    build: https://github.com/baranyaigabor/NodeStats.git
    image: nodestats-client:local
    restart: unless-stopped
    environment:
      NODESTATS_SERVER: https://api.nodestats.hu
      NODESTATS_NAME: Docker client
      NODESTATS_WORKLOAD: ${COMPOSE_PROJECT_NAME}/nodestats-client
    volumes:
      - nodestats-identity:/state

volumes:
  nodestats-identity: {}
```

```sh
docker compose up -d --build nodestats-client
docker compose logs -f nodestats-client
```

Pair with the code printed in the container logs, or set `NODESTATS_ENROLL_TOKEN` to a dashboard enrollment token to enroll on the first start. The container runs as an unprivileged user and needs no Docker socket or host mounts. Preserve the identity volume when replacing a container, and give every independent installation its own volume.

### Kubernetes

```sh
docker build -t nodestats-client:local https://github.com/baranyaigabor/NodeStats.git
kubectl apply -f kubernetes.yaml
kubectl logs -f deployment/nodestats-client
```

The persistent volume claim preserves pairing credentials across pod restarts without requiring Kubernetes API cluster permissions. `kubernetes.yaml` reads an optional `nodestats-enrollment` Secret (key `token`) for enrollment on the first start.

---

## Security & Credentials

- **Outbound-only connections**: No listening ports or inbound firewall holes on monitored servers. The control channel is a WebSocket the agent opens itself.
- **No shared secret paste**: Every machine negotiates its own random token during one-time browser approval or enrollment. Credentials are locked exclusively by the running process in `identity.json` under the OS user's data directory (or `NODESTATS_STATE_DIR`).
- **Least privilege by default**: Every control and every privacy-relevant section is off until you allow it, `read_only` revokes every write capability, and an invalid `config.toml` fails closed.
- **Signed updates**: Managed binaries verify an Ed25519 signature and SHA-256 hash before applying updates, falling back cleanly if an update server is unreachable.
- **Transport**: Remote servers require HTTPS (plain HTTP is rejected except for loopback and Docker host gateways).
- **Cloudflare Access**: Place a user-readable `cloudflare-access.json` file alongside `identity.json` for Zero Trust Service Auth origins:

```json
{
  "server": "https://nodestats.example.com",
  "clientId": "ACCESS_SERVICE_CLIENT_ID",
  "clientSecret": "ACCESS_SERVICE_CLIENT_SECRET"
}
```

Use credentials from a Cloudflare Access Service Auth policy for that app and restrict the file to your user. The agent sends these headers only to the configured HTTPS origin.

See [SECURITY.md](SECURITY.md) to report vulnerabilities.

---

## Building & Testing from Source

Requires the current stable Rust toolchain (`edition = "2024"`).

```sh
cargo fmt --check
cargo clippy --locked --all-targets -- -D warnings
cargo test --locked
cargo build --locked --release
```

Maintainer instructions for tagging releases, signing APT/RPM repositories, and updating Homebrew formulas live in [docs/DISTRIBUTION.md](docs/DISTRIBUTION.md).

## License

[MIT](LICENSE) © Gabor Baranyai
