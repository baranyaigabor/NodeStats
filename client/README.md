# NodeStats client

Install the current stable Rust toolchain, then run these commands from the NodeStats repository root. Use the local URL printed by the web stack.

```sh
cargo install --locked --path client
nodestats run --server http://localhost:8081 --name "Studio Mac"
```

Sign in to the dashboard, choose **Connect node**, and enter the one-time code printed by the client. The node name defaults to the hostname. Future runs reuse the account pairing. Run `nodestats snapshot` to inspect one sample locally or `nodestats run --help` for all options. The running process sends an immediate snapshot after its two-second warmup, then reports every two seconds until stopped. After an interruption the next successful sample resumes live reporting.

Samples keep their JSON fields and reporting cadence. For larger uploads the agent uses gzip when it saves bytes. If a server rejects gzip with HTTP 415, the agent retries the same sample as plain JSON and keeps using plain JSON until restarted.

## Outage backlog

When a live upload fails before the request body is sent (DNS, connect failure, proxy connect/auth) or the server answers HTTP `429` or `5xx`, the agent buffers `{ at, metrics }` only (never tasks, commands, workload control or sections) under `<state dir>/backlog/`. Connection errors that may happen after the body was transmitted (for example I/O resets or malformed HTTP responses) drop the sample instead of buffering it to avoid double counting.

- **Layout:** `node.json` (the paired node ID) and append-only concatenated gzip segments `<segmentId>.ndjson.gz` (mode `0600` on Unix, directory `0700`). A damaged tail is truncated on recovery; an unreadable segment is deleted with a log line.
- **Limits:** at most 1 sample every 10 seconds, one segment per 5 minutes (capped at 60 samples per segment), 24 hours age cap, 64 MB disk cap (oldest evicted first), and writes pause when the filesystem has less than 500 MB free. Disk or permission errors are logged and never interrupt live reporting.
- **Replay:** starts only after a live sample succeeds, uploads newest segment first to `POST /api/monitor/samples/backfill` at most once every 2 seconds (backing off on errors), never exits on `4xx`, drops segments on `400`/`413`, keeps the backlog and retries hourly on `404`, and clears the backlog when paired again or when the node ID changes.
- **Live status:** while buffered segments remain, live samples include an optional `backlog` object (`pendingSegments`, `pendingSamples`, `oldestAt`, `uploading`).

Configure it in `config.toml`:

```toml
[backlog]
enabled = true
max_mb = 64 # clamped to 1..=4096
```

## Start the collector in the background

Install the NodeStats collector for your platform, then run `nodestats setup --server https://nodestats.hu`. On Linux, extract the archive and run `./nodestats setup`. Run setup from your regular account. Approve the printed code in the workspace, then grant the operating system's permission to register startup. An existing pairing is reused.

- **macOS:** launchd starts NodeStats at machine startup. The service runs as your user and never prompts for the optional chip power sampler.
- **Windows:** Task Scheduler starts the collector at boot as Local Service and again within a minute whenever the process has ended, so a crash does not leave the agent off. Setup copies the pairing and optional Cloudflare Access file into private service storage under `C:\Program Files\NodeStats Agent\state`. The service can create and change its own files there (status cache, control ledger, authentication-event state, benchmark and update storage), but it can only read `identity.json`, `cloudflare-access.json` and an existing `config.toml`, and other local accounts have no access. Run setup again after changing either credential or after creating `config.toml`, so the new file is read-only for the service as well.
- **Linux:** systemd or OpenRC starts the collector at boot under your account. Setup uses sudo to register the service and installs the extracted executable in `/usr/local/bin`. On a system with a different init, run `nodestats run` under its supervisor.
- **Docker and Kubernetes:** keep the collector in the foreground inside the container. Docker's `unless-stopped` restart policy or the Kubernetes Deployment starts and supervises it and the mounted state preserves pairing.

After setup you can close the terminal. Use `nodestats status`, `nodestats stop`, and `nodestats start` to manage the background service. Stopping the service pauses it until you start it again or reboot. On Windows a stop also holds across a reboot, because it disables the startup task until the next start. Stop the running service before rerunning setup. Use `nodestats run` for foreground diagnostics.

### Remove the background agent

On Windows the NodeStats uninstaller runs `nodestats unregister-startup`, which removes the startup task, the copy of the agent under `C:\Program Files\NodeStats Agent` with its pairing, and the system status directory under `C:\ProgramData\NodeStats`.

On Linux and macOS there is no removal command yet. Remove the service by hand, then delete the state directory (`~/.config/NodeStats` on Linux, `~/Library/Application Support/NodeStats` on macOS) to forget the pairing:

```sh
sudo systemctl disable --now nodestats
sudo rm /etc/systemd/system/nodestats.service /usr/local/bin/nodestats
sudo systemctl daemon-reload
```

On OpenRC use `sudo rc-service nodestats stop`, `sudo rc-update del nodestats default` and remove `/etc/init.d/nodestats`. On macOS use `sudo launchctl bootout system/com.nodestats.agent`, `sudo launchctl bootout system/com.nodestats.agent.prepare` and remove the two plists named `com.nodestats.agent` and `com.nodestats.agent.prepare` from `/Library/LaunchDaemons`.

The packaged desktop application opens in the tray at user sign-in after its first launch and keeps running when its window closes. It uses the operating system's login items or the Linux desktop's autostart directory. Approve the login item in system settings if macOS requests it.

A managed agent built with the release public key checks for a signed update before starting. If the update host is unavailable, the agent continues with a verified cached release or the installed binary. Use a new container image to update Docker and Kubernetes deployments.

## Sampling tiers

Every provider collects on its own thread into a timestamped slot, so a slow tool never delays the live readings.

| Tier   | Cadence                                                                                                 | Providers                                                                                                                                                                                                                                                                                 |
| ------ | ------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Fast   | The refresh interval the server sets, or the desktop local interval. The default is one to two seconds. | CPU and per-core load, RAM, network throughput, volumes and temperatures (`devices`), hardware sensors and power (`sensors`), NVIDIA boards (`gpu`)                                                                                                                                       |
| Medium | 10 seconds by default, 2 to 120 seconds                                                                 | Workload discovery for Docker, Kubernetes, Multipass and libvirt (`workloads`), engine reachability for the capability report, the background process sample (`processSample` section), mesh VPN peers (`meshVpn`), login and audit events (`authEvents`), uptime checks (`uptimeChecks`) |
| Slow   | 5 minutes by default, 1 to 60 minutes                                                                   | S.M.A.R.T. (`smart`), listening sockets (`listeners`), machine inventory (`inventory`)                                                                                                                                                                                                    |

