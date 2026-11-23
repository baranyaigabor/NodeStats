# NodeStats client

Install the current stable Rust toolchain, then run these commands from the NodeStats repository root. Use the local URL printed by the web stack.

```sh
cargo install --locked --path client
nodestats run --server http://localhost:8081 --name "Studio Mac"
```

Sign in to the dashboard, choose **Connect node**, and enter the one-time code printed by the client. The node name defaults to the hostname. Future runs reuse the account pairing. Run `nodestats snapshot` to inspect one sample locally or `nodestats run --help` for all options. The running process sends an immediate snapshot after its two-second warmup, then reports every two seconds until stopped. After an interruption the next successful sample resumes live reporting.

## Sensors

- **Native machines** report logical CPU utilization and available clock frequencies, RAM, swap, volume usage and throughput, network throughput, uptime, and accessible component temperatures.
- **macOS** reads available IOAccelerator device, renderer, and tiler counters, GPU memory, and available battery and system power telemetry. Interactive startup offers the OS permission prompt for CPU and GPU power estimates. Only Apple's fixed `/usr/bin/powermetrics` sampler runs through sudo. The network client runs as the current user. Background starts try already authorized access without prompting.
- **Linux** reads kernel hwmon power, energy and fans, battery telemetry, DRM GPU counters, and accessible powercap energy domains. Average domain watts are calculated from successive counter readings. In containers the client reads cgroup CPU utilization relative to the workload CPU capacity, memory and memory limit, and available I/O counters. Cgroup v2 has no per-core utilization breakdown for the workload.
- **Windows** queries driver-provided GPU engine utilization, ACPI thermal zones, battery discharge, and available power meters. NVIDIA boards on Windows or Linux can additionally report board watts, GPU utilization, VRAM and temperature through the installed `nvidia-smi` utility.
- **Power and energy** are separate series. The client integrates each available watts reading into a session energy estimate in Wh. Energy resets when the client restarts and collection gaps longer than eight seconds are excluded. CPU, GPU, battery and whole-system sensors can overlap. Their values should not be added together.

The available counters depend on drivers, hardware, virtualization, permissions and OS version. Unknown metrics carry an availability reason. A numerical zero indicates a sampled value. The client collects metric labels, machine identity, and numeric counters. It does not read file contents on monitored volumes or send processes, commands or logs.

## Docker Desktop

```sh
docker build -t nodestats-client:local client
docker run --name nodestats-agent \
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
