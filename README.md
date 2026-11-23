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

Select a node in the sidebar, then a metric and time range. The client samples every two seconds. The server retains detailed samples for 24 hours and minute summaries, including peaks, for 30 days. Move and rename nodes in the sidebar. Use Profile to edit your name or change your password.

The NextStack foundation lives in `frontend/` (Next.js), `backend/` (NestJS and PostgreSQL), and `shared/` (validated TypeScript contracts). The Rust agent lives in `client/`.