- Ticks sit on a fixed grid. A provider that overruns skips the ticks it missed and never runs a burst of catch-up collections.
- A value that is older than its freshness window keeps its original `collectedAt` and is reported with `status: "stale"`. It is dropped after ten times its cadence, and the section then reports `stale` without values. A provider that never finished reports `unknown`. A source the agent may not read reports `denied`, and a source the machine does not have reports `unsupported`. A real zero is a number and never one of these.
- `Sample.sections` is optional and lists `tier`, `status`, `collectedAt`, `partial` (only when true) and `intervalMs` for each provider that contributes rows to `metrics`. Old servers ignore it. The pluggable top-level sections below carry the same fields inside their own object.
- The background process sample (`processSample`) carries the 25 busiest processes, is always `partial: true`, and exists only while task sharing is allowed. A server must never infer from a missing entry that a process exited. It is a complete snapshot of itself and never a diff, so nothing has to be replayed after a reconnect. The complete Task Manager list stays a separate path.
- S.M.A.R.T. runs in the desktop app as before. On a service or foreground host it is off until you opt in with `enable_smart = true`, and the values are then uploaded. A change takes effect after the next start.

Set the medium and slow cadences in `config.toml` (`medium_interval_secs`, `slow_interval_secs`) or with `NODESTATS_MEDIUM_INTERVAL_SECS` and `NODESTATS_SLOW_INTERVAL_SECS`. Values outside the range are clamped, and cadence changes apply to the running agent within a couple of seconds.

## Adding a section provider

A section is a named, optional, top-level JSON object of a sample, such as `capabilities` or `processSample`. Section providers plug into a registry, so a new package adds a section without touching the run loops. The registry lives in `src/sections.rs`.

```rust
use crate::{
    scheduler::{Context, Tier},
    sections::{Delivery, SectionProvider},
};
use serde_json::{Value, json};
use std::time::Duration;

pub(crate) struct Uptime;

impl SectionProvider for Uptime {
    fn name(&self) -> &'static str {
        "uptime"
    }

    fn tier(&self) -> Tier {
        Tier::Slow
    }

    fn delivery(&self) -> Delivery {
        Delivery::OnChange {
            ignore: &["sampledAt"],
            refresh: Duration::from_secs(3600),
        }
    }

    fn collect(&mut self, _context: &Context) -> Option<Value> {
        Some(json!({"bootedAt": "2026-01-01T00:00:00Z", "sampledAt": "2026-01-01T00:05:00Z"}))
    }
}
```

Then register it with one line in `sections::standard`, next to the existing providers:

```rust
log_registration(sections.register(scheduler, Uptime));
```

The API in `src/sections.rs`:

| Item                                                                               | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| ---------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `trait SectionProvider: Send + 'static`                                            | One section. Implementors are moved to the worker thread of their tier.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `fn name(&self) -> &'static str`                                                   | The top-level field name. A camelCase ASCII identifier of at most 32 characters that starts with a lower-case letter. It must be unique and must not be one of `RESERVED_NAMES` (`at`, `metrics`, `sections`, `tasks`, `workloadControl`, `sample`, `metalFps`).                                                                                                                                                                                                                                                                                                                                                                                    |
| `fn tier(&self) -> Tier`                                                           | `Tier::Fast`, `Tier::Medium` or `Tier::Slow`. The scheduler runs `collect` on its own thread at the cadence of the tier, so a slow provider only delays its own section.                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `fn partial(&self) -> bool`                                                        | Defaults to `false`. Return `true` for a bounded sample, so the server never infers that something is gone because it is missing.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `fn delivery(&self) -> Delivery`                                                   | Defaults to `Delivery::PerCollection`. See below.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `fn availability(&self) -> Availability`                                           | Defaults to `Availability::Available`. Called right after every `collect`. Return `Availability::Denied` when the source exists but the agent has no permission to read it, and `Availability::Unsupported` when the machine has no such source. The section then appears with `status` `denied` or `unsupported` even when `collect` returned `None`.                                                                                                                                                                                                                                                                                              |
| `fn grant(&self) -> Grant`                                                         | Defaults to `Grant::Unconditional`. Return `Grant::of(switch_is_on)` (`Given` or `Withheld`) when a switch outside the provider, such as an opt-in capability, decides whether it collects. The worker then looks at the switch every 5 seconds. When it is turned on the section collects at once, after a spread of at most 5 seconds, so a freshly enabled section reports within seconds and not after the next slow tick. When it is turned off a section that reported a value is sent once with `status: "denied"` and `reason: "policy"`, so a consumer stops showing the old value as current. A section that never reported stays absent. |
| `fn collect(&mut self, context: &Context) -> Option<Value>`                        | Returns the section payload. `Context::interval` is the current cadence of the tier. `None` means there is nothing to report, and the section is left out. It may block.                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `Sections::register(&mut self, &Scheduler, provider) -> Result<(), RegisterError>` | Validates the name (`InvalidName`, `Reserved`, `Duplicate`), starts the worker and adds the provider.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `Sections::pending(&self, Instant) -> Batch`                                       | The sections that are due for the next sample. The run loops call it, never a provider.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `Sections::confirm(&mut self, &Batch, Instant)`                                    | Called after the server accepted the sample. Until then a section stays due and is retried with the next sample.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |

The payload must be a JSON object of at most 256 KiB serialized. Anything else is dropped and logged once. The registry adds the fields `tier`, `status` (`ok`, `stale`, `unknown`, `denied` or `unsupported`), `collectedAt`, `partial` (only when true) and `intervalMs` to the object and replaces any payload field of the same name. A section is therefore always flat: payload fields and metadata side by side. A value that is older than the freshness window of its tier keeps its original `collectedAt` and reports `stale`. A time field that changes with every collection counts as a change for `OnChange` unless it is listed in `ignore`.

