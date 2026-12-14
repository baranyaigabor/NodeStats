# NodeStats

NodeStats shows live hardware readings from machines and containerized workloads in a private web dashboard. Each account pairs its own Rust clients. Sensor availability depends on the operating system, hardware, drivers, and permissions.

## Start the local web app

Install Docker with Compose and Node.js 22 LTS or 24. From this checkout run:

```sh
./start.sh
```

Open the localhost address printed by setup and create an account. Setup chooses free ports, binds services to loopback, and keeps credentials in a private, ignored `.env`. PostgreSQL and Redis use project-specific Docker volumes. To stop the web stack and keep its data, run `node infrastructure/compose.mjs development down`. Rerun `./start.sh` after changing dependencies or migrations.

## Connect this Mac

Install a stable Rust toolchain. From this checkout run:

```sh
./connect.sh --name "My Mac"
```

Approve the displayed pairing code while signed in. Leave the client running to collect readings. Subsequent runs reuse the node credential. The launcher uses this checkout's actual local server port. For Windows, Linux, container deployment, and hardware access, see the [client guide](client/README.md).

## Explore readings

Select a node in the sidebar, then a metric and time range. The client samples every two seconds. The server keeps raw samples for 60 minutes, minute summaries for 7 days and hourly summaries, including peaks and the 95th percentile, for 90 days. Move and rename nodes in the sidebar. Use Profile to edit your name or change your password.

Open **Fleet** to search hosts or workloads, check the last sample, and filter for offline hosts or high CPU. In a host, **Events** shows observed changes and links to the affected workload. **Investigate** compares sensors, hosts, workloads, and time windows. Drag across a chart to zoom the comparison. Gaps indicate missing observations. Sensor families appear according to what each collector reports.

| Reading                    | Linux                                       | macOS                                                | Windows                                   |
| -------------------------- | ------------------------------------------- | ---------------------------------------------------- | ----------------------------------------- |
| Memory pressure            | PSI memory stall percentage over 10 seconds | Kernel pressure level (normal, warning, critical)    | Unreported                                |
| Swap activity              | Bytes swapped in and out per second         | Bytes swapped in and out per second                  | Unreported                                |
| Disk latency               | Mean read/write latency per block device    | Mean read/write latency per supported storage device | Mean read/write latency per physical disk |
| Interface errors and drops | Per-interface rates                         | Per-interface rates                                  | Per-interface rates                       |

Rates require two compatible counter samples. Disk latency needs at least one completed operation in the interval. An interface fault channel begins reporting after the OS records a fault for that channel. It can then report a measured zero during a quiet interval.

## Use NodeStats with Grafana

A Prometheus server can scrape a paired host through the NodeStats API. Issue a read-only token for that host in the workspace and store it in a file readable by Prometheus. Configure a separate scrape job for each host and give it a recognizable job name.

```yaml
scrape_configs:
    - job_name: nodestats-cedar
      scheme: https
      metrics_path: /api/monitor/metrics
      authorization:
          type: Bearer
          credentials_file: /etc/prometheus/secrets/nodestats-cedar
      static_configs:
          - targets: ['nodestats.example.org']
```

Replace the example domain with your NodeStats server. In Grafana, select your Prometheus data source and query `nodestats_cpu_utilization_percent{job="nodestats-cedar"}`. The token grants access to the selected host's exported metrics. Rotating or revoking it invalidates the previous credential.

The NextStack foundation lives in `frontend/` (Next.js), `backend/` (NestJS and PostgreSQL), and `shared/` (validated TypeScript contracts). The Rust agent lives in `client/`.
