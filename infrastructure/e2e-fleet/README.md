# E2E fleet test bed

A real end to end bed: one integration backend, a production build of the frontend and a fleet of real agents on four
platforms, driven through the web UI in Chromium and WebKit. It exists to find integration bugs between the packages,
so nothing in it is mocked. Everything it creates lives in one state directory and one port range and is removed again
by `down --purge`.

## What runs where

| Part                       | Where                                                                      | Port / location                             |
| -------------------------- | -------------------------------------------------------------------------- | ------------------------------------------- |
| Single origin proxy        | this Mac (`/api` and the sockets to the backend, the rest to the frontend) | `0.0.0.0:41800`                             |
| Backend (`pnpm build`)     | this Mac                                                                   | `41801`                                     |
| Frontend (production)      | this Mac, standalone `node server.js`                                      | `41802`                                     |
| Postgres 16                | this Mac, own data directory                                               | `41803`, user `starter`, db `nodestats_e2e` |
| Redis, Mailpit             | Docker containers on this Mac                                              | `41804`, HTTP `41809`, SMTP `41810`         |
| Signed update feed         | this Mac                                                                   | `41805`                                     |
| Webhook sink, TLS probe    | this Mac                                                                   | `41806`, `41807` (self signed, 1 day)       |
| Agent, host mode           | this Mac, user level, own state directory                                  | `<state>/agents/mac`                        |
| Agent, Debian 13 aarch64   | `root@192.168.68.251`                                                      | `/tmp/enroll-update/`                       |
| Agent, Ubuntu 22.04 x86_64 | `boss@10.1.3.23`, ad hoc process, never the installed service              | `/tmp/enroll-update/`                       |
| Agent, Windows 11 ARM64    | `baran@192.168.68.250`, x64 console process                                | `C:\Users\baran\np\enroll-update`           |
| Docker workload set        | Docker Desktop on this Mac, label `e2e-fleet=workload`                     | network `e2e-fleet-net` (`10.247.41.0/28`)  |

Only ports `41800` to `41899` are used. The remote agents reach the bed through ssh reverse tunnels for `41800` and
`41805`, so the install command of the dashboard works unchanged on every host (the agent only accepts plain HTTP on
loopback). The state directory is `~/.cache/nodestats-e2e-fleet` (override with `E2E_FLEET_HOME`) and holds the logs,
the pid files, the throw-away account, the agent builds, the signing keys and the evidence.

## Prerequisites

- Node and pnpm with the workspace installed, Playwright browsers (the bed also finds a Chromium build in
  `~/Library/Caches/ms-playwright`; set `E2E_FLEET_CHROMIUM` to use another one).
- Native Postgres 16 (`PG_BIN`, default `/opt/homebrew/opt/postgresql@16/bin`), Docker Desktop.
- Rust with `cargo-zigbuild` and the `x86_64-pc-windows-gnu` target. The build uses its own target directory
  (`CARGO_TARGET_DIR`, default `~/.cache/nodestats-targets/enroll-update`).
- Key based ssh access (`BatchMode`) to the three remote hosts in `config.mjs`.

## Bring the bed up

```sh
node infrastructure/e2e-fleet/fleet.mjs build        # agent builds for all four platforms
node infrastructure/e2e-fleet/fleet.mjs up           # Postgres, Redis, Mailpit, backend, frontend, proxy, helpers
node infrastructure/e2e-fleet/fleet.mjs account      # throw-away account, credentials in the state directory
node_modules/.bin/playwright test -c tests/e2e/fleet/playwright.fleet.config.mjs provision --project=chromium
node infrastructure/e2e-fleet/fleet.mjs agents start # deploy, enroll with the dashboard command, start
node infrastructure/e2e-fleet/fleet.mjs workloads up # labeled Docker test containers
```

The `provision` spec signs in through the browser and uses `Generate install command` of the dashboard for each fleet
member, so every agent is enrolled exactly the way a user would. `agents start` runs the stored command and starts the
agent as a plain background process; an agent that already runs is left alone (its tunnel is reopened when it is gone),
so run `agents stop` first to deploy a new binary. Rebuilds of the backend and the frontend take about 20 seconds
(`fleet.mjs restart`); the agents, the workloads and the data stay.

## Run the flows

```sh
E2E_FLEET_RESULTS=results-chromium.json node_modules/.bin/playwright test \
  -c tests/e2e/fleet/playwright.fleet.config.mjs --project=chromium
E2E_FLEET_RESULTS=results-webkit.json node_modules/.bin/playwright test \
  -c tests/e2e/fleet/playwright.fleet.config.mjs --project=webkit
node infrastructure/e2e-fleet/results-table.mjs chromium=<evidence>/results-chromium.json webkit=<evidence>/results-webkit.json
```

The specs run one after another (`workers: 1`) because they share one account and one fleet. Pass a spec name to run
only that flow, for example `... network --project=webkit`. The global setup brings back any service or agent that
was stopped from outside. Screenshots go to `<state>/evidence/screenshots/<browser>/`. A test that documents a known
defect is marked `test.fail` with the reason, so it turns red as soon as the defect is fixed.

| Spec             | Flow                                                                                              |
| ---------------- | ------------------------------------------------------------------------------------------------- |
| `provision`      | install command per platform from the dashboard                                                   |
| `enrollment`     | snippet per platform, second run keeps the identity, expired and revoked token                    |
| `palette`        | command palette actions and their disabled states                                                 |
| `compare`        | node comparison and the snapshot export                                                           |
| `heatmap`        | per core heatmap                                                                                  |
| `energy`         | energy and cost card, tariff                                                                      |
| `alert-settings` | a fresh browser keeps the account alert preferences, two quick switches are both saved            |
| `alerts`         | rule, firing and resolution under real CPU load, snooze, noData selector, channel tests           |
| `memory`         | memory growth detection with a leaking container (waits up to 45 minutes for the history)         |
| `control`        | process force quit, workload restart, refusal by agent policy                                     |
| `update`         | opt-in remote update from a signed local feed (builds the `0.3.1` release on first use), rollback |
| `summary-feed`   | summary feed snapshot, sequence numbers, live and offline frames, session and stream limit        |
| `panels`         | host and hardware panels per platform                                                             |
| `network`        | listening ports, audit events (failed ssh login on Debian), uptime with a short lived certificate |
| `topology`       | Docker service map and the drift log of a changed image tag                                       |
| `operations`     | benchmark with its numbers, benchmark cancel, benchmark comparison, cleanup of an unused image    |

The `fleet.mjs` helpers (`agents stop|status|remove`, `workloads up|down`) and the modules next to it are used by the
specs to change the agent policy (`config.toml`), start load generators and publish signed releases.

## Take it down

```sh
node infrastructure/e2e-fleet/fleet.mjs agents remove   # stops the agents and deletes what the bed put on the hosts
node infrastructure/e2e-fleet/fleet.mjs workloads down  # containers, network and the cleanup test image
node infrastructure/e2e-fleet/fleet.mjs down --purge    # services, Postgres, the account and the state directory
```

Afterwards no process listens on `41800` to `41899`, no `e2e-fleet-*` container, network or image exists, and the
state directory and the directories on the hosts are gone. The cargo target directory of the bed is kept so that the
next build is fast; delete `~/.cache/nodestats-targets/enroll-update` to get the disk space back.

Two things the teardown does not do for you. `down --purge` deletes the evidence of the run (`evidence/` in the state
directory) together with the state, so copy it first. The `topology` spec pulls `nginx:1.29-alpine` to change the image
tag of the `web` container; remove it with `docker rmi nginx:1.29-alpine` when no other project on the machine uses it.