`intervalMs` states the cadence at which the section reaches the server, and the server calls a section stale after three times that value. The registry therefore writes it from the delivery mode, never from the tier alone: `PerCollection` and `Always` advertise the sampling interval of the tier, and `OnChange { refresh }` advertises the larger of the tier interval and `refresh`, because an unchanged section is only sent again after the refresh period. A provider does not set it. The table in "Sample tier metadata" of `docs/spec/contracts.md` lists the value of every standard section, and a test walks all of them against the freshness rule of the server.

`Delivery` decides when a collected section goes into a sample:

| Delivery                       | The section is sent                                                                                                                                                                                                                                                                                                                        |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `PerCollection`                | Once for every collection, and again until an upload with it succeeded. Nothing is sent while the section is stale or empty, but a `denied` or `unsupported` section goes out once with only its metadata. Use it for results and snapshots.                                                                                               |
| `OnChange { ignore, refresh }` | When its payload differs from the last confirmed one, not counting the top-level fields in `ignore`, and at the latest after `refresh`. A change of the `status` counts as a change. The first report always goes out. Use it for state that rarely changes, such as the capability report (`ignore: ["reportedAt"]`, `refresh` one hour). |
| `Always`                       | With every sample. While nothing usable exists it still appears with only its metadata, so `unknown` and `stale` stay distinguishable from a real value. Use it only for small sections.                                                                                                                                                   |

A provider that depends on a permission or on optional hardware reports what it found through `availability`. The worker reads it right after `collect`, so `collect` records the outcome and `availability` returns it:

```rust
use crate::{
    scheduler::{Availability, Context, Tier},
    sections::SectionProvider,
};
use serde_json::{Value, json};
use std::{fs, io::ErrorKind};

pub(crate) struct Journal {
    availability: Availability,
}

impl SectionProvider for Journal {
    fn name(&self) -> &'static str {
        "journal"
    }

    fn tier(&self) -> Tier {
        Tier::Medium
    }

    fn availability(&self) -> Availability {
        self.availability
    }

    fn collect(&mut self, _context: &Context) -> Option<Value> {
        match fs::read_dir("/var/log/journal") {
            Ok(entries) => {
                self.availability = Availability::Available;
                Some(json!({"files": entries.count()}))
            }
            Err(error) if error.kind() == ErrorKind::PermissionDenied => {
                self.availability = Availability::Denied;
                None
            }
            Err(_) => {
                self.availability = Availability::Unsupported;
                None
            }
        }
    }
}
```

The built-in providers use the same hook. S.M.A.R.T. reports `denied` when every listed drive refuses access and `unsupported` when the bundled `smartctl` is missing or no drive supports SMART. The NVIDIA provider (`gpu`) reports `unsupported` without `nvidia-smi` or a loaded driver and `denied` when the user may not query the boards. `workloads` reports `unsupported` when none of Docker, `kubectl`, Multipass or `virsh` is installed. A source that is merely not answering stays `ok`, `stale` or `unknown`.

`capabilities` (`src/capabilities.rs`) and `processSample` (`src/process_sample.rs`) are built on this API. A desktop-local agent writes the sections as top-level fields of its envelope beside `sample`, so `capabilities` keeps its place there.

The hardware sections `appleSilicon` (Fast tier, macOS on Apple Silicon only), `gpuDetails` (Medium, partial) and `power` (Medium) live in `src/hardware/`. A host agent and a desktop-local agent both report them. They report batteries, GPU adapters with per-process GPU memory and the Apple chip power domains, each with a per-source state. A Network UPS Tools server is read only when `[nut]` in the configuration file or `NODESTATS_NUT_HOST` names it. The fields, units, sign conventions and status semantics are in `docs/spec/sections/hardware.md`.

## Capability policy

One policy decides what the agent may do, whatever started it. Every capability is off in a host agent until you allow it. The desktop app on its own machine keeps the controls it always had.

The policy sources, from the strongest to the weakest:

