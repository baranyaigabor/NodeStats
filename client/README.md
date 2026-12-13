# NodeStats client

Install the current stable Rust toolchain, then run these commands from the NodeStats repository root. Use the local URL printed by the web stack.

```sh
cargo install --locked --path client
nodestats run --server http://localhost:8081 --name "Studio Mac"
```

Sign in to the dashboard, choose **Connect node**, and enter the one-time code printed by the client. The node name defaults to the hostname. Future runs reuse the account pairing. Run `nodestats snapshot` to inspect one sample locally or `nodestats run --help` for all options. The running process sends an immediate snapshot after its two-second warmup, then reports every two seconds until stopped. After an interruption the next successful sample resumes live reporting.

Samples keep their JSON fields and reporting cadence. For larger uploads the agent uses gzip when it saves bytes. If a server rejects gzip with HTTP 415, the agent retries the same sample as plain JSON and keeps using plain JSON until restarted.

## Start the collector in the background

Install the NodeStats collector for your platform, then run `nodestats setup --server https://nodestats.hu`. On Linux, extract the archive and run `./nodestats setup`. Run setup from your regular account. Approve the printed code in the workspace, then grant the operating system's permission to register startup. An existing pairing is reused.

- **macOS:** launchd starts NodeStats at machine startup. The service runs as your user and never prompts for the optional chip power sampler.
- **Windows:** Task Scheduler starts the collector at boot as Local Service. Setup copies the pairing and optional Cloudflare Access file into private service storage. Run setup again after changing either credential.
- **Linux:** systemd or OpenRC starts the collector at boot under your account. Setup uses sudo to register the service and installs the extracted executable in `/usr/local/bin`. On a system with a different init, run `nodestats run` under its supervisor.
- **Docker and Kubernetes:** keep the collector in the foreground inside the container. Docker's `unless-stopped` restart policy or the Kubernetes Deployment starts and supervises it and the mounted state preserves pairing.

After setup you can close the terminal. Use `nodestats status`, `nodestats stop`, and `nodestats start` to manage the background service. Stopping the service pauses it until you start it again or reboot. Stop the running service before rerunning setup. Use `nodestats run` for foreground diagnostics.

The packaged desktop application opens in the tray at user sign-in after its first launch and keeps running when its window closes. It uses the operating system's login items or the Linux desktop's autostart directory. Approve the login item in system settings if macOS requests it.

A managed agent built with the release public key checks for a signed update before starting. If the update host is unavailable, the agent continues with a verified cached release or the installed binary. Use a new container image to update Docker and Kubernetes deployments.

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

## Task Manager

On a Linux, macOS, or Windows host, enable Task Manager for this installation
when starting the collector as the ordinary user whose processes you want to manage.

```sh
nodestats run --allow-task-management
```

In the paired account, select the node and open **Task Manager**. The collector
shares the names, PIDs, CPU usage, and memory usage of up to 200 processes. The
node owner can request a confirmed force quit for one eligible process. Run the
collector without the flag to disable process sharing and control. Docker and
Kubernetes collectors do not offer Task Manager.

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