1. `read_only`, from `--read-only`, `NODESTATS_READ_ONLY` or `config.toml`. It is sticky. Once any source sets it, nothing clears it. Write capabilities (force quit, Docker and Kubernetes control, benchmark, updater, cleanup) are refused. Reading (task list, logs) continues.
2. Command-line switches (`--allow-task-management`, `--allow-workload-management`).
3. Environment variables, the upper-case key name with the `NODESTATS_` prefix, for example `NODESTATS_ALLOW_DOCKER_CONTROL=true`. Booleans accept `1`, `true`, `yes`, `on` and their opposites.
4. `config.toml` in the state directory, the same directory as `identity.json`.
5. `desktop-settings.toml` in the same directory, the file the desktop app writes from its Settings menu (see [Desktop settings file](#desktop-settings-file)).
6. The defaults of the entry point.

```toml
read_only = false
allow_task_management = true
allow_workload_management = true
allow_docker_control = true
allow_k8s_control = false
allow_process_kill = true
allow_log_read = true
allow_benchmark = false
allow_stress = false
allow_updater = false
allow_cleanup = false
allow_service_control = false
medium_interval_secs = 10
slow_interval_secs = 300
enable_smart = false
allow_network_inventory = false
allow_vpn_inventory = false
allow_audit_events = false
allow_startup_inventory = false
```

`allow_remote_exec` is reserved. It can never be enabled, and setting it to `true` fails closed like any other invalid configuration.

A file that cannot be read, is larger than 64 KiB, is not valid TOML or contains an unknown key (a typo must not silently relax a safeguard) fails closed. The agent forces read-only, logs the reason and the line once, and applies the file again as soon as it is valid. A malformed environment variable behaves the same way.

### Desktop settings file

The desktop app changes the agent through `desktop-settings.toml`, a separate file with exactly the schema of `config.toml`. Your hand-written `config.toml` is never touched and always wins: a key that `config.toml`, the environment or a command-line switch sets is shown as locked in the app. `vpn` and `audit` merge key by key between the two files. `uptime`, `nut` and `registry_check` are taken whole from the stronger file.

The settings file is read again every two seconds like `config.toml`, so a change applies without a restart. The one exception is `enable_smart` on a background agent, which is read when the collector starts. A broken settings file is ignored on its own, the reason is logged once, and `config.toml` stays valid. The file may not contain `allow_remote_exec = true` or `allow_updater`, otherwise it is ignored as broken.

The app reads and writes it only through the collector binary:

```sh
nodestats config show [--state-dir <dir>] [--entry host|desktop-local] [--json]
echo '{"vpn": {"wireguard": false}}' | nodestats config apply [--state-dir <dir>] [--entry host|desktop-local]
```

Without `--state-dir` (or `NODESTATS_STATE_DIR`) both use the default directory of this user. Both accept the switches the agent was started with (`--allow-task-management`, `--allow-workload-management`, `--read-only`) so the reported sources match the running agent, and print one JSON document.

- `show` lists every key with its `group`, `kind`, `layers` (`overlay`, `file`, `env`, `flag`), `effective` value, `source` (a layer or `default`), `locked`, `editable`, `restartRequired`, `raisesPrivilegeWhen` and, for numbers, `bounds`. It also reports the state of both files, the policy `revision`, the limits of uptime checks and the checks the agent rejected. `allow_remote_exec` and `allow_updater` are never listed.
- `apply` reads a JSON merge patch shaped like the file. A `null` removes a key or table. Every key is validated, numbers are clamped into the range the agent uses (listed under `clamped`) and nothing is written unless all keys pass. Rejections come back per key in `errors` with exit code 1, for example `uptime.check[2]` or `nut.port`. A successful write is atomic, mode 0600, and the response carries the new `state`.

### Legacy switches

| Switch                                                       | Capabilities it grants                                                                                                |
| ------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------- |
| `--allow-task-management` or `allow_task_management`         | `taskManagement`, `processRead`, `processKill`                                                                        |
| `--allow-workload-management` or `allow_workload_management` | `workloadManagement`, `dockerControl`, `kubernetesControl`, `logRead`                                                 |
| No switch, desktop app (`desktop-local`)                     | `taskManagement`, `workloadManagement`, `dockerControl`, `kubernetesControl`, `processRead`, `processKill`, `logRead` |

Within one source a specific key refines a legacy switch of the same source. `allow_workload_management = true` with `allow_docker_control = false` leaves Docker control off. A switch of a stronger source wins over a key of a weaker one, so a flag grant is revoked at runtime with `read_only = true` in `config.toml` or by restarting without the flag. `benchmark` gates the standard `runBenchmark`, `stress` gates `runBenchmark` in the stress and stability modes, `updater` gates `selfUpdate` and `cleanup` gates `cleanup` (together with `dockerControl`).

### What is reported and enforced

- The agent reports `capabilities` (contract version 1) in the sample at startup, whenever the policy or an engine's reachability changes, and at least once an hour. `effective` is the intersection of the policy, the reachable engines and read-only mode. `engines` shows `available`, `unavailable`, `denied` or `unknown` for Docker, Kubernetes and processes. The section carries the metadata fields `tier`, `status`, `collectedAt` and `intervalMs` next to the report. The desktop app receives the same object in the `capabilities` field of a local sample line.
- The policy is read again for every command, so a revoked capability applies to the next command. The agent refuses a command whose capability is not granted, whose engine cannot be reached, whose `expiresAt` has passed or whose targeted state is older than the allowed window. A refused command is reported as `unavailable` and the reason is written to the log.

## Control channel

`nodestats run` opens one persistent, agent-initiated WebSocket to `ws(s)://<server>/api/monitor/control` (protocol version 1, subprotocol `nodestats.control.v1`, specification in `docs/spec/control-protocol.md`). Nothing listens on the machine. The node credential travels in the `Authorization` header of the upgrade request, so a revoked credential never gets a socket. `https://` servers use `wss://` with the bundled web PKI roots. Plain `ws://` is only used for the loopback origins the pairing step already allows. The Cloudflare Access headers of the paired credentials are sent on the upgrade request as well.

The channel delivers the commands `processForceQuit`, `workloadAction`, `workloadLogs`, `selfUpdate`, `runBenchmark`, `cancelBenchmark` and `cleanup`, and the read-only log streams of `logStream.v1`. Each one is checked against the same policy that gates the HTTP path (`Authority::authorize`): the grant, read-only mode, `expiresAt`, the age of the targeted state and the engine probe. A refusal is sent back as the exact result the server stores, for example `denied` with `capabilityMissing` or `readOnly`, `unavailable` with `engineUnavailable`, `expired`, and the human readable reason from the policy. The policy is read again for every command, so toggling a grant in `config.toml` applies to the next command. The capability report is sent in `hello`, whenever the policy or an engine changes (checked every two seconds), after a `pong` that asks for a `resync` and at least once an hour.

- **Single execution.** A bounded ledger (256 commands, newest kept) records every command id and, when the command has one, its `requestId`. A repeated delivery replays the stored `ack` and `result` and never runs the command a second time. The same ledger keeps the HTTP path from running a command the socket already took, because the server hands a command to exactly one channel.
- **Restarts.** The ledger is saved to `control-ledger.json` in the state directory (atomic write, owner only, a corrupt file is set aside as `.corrupt` and the agent starts with an empty ledger). A command that was delivered again after a restart is answered from the ledger and never runs twice. A command that was still running when the process ended is settled by its executor: `selfUpdate` reports the settled job record, every other kind ends as `failed` with `agentRestarted` and is never run again. Such a command is listed in `hello.resume.inflight` until its result exists, and results the server did not confirm with `stored` are listed in `hello.resume.unconfirmed`.
- **Reconnect.** The agent follows the `reconnect` guidance of the `welcome` message (exponential backoff with jitter), honours `Retry-After` on `429`, pauses 60 seconds after a rejected credential (`401`, `403`, close `4401`), 5 minutes after an unsupported version (`426`, `404`, close `4426`) and waits for the maximum delay after being replaced by another connection (close `4409`). Each state change is logged once. Results that were not confirmed with `stored` are sent again after a reconnect, paced by a token bucket below the server's inbound limit.
- **Fallback.** While the socket is down, commands keep arriving in the ingest response. Without the socket the agent behaves like an agent that has no control channel.
- **Switch.** `control_enabled = false` in `config.toml` or `NODESTATS_CONTROL_ENABLED=false` turns the channel off. The environment variable wins over the file. The file is checked while the agent runs: switching it off closes the socket with a normal close, switching it on connects again.
- **Limits.** Frames are text only and at most 64 KiB. Oversized and binary frames from the server end the session with close `1002` and the agent reconnects. A malformed message is logged and ignored. A command result that does not fit shrinks step by step: first its log excerpt, then the item messages of a typed cleanup outcome, and last the typed `output.benchmark` and `output.cleanup` themselves (the log text stays). At most four commands run at once. Unknown message types and command kinds are tolerated.
- **selfUpdate.** The command (`{ channel?, version? }`, never a URL) needs the `updater` capability and a managed agent (`nodestats run --managed`, started by the service and restarted by it on exit code 75). The job from `src/update/job.rs` stages a release after verifying its signature and hash, and then the agent leaves with exit code 75 so its supervisor starts the staged release. The new process finds the settled job record, reports it (`succeeded`; `failed` with `updateRolledBack` when the new release did not confirm its start; `unavailable` with `updateUnsupported` for containers, the desktop app, agents that are not managed and elevated agents) and only then forgets it, after the server confirmed it with `stored`.
- **runBenchmark.** Arguments are all optional: `runId` (1 to 64 letters, digits, `-`, `_`, the command id by default; the server always sends one), `mode` (`standard`, `stress` or `stability`; the two load modes need the `stress` capability and carry `durationSeconds` of 10 to 1800, `workloads` out of `cpu`, `memory`, `disk` and `combined`, `verifyResults` and `allowOnBattery` instead of `cases`), `cases` (`cpu`, `memory`, `disk`), `threads`, `cpuIterations`, `memoryBytes`, `diskBytes`, `blockBytes` and `randomReads`. Values outside the limits of the machine are refused as `invalidArguments`, never clamped. The result is `succeeded` for a completed run, `failed` with `benchmarkFailed` or `benchmarkCancelled`, and `unavailable` with `benchmarkBusy` while another run holds the lock. A load run that the agent stops on its own ends `failed` with the reason as code (`benchmarkTemperature`, `benchmarkThermal`, `benchmarkSpeedLimit`, `benchmarkBattery`, `benchmarkMemory`, `benchmarkDisk` or `benchmarkChannelLost`) and a wrong result with `benchmarkVerificationFailed`, both with the report. A load run that is refused before it starts (battery power, low memory or disk, `benchmarkResting` inside the 10 minutes of rest) is `unavailable` with the same code and no report. Every result of a run that measured carries the report in `output.benchmark` (version 1, the `BenchmarkRunReportSchema` of the server), also a cancelled or failed one with the numbers it has, so the numbers arrive with the result and do not wait for the `benchmark` section, which delivers the same stored report later. A run id that has a stored result is never measured again and answers with that stored report.
- **cancelBenchmark.** Arguments are `{ runId }`. The agent asks the run with that id, if it is measuring, to stop and answers `succeeded` once the run has actually stopped (within 10 seconds, otherwise `failed` with `benchmarkStopPending`). The run itself ends with `failed` `benchmarkCancelled` and a report whose interrupted test says `cancelled`, which the server settles as cancelled because the user asked for it. A run that is not measuring here (finished, never started, already replayed) answers `unavailable` with `benchmarkNotRunning`. Stopping needs no grant and works in read-only mode, because it only ends work the policy allowed to start; a malformed `runId` is `invalidArguments`.
- **cleanup.** Arguments are `{ items: [{ id, kind, name, instance }], dryRun? }` with at most 200 items, exactly the entries the `cleanupInventory` section listed. The job probes every item again right before it acts, so an object that is gone, was recreated or became used is skipped and reported, never removed. The result is `succeeded` (also for skipped items and dry runs), `failed` with `cleanupFailed` when an item could not be removed, and `unavailable` with `notSupported` for kinds that are listed read-only (Kubernetes objects, the system log). Whatever the job ended with, the result carries the typed outcome in `output.cleanup` (`{ dryRun, results: [{ id, status, attempts, retryable, estimatedBytes?, reclaimedBytes?, message? }] }`, at most 64 items, the `CleanupOutcomeSchema` of the server) and, as a fallback for a server that does not read it, the text report in `output.logs` on success. `reclaimedBytes` is measured per item and never assumed: Docker's own total for a build cache prune, otherwise the size Docker listed for the object right before the removal, counted only when a fresh listing right after it no longer holds the object. An image that only lost one of several tags is still held and reports `0`; when the listing after the removal cannot be read the field is left out instead of guessed. Docker prints sizes with four significant digits, so the figure is that precise. A retry is a new command with the failed items.
- **Log streams.** An agent that can read logs lists `logStream.v1` in `hello.features`. A `logSubscribe` opens a read-only stream of one Docker container or compose service (at most four at a time, a window of at most 15 minutes, the `tail` clamped to 200 lines). Lines are batched into `logChunk` messages every 100 to 250 ms and paced by the limits of the subscription: lines above the rate are dropped and counted in `dropped`. The permission is checked again every two seconds, so a revoked `logRead` ends the stream with `logEnd` `denied`. Targets that are not Docker end with `unsupported`. Closing the connection, a server `logEnd` or the end of the window stops the `docker logs --follow` process behind it.
- **Not covered.** There is no proxy support (the same limit as the HTTP ingest). The agent answers `unavailable` with `notSupported` for a kind it has no executor for.

On Windows a process can only be force quit by an agent that runs unelevated. An elevated agent reports the process engine as `denied` and refuses `processForceQuit` with `engineDenied`.

Adding an executor means implementing `CommandExecutor` (`src/control/executor.rs`) for a kind, registering it in `standard_registry` (`src/control/mod.rs`) and deciding its capability through the shared `Gate`. The dispatcher, the ledger, the expiry check and the result encoding are generic.

## Network, VPN, audit, uptime and inventory sections

Five sections describe the network side of a machine. They are plain section providers, so an old server ignores them, a missing section means "no change" and never "gone", and each one carries `tier`, `status`, `collectedAt` and `intervalMs` like every other section. The field reference, units and privacy rules are in `docs/spec/sections/network.md`.

| Section        | Tier   | Platforms             | Enabled by                                                                                                                                                                 |
| -------------- | ------ | --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `listeners`    | Slow   | Linux, macOS, Windows | `allow_network_inventory = true`                                                                                                                                           |
| `meshVpn`      | Medium | Linux, macOS, Windows | `allow_vpn_inventory = true`                                                                                                                                               |
| `authEvents`   | Medium | Linux, macOS, Windows | `allow_audit_events = true`                                                                                                                                                |
| `uptimeChecks` | Medium | Linux, macOS, Windows | at least one `[[uptime.check]]`                                                                                                                                            |
| `inventory`    | Slow   | Linux, macOS, Windows | always on, metadata only                                                                                                                                                   |
| `startupItems` | Slow   | Linux, macOS, Windows | `allow_startup_inventory = true` (enabled locally on desktop app); changing user items requires `allow_service_control = true` (off by default, blocked in read-only mode) |

The three opt-in switches are capabilities (`networkInventory`, `vpnInventory`, `auditEvents`). They are off in a host agent until allowed, they are read capabilities that read-only mode does not revoke, and the sections stay silent and read nothing while they are off. `listeners` also needs no extra privilege: sockets of processes of other accounts are listed without owners and the section is marked `partial` with the reason.

```toml
allow_network_inventory = true
allow_vpn_inventory = true
allow_audit_events = true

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

- `[vpn]` switches each adapter. `tailscale_ping` runs `tailscale ping` against online peers on its own cadence (`tailscale_ping_interval_secs`, 60 to 3600 seconds) and is off by default. WireGuard keys, pre-shared keys, endpoints, Tailscale login names, addresses and authentication URLs are never read into the report; a peer is identified by a hash.
- `authEvents` reports counts per kind, service and five minute bucket, and the active login sessions. Linux reads the journal with a cursor, or `auth.log` and `secure` by inode and offset when the journal is not readable; the first read looks back 24 hours and takes the journal in pages of at most 4 MiB, four pages per sample, so a busy host catches up over a few samples instead of failing. Windows reads the Security event log through `wevtutil` (ids 4624, 4625, 4634, 4647 and 1102) and resumes from the highest record id it counted; a cleared or recreated log is detected and reported as `logCleared`. macOS reads the unified log through `log show` (`loginwindow`, `authd`, `sshd`, `su`, `sudo` and `login`) at most once a minute and resumes from a timestamp cursor. The position is persisted in the state directory (`auth-events.json`), so a restart or a log rotation neither loses nor repeats events. User names and source addresses are sent only with `audit.include_sources = true`. A source the account may not read is reported as `denied`, never as "no events". On a systemd host add the account to `systemd-journal` or `adm`. On Windows the Security log needs an elevated administrator or membership of the `Event Log Readers` group. The background agent runs as `NT AUTHORITY\LOCAL SERVICE`, so it reports `denied` until you run `nodestats setup --audit-log-access`, which adds that account to `Event Log Readers` behind the administrator prompt (running it again reuses the existing pairing). When the switch added the membership it leaves an `audit-log-access` marker in the state directory, and `nodestats unregister-startup` takes the membership away again only when that marker exists, so a membership an administrator granted by hand is never revoked. If the agent cannot save its position in the state directory, the section reports `unknown` with `eventsReason: stateNotWritable`. On macOS run it as an administrator.
- `[[uptime.check]]` entries are probed by at most four worker threads. `interval_s` is clamped to 10 seconds to 24 hours, `timeout_s` to 1 to 30 seconds, `failure_threshold` (default 2) to 1 to 10, and at most 32 checks run. A check turns `down` only after the threshold, so one lost probe does not flap it. Redirects are limited to three, and a redirect never leads to a private, loopback or link-local network unless the check's own target is private and `allow_private = true`. HTTPS checks validate the certificate chain against the public web roots and report `notAfter` and the days remaining even when validation fails. Credentials in a target are refused, and the query string is never reported. A check that cannot run is listed under `rejected` with the reason.
- `inventory` is versioned (`inventoryVersion`), delivered at start and whenever it changes, and states `complete` and the list of `uncollected` fields. A partial inventory never means that something was removed. Disks are identified by a hash of the serial or WWN, never by a device node. Where the kernel gives no CPU brand string (ARM Linux, many virtual machines), the model comes from `lscpu`, then from the ARM core part numbers in `/proc/cpuinfo`, then from the firmware model and the device tree board name, and `cpu.model` is listed in `uncollected` only when all of them fail.

## Sensors

- **Native machines** report logical CPU utilization and available clock frequencies, RAM, swap, volume usage and throughput, network throughput, uptime, and accessible component temperatures.
- **macOS** reads available IOAccelerator device, renderer, and tiler counters, GPU memory, and available battery and system power telemetry. Interactive startup offers the OS permission prompt for CPU and GPU power estimates. Only Apple's fixed `/usr/bin/powermetrics` sampler runs through sudo. The network client runs as the current user. Background starts try already authorized access without prompting.
- **Linux** reads kernel hwmon power, energy and fans, battery telemetry, DRM GPU counters, and accessible powercap energy domains. Average domain watts are calculated from successive counter readings. In containers the client reads cgroup CPU utilization relative to the workload CPU capacity, memory and memory limit, and available I/O counters. Cgroup v2 has no per-core utilization breakdown for the workload.
- **Windows** queries driver-provided GPU engine utilization, ACPI thermal zones, battery discharge, and available power meters. NVIDIA boards on Windows or Linux can additionally report board watts, GPU utilization, VRAM and temperature through the installed `nvidia-smi` utility.
- **Network** reports total download and upload throughput across non-loopback interfaces alongside per-interface readings. Ping measures TCP connection latency to the paired NodeStats server. Net buffer shows memory allocated to TCP buffers on Linux and to network buffers on macOS.
- **Power and energy** are separate series. The client integrates each available watts reading into a session energy estimate in Wh. Energy resets when the client restarts and collection gaps longer than eight seconds are excluded. CPU, GPU, battery and whole-system sensors can overlap. Their values should not be added together.

The available counters depend on drivers, hardware, virtualization, permissions and OS version. Unknown metrics carry an availability reason. A numerical zero indicates a sampled value. The default telemetry consists of metric labels, machine identity, and numeric counters.

## Workloads under a host

The native host collector discovers Docker containers from a local Docker socket,
pods from the current single-node loopback Kubernetes context, and VMs exposed by
Multipass or local QEMU/libvirt. The collector uses the runtime access already
available to its OS user. Kubernetes usage readings require Metrics Server and
permission to read pod metrics. Multipass supplies memory usage and vCPU allocation.
Libvirt can also report CPU usage and guest memory usage when balloon statistics
are available.

Select a discovered workload under its host to chart CPU or memory as a percentage
of its reported allocation or the host's capacity. Undefined limits and missing
runtime counters show as unavailable. The host view discovers up to 40 containers,
40 pods, 20 Multipass VMs, and 20 VMs per local libvirt connection. A containerized
collector continues to report its own workload metrics.

### Remote workload controls

Run `nodestats run --allow-workload-management` on the paired host to enable
the workload actions. In the desktop app the same option is under
**Desktop Settings → This machine → Enable remote workload controls**.

- Docker containers, Compose projects, and Compose services support Start, Stop,
  Restart, and Get logs. Compose actions apply to existing containers in the
  selected project or service. Restart applies to running containers. Logs
  sample up to ten member containers.
- Kubernetes Deployments support Start, Stop, Restart, and Get logs. Stop scales
  the Deployment to zero and saves the previous replica count in an annotation.
  Start restores it, or starts one replica for a Deployment already at zero.
  Restart triggers a rolling rollout. Pods provide logs and resource charts.
  ReplicaSet, StatefulSet, and DaemonSet Pods also support Restart through the
  Kubernetes eviction API. Their controller replaces the Pod when eviction is
  allowed. The collector needs permission to create `pods/eviction`.
- Get logs returns at most 100 recent lines, capped to 6 KB. Log excerpts stay
  available for up to one minute and are encrypted in the server cache.
  Workload output can contain sensitive information.

Docker Desktop engine controls are available on macOS or Windows when the
collector uses the local Docker Desktop context. To select a runtime explicitly,
set these variables in the paired collector's environment and restart it.

- Set `NODESTATS_DOCKER_ENGINE=desktop` for Docker Desktop, or
  `NODESTATS_DOCKER_ENGINE=systemd` for the system `docker.service` on Linux.
- Set `NODESTATS_KUBERNETES_ENGINE=k3s` for the local `k3s.service` on Linux.
  Point the collector's kubeconfig at that local cluster for Pod and Deployment
  controls.

Engine actions use the collector account's existing permissions to control
the selected service. The collector must run independently of that service so
it can receive Start after a Stop.

The operations use the host collector's existing runtime permissions. Lifecycle
changes require confirmation in the workspace.

## Deep workload sections and benchmark

Besides the metrics, the agent sends five read-only workload sections on the medium and slow tiers: `workloadDeep` (container exits, waiting reasons, claim usage), `serviceMap` (configured Docker network and Kubernetes Service topology), `cleanupInventory` (what could be removed and how much it frees), `workloadInventory` (which image every workload runs) and `imageFreshness`. They read Docker and Kubernetes through the `docker` and `kubectl` tools with a timeout and an output cap, and a source the agent may not read is reported as `denied` instead of an empty list. The field reference is `docs/spec/sections/workloads.md`.

`serviceMap` also draws `observed` edges when the read capability `trafficSummary` is granted (`allow_traffic_summary = true` or `NODESTATS_ALLOW_TRAFFIC_SUMMARY=true`). It is off by default and nothing is read while it is off. On Linux the agent reads the established TCP connections in the network namespace of every running workload through `/proc/<pid>/net/tcp`, without extra privileges, and maps the addresses to the workloads of the same snapshot per network. An edge counts connections (never requests or bytes, because no attributable per-connection counter exists), the sample is a point in time, and what cannot be attributed is counted in `traffic` instead of being guessed. On macOS (`netstat`, or `lsof` when the system shows `netstat` an empty table) and Windows (the native TCP table) the containers live in a virtual machine, so attribution is `unsupported` and only the connections of the machine are counted. The details are in `docs/spec/sections/workloads.md`.

```toml
allow_traffic_summary = true
```

`imageFreshness` is off by default because it asks image registries whether the tag of a running image moved. Turn it on in `config.toml`:

```toml
[registry_check]
enabled = true
interval_secs = 21600
```

The check is anonymous, HTTPS only, cached and limited to a few lookups per collection. A registry that asks for credentials leaves the image `unknown`.

`nodestats benchmark run --json` runs a fixed processor, memory and disk benchmark once and prints the result. It is bounded in time, threads, memory and disk space, removes its scratch directory under `<state dir>/benchmark/` when it ends (a killed run is cleaned by the next one), and a repeated `--run-id` returns the stored result without measuring again. `nodestats benchmark compare BASE CANDIDATE` compares two stored results of the same test version. `nodestats benchmark run --mode stress --duration 30 --json` holds a sustained load and reports burst and sustained figures, the temperature, the thermal state and a per-second series; `--mode stability` verifies the processor, the memory and the disk and reports pass or fail with the mismatches (`--workloads`, `--verify`, `--allow-on-battery`, `--min-rest-seconds`). Both need `allow_stress`, refuse to start on battery power or within 10 minutes of the previous load run, and stop themselves when the machine gets too hot, switches to battery power or runs short of memory or disk space. The `benchmark` section delivers the last result. Running a benchmark over the control channel (`runBenchmark`) needs the `benchmark` capability, and removing objects through the cleanup engine (`cleanup`) needs `cleanup` and `dockerControl`, which in turn needs `workloadManagement`. Both are described in the control channel section.

## Task Manager

Task Manager requires the NodeStats desktop app on the target node. To share
processes with your paired account, enable **Remote Task Manager** in the app’s
Settings. Then select the node in the workspace and open **Task Manager**.

The desktop collector shares the names, PIDs, CPU usage, and memory usage of up
to 200 processes. The node owner can request a confirmed force quit for one
eligible process.

## Status for status bars

`nodestats status --json` prints the latest readings of the running agent as one line of JSON. It only reads a small file, `status.json` (at most 8 KiB, atomic replace), that the agent rewrites on every fast tick. It never starts a collector, so polling it is cheap. Without `--json`, `nodestats status` still shows the background service.

The agent publishes the file in two places:

| Place                                                                                                                                                       | Who writes it                                                         | Who can read it                           |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- | ----------------------------------------- |
| The state directory (`--state-dir` or `NODESTATS_STATE_DIR`, the same directory as `identity.json`)                                                         | Every agent that reports, including `nodestats run` in the foreground | The owner only (`0600`)                   |
| The system location: `/run/nodestats/status.json` (Linux), `/var/run/nodestats/status.json` (macOS), `%ProgramData%\NodeStats\status\status.json` (Windows) | The background service, installed by `nodestats setup`                | Every user (`0644` in a `0755` directory) |

`status --json` checks the state directory first and then the system location, so a user can read the status of the system service without access to its private state. A fresh cache wins over a stale one, a stale cache over an unusable one, and the state directory wins a tie. The output names the place it used in `location` (`state` or `system`), and a missing cache lists both directories in its tooltip. The file never holds a secret, and the system copy is replaced atomically like the private one.

`nodestats setup` provisions the system directory: the systemd unit declares `RuntimeDirectory=nodestats` with mode `0755`, the OpenRC script runs `checkpath` before every start, a one-shot LaunchDaemon (`com.nodestats.agent.prepare`) recreates `/var/run/nodestats` for the agent's user at every boot because the agent itself does not run as root, and the Windows setup creates the directory owned by the Administrators group with read access for every local account and modify access for Local Service only, and keeps ordinary accounts from adding anything next to it. systemd removes the directory when the service stops, so a stopped service reports `missing` there. Elsewhere a cache left by a stopped service turns `stale`.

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

`text`, `tooltip` and `class` are the fields of a Waybar module. The rest is the machine part. `cpu`, `ram` and `gpu` are percentages, `net` is bytes per second, `power.watts` is the largest single power reading (power domains overlap, so they are never added up), and `temperature` is the hottest sensor in °C. A reading the machine does not have is left out. It is never reported as zero. `location` is `state` or `system` and is left out when nothing was found.

| `class`                     | `state`   | Meaning                                                                                                                                                       | Exit code |
| --------------------------- | --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------- |
| `ok`, `warning`, `critical` | `fresh`   | Updated within three reporting intervals, at least 10 seconds. `warning` starts at CPU 75%, RAM 85% or 80 °C. `critical` starts at CPU 90%, RAM 95% or 90 °C. | 0         |
| `stale`                     | `stale`   | The cache is older than that. The last values are still printed and `text` ends with `(stale)`.                                                               | 3         |
| `offline`                   | `missing` | The agent never published a cache in the state directory or the system location.                                                                              | 4         |
| `offline`                   | `corrupt` | The file is unreadable, larger than the bound, malformed, from an unknown version or has out-of-range values. The tooltip says why.                           | 5         |

Some status bars hide a custom module whose command exits with a non-zero code. Add `--exit-zero` to always exit with 0, so the module stays visible and shows the `stale` and `offline` classes. A usage error exits with 2 and any other failure with 1. The JSON is always one line and the tooltip lines are separated by `\n`. Characters that are special in Pango markup are escaped.

Waybar module (`~/.config/waybar/config.jsonc`):

```jsonc
"custom/nodestats": {
    "exec": "nodestats status --json --exit-zero",
    "return-type": "json",
    "interval": 2,
    "format": "{}",
    "tooltip": true
}
```

```css
#custom-nodestats.warning {
    color: #f5a97f;
}
#custom-nodestats.critical {
    color: #ed8796;
}
#custom-nodestats.stale,
#custom-nodestats.offline {
    color: #6e738d;
}
```

Polybar module with field selection through `jq`:

```ini
[module/nodestats]
type = custom/script
exec = nodestats status --json --exit-zero | jq -r '"CPU \(.cpu // 0 | round)%  RAM \(.ram // 0 | round)%" + (if .stale or .state != "fresh" then " (" + .state + ")" else "" end)'
interval = 2
label = %output%
```

Select any other field the same way, for example `nodestats status --json | jq -r '.net.down'`.

Refresh interval advice: the cache changes about once per reporting interval, so polling faster than that only repeats a value. Poll every 2 seconds, or at the refresh interval you configured, and not below 1 second. A bar that polls much slower than the agent reports shows the same data for longer but is never wrong about staleness, because `updatedAt` is part of the output.

## Docker Desktop

```sh
docker build -t nodestats-client:local client
docker run -d --restart unless-stopped --name nodestats-agent \
  --mount source=nodestats-identity,target=/state \
  -e NODESTATS_SERVER=http://host.docker.internal:8081 \
  -e NODESTATS_WORKLOAD=development/telemetry \
  nodestats-client:local
```

The container runs as an unprivileged user and needs no Docker socket or host mounts. Pair using the code printed in its logs. Preserve the identity volume when replacing a container. Supply the owning Compose project and service through `NODESTATS_WORKLOAD` or `COMPOSE_PROJECT_NAME` and `COMPOSE_SERVICE_NAME`. The collected CPU and memory represent the client's cgroup. A sidecar has its own container cgroup. Host-visible hardware and backing filesystems have separate scope labels.

## Kubernetes

The example in `kubernetes.yaml` runs one local monitoring workload, using the local image above. Make that image available to your development cluster and adjust the local server URL to suit your runtime. This example assumes a Docker Desktop cluster with `host.docker.internal` routing to the Mac.

```sh
kubectl apply -f client/kubernetes.yaml
kubectl logs deployment/nodestats-client
```

Use the displayed code to pair. The deployment name label and namespace identify the owning workload. The pod does not require Kubernetes API access. Its persistent volume preserves the node identity across restarts. Independent installations need separate identity volumes.

## Credentials

One credential belongs to one installation and one server origin. The client stores it in the OS user's application data directory. Set `NODESTATS_STATE_DIR` to select an alternative private directory. The foreground process locks the identity directory while reporting. Plain HTTP is accepted only for loopback and Docker Desktop's host gateway. Use HTTPS for a remote server.

## Cloudflare Access

For a server behind Cloudflare Access, place a private `cloudflare-access.json` file in the client state
directory. Use the same directory as `identity.json` or the directory selected by `--state-dir`.

```json
{
    "server": "https://nodestats.example.com",
    "clientId": "ACCESS_SERVICE_CLIENT_ID",
    "clientSecret": "ACCESS_SERVICE_CLIENT_SECRET"
}
```

Use credentials from a Cloudflare Access Service Auth policy for that app and restrict the file to your
user. The client sends these headers only to the configured HTTPS origin. Pair the node in the browser
using the printed code as usual.
