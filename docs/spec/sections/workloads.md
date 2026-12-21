# Workload sections

This document specifies the agent side of the Docker and Kubernetes package: deep workload metrics (section 3.7), the
service map (2.5), the cleanup inventory and engine (4.4), the benchmark (4.1) and the workload inventory (4.6). The wire
contract is `shared/src/sections/workloads.ts` (`WORKLOAD_SECTION_SCHEMAS`). The `serviceMap` and `workloadInventory`
payloads follow the schemas the server reads them with, `shared/src/monitor-service-map.ts` and
`shared/src/monitor-drift.ts`; the fields the server does not read are extra context. The agent code is in `client/src/`
(`workload_deep`, `image_freshness`, `service_map`, `cleanup`, `workload_inventory`, `benchmark`, `engine_access`) and
`client/src/workload_sections.rs` registers every provider in `sections::standard`.

Every section follows the rules of "Adding a sample section" in `docs/spec/contracts.md`: a flat JSON object of at most
262 144 bytes, the registry metadata (`tier`, `status`, `collectedAt`, `partial`, `intervalMs`, the cadence at which the section reaches the server) next to the payload,
**absent means no change** and a section is never read as a deletion.

## Shared conventions

### Statuses

`status` is written by the registry. These sections add what their sources can tell:

| Status        | Meaning for these sections                                                                                   |
| ------------- | ------------------------------------------------------------------------------------------------------------ |
| `ok`          | At least one engine was read. The payload says which (`engines`) and whether it is `complete`.               |
| `stale`       | The last value is older than its window. The original `collectedAt` stays.                                   |
| `unknown`     | Nothing was collected yet.                                                                                   |
| `denied`      | Every readable source failed with a permission error. Only the metadata goes out, all payload fields absent. |
| `unsupported` | Every engine is `unsupported`. Only the metadata goes out.                                                   |

An engine that is absent or stopped (`unavailable`) or not probed yet (`unknown`) keeps the section `ok`, because the
payload names the state of each engine. Treat `denied`, `unknown` and `unavailable` as "nothing is proved". Only
`available` and `unsupported` are final answers.

### Access vocabulary

`engines.docker`, `engines.kubernetes`, `trafficAccess` and `systemLog` use one vocabulary: `available`, `unavailable`,
`denied`, `unsupported`, `unknown`. An unknown value reads as `unknown`. The `serviceMap` section lists its engines in the
vocabulary of the section statuses instead (see below).

### `complete`

`complete` is `true` only when every engine was read or is absent and nothing was cut by a limit. A consumer must not infer
that an object is gone from a report that is not complete. A list that hits its limit is cut on a stable order, and the
totals that matter (the cleanup `summary`) are counted before the cut.

### Stable identifiers

Every record has an `id` that outlives the runtime object: `engine/cluster/namespace/kind/name`. The local Docker daemon
uses the cluster `local` and the namespace `_`. Segments never contain `/`. A runtime object has an `instance` (Docker
container or image id, Kubernetes pod uid; a service map node lists its current `instances`). A new `instance` under the same `id` is a new generation: a restarted pod or a
recreated container is the same node with a new instance, and its counters and exit belong to it alone. An address (IP) is a
property and never an identity, so a reused address never merges two nodes.

### Compatibility

Every field except the `id` of a record is optional, unknown fields are ignored and `version` (currently `1`) is raised when
a vocabulary changes. Numbers are bytes, milliseconds or plain counts unless a unit is named.

## Docker network rates

Every running Docker container reports two gauge metrics next to its disk throughput, and so do the Compose project, the Compose
service and the Docker runtime rollups (`shared/src/monitor-workload-metrics.ts`):

| Key                                                 | Unit | Meaning                                                                 |
| --------------------------------------------------- | ---- | ----------------------------------------------------------------------- |
| `workload.docker.<id>.network.rx` / `.tx`           | B/s  | Bytes received and sent over every interface of the workload.           |
| `workload.docker.<id>.network.coverage.represented` | n    | Rollups only: running containers with a rate in this window.            |
| `workload.docker.<id>.network.coverage.expected`    | n    | Rollups only: running containers the rollup expects (omitted ones too). |

- The counters come from the `networks` object of the Docker stats API (`rx_bytes`, `tx_bytes` per interface), read once per
  container through the engine socket, together with the block I/O counters. Windows named pipe engines expose none.
- A rate is the difference of two consecutive samples of the same container generation divided by the real time between them.
  The baseline is kept per interface: a counter that went down (container restart, interface recreated), an interface that appeared or
  vanished and a gap longer than three intervals give no rate for that window and start a new baseline.
- A container in host or none network mode, a stopped container and a window without a baseline have no value and a reason
  (`Network counters are unavailable from this runtime.`, `Workload is stopped.`, `Waiting for consecutive network samples.`).
  A missing rate is never zero. Rollups sum the rates of their running members; members without a rate lower `represented`.

## `workloadDeep` (medium tier, 3.7)

Delivered on change, at the latest every 5 minutes.

| Field        | Description                                                                                                |
| ------------ | ---------------------------------------------------------------------------------------------------------- |
| `engines`    | Access state per engine.                                                                                   |
| `complete`   | See above.                                                                                                 |
| `containers` | At most 200 records. Containers that need attention (waiting, restarted, failed or OOM killed) come first. |
| `claims`     | At most 60 persistent volume claims.                                                                       |

Container record: `id`, `engine`, `namespace`, `name`, `instance`, `state` (`created`, `running`, `paused`, `restarting`,
`waiting`, `terminated`, `exited`, `dead`, `removing`, `unknown`), `restartCount`, `startedAt`, `waiting` (`reason`,
`message`: the **current** Kubernetes condition such as `CrashLoopBackOff` or `ImagePullBackOff`) and `lastExit` (`code`,
`reason`, `oomKilled`, `signal`, `message`, `finishedAt`: how the **last finished run** ended). The two are kept apart: a
waiting container has both a current reason and the exit that preceded it.

Claim record: `id`, `namespace`, `name`, `phase`, `mounted`, `storageClass`, `requestedBytes`, `provisionedBytes` and `usage`.
The request and the provisioned size describe the claim and never produce a percentage. `usage.state` is `measured` (kubelet
volume statistics were matched, only then `usedBytes`, `capacityBytes`, `availableBytes` and `percent` exist), `notMounted`,
`unavailable` or `unknown`.

Sources: `docker inspect` of the listed containers and `kubectl get pods,persistentvolumeclaims` plus the kubelet stats
summary of the local node. Reads are bounded by a timeout and an output cap and never use a shell.

## `imageFreshness` (slow tier, 3.7)

Opt-in. The agent never asks a registry unless `config.toml` contains

```toml
[registry_check]
enabled = true
interval_secs = 21600
```

`interval_secs` is clamped to one hour up to seven days. While disabled the payload is `{ version, enabled: false,
complete: true, images: [] }`.

Per running image reference: `reference` (canonical), `state` (`current`, `outdated`, `unknown`), `reason` (only for
`unknown`: `registryUnreachable`, `authRequired`, `notFound`, `rateLimited`, `unsupportedRegistry`, `unexpectedResponse`,
`noRunningDigest`, `notChecked`), `runningDigests`, `registryDigest`, `checkedAt` and `workloads` (how many workloads run it).
At most 100 images.

The check is anonymous: it reads `Docker-Content-Digest` of `HEAD /v2/<repository>/manifests/<tag>` after the bearer token
flow of the `WWW-Authenticate` challenge. It uses HTTPS only, follows no redirects, refuses IP literals and local host names
and never sends credentials. A registry that asks for credentials, does not know the tag, limits the rate or cannot be
reached leaves the image `unknown`, never `current`. Answers are cached for the interval, failures are retried after 30
minutes, and one collection does at most 12 lookups.

## `serviceMap` (slow tier, 2.5)

Delivered on change, at the latest every 15 minutes. The graph is **configured topology**, read from what the engines
declare, and, only when the `trafficSummary` capability is granted, **observed edges** drawn from established TCP
connections (see below):

- Docker: a `network` node per network that has members, a `container` node per container and a `member` edge from the
  network to every container attached to it.
- Kubernetes: a `service` node per Service, a `pod` node per Pod it serves and a `serves` edge from the Service to the Pod
  through the EndpointSlice `targetRef`, one edge per port. Endpoints without a resolvable pod are counted in the
  Service's `unresolvedEndpoints`. A host network Pod keeps no address, because it shares the address of its node.

Payload: `engines`, `nodes`, `edges`, `complete`, `trafficAccess`, `version` and, with the capability, `trafficWindow` and
`traffic`.

- `engines` is a list of `{ engine, cluster?, status }` with `status` `ok`, `denied`, `unsupported` or `unknown`. An engine
  that is absent or stopped has no entry, because the empty list of its nodes is the whole truth. An engine that is not
  `ok` contributes no nodes, and the server keeps what it knew of it instead of reading the gap as an empty map.
- Node: `id`, `kind` (`network`, `container`, `service`, `pod`, `external`), `engine`, `cluster`, `namespace`, `name`,
  `instances` (the current runtime ids), `addresses` (`{ network, address }`; the same address in two networks is two
  entries, a Pod's network is its cluster) and the extras `state`, `driver`, `subnets`, `serviceType`,
  `unresolvedEndpoints`.
- Edge: `from`, `to` (node ids), `type` (`configured` or `observed`), `protocol` (lower case), `port` and the extras `id`,
  `relation` (`member`, `serves`; configured edges only), `ready` (configured `serves` edges only) and `connections`
  (observed edges only). The identity of an edge is `from`, `to`, `type`, `protocol` and `port`. An address is a property
  of a node, so two nodes with the same address are never linked.

At most 400 nodes and 1000 configured edges, plus at most 300 observed edges. `complete` is `false` when an engine could not
be read or a list was cut. When the whole value would exceed the section budget of 200 KiB, edges are cut from the end of
the list, observed edges first, and `complete` is `false`. The server reads `complete: false` as a partial graph, besides the
engine statuses, and keeps observed edges in the latest map only (`docs/spec/service-map.md`).

### Observed edges (opt-in)

Switch: capability `trafficSummary`, `allow_traffic_summary = true` in `config.toml` or
`NODESTATS_ALLOW_TRAFFIC_SUMMARY=true`. It is **off by default** for the host agent and the desktop app, it is a read
capability that read-only mode does not revoke, and while it is off the agent reads no connection at all. The live grant is
checked at every collection.

The summary is a **sample, not a recording**: it reads the TCP connections that are established at the moment of the read.
A connection that opens and closes between two collections is not in it, and an edge only says that at least one
connection was there. Counts are connections, never requests or errors, and **no byte count is reported**: no source has a
counter that belongs to one connection and can be attributed to a workload without privileges (`/proc/net/tcp` has none,
conntrack accounting is off by default and `/proc/net/nf_conntrack` needs root). A future privileged source may add `bytes`.

Platform support:

| Platform | `method`           | `attribution` | What it gives                                                                       |
| -------- | ------------------ | ------------- | ----------------------------------------------------------------------------------- |
| Linux    | `procNetTcp`       | `supported`   | Observed edges between Docker containers, Pods of this node, Services and endpoints |
| macOS    | `netstat`, `lsof`  | `unsupported` | The number of established connections of the machine, counted as unattributed       |
| Windows  | `extendedTcpTable` | `unsupported` | The number of established connections of the machine, counted as unattributed       |
| Others   | `none`             | `unsupported` | Nothing: `trafficAccess` is `unsupported`                                           |

On macOS and Windows the containers live in a virtual machine (or in a virtual network of their own), so their sockets are
not in the tables of the host kernel and no connection can be attributed to a workload. That is stated as
`attribution: unsupported` instead of guessing.

On macOS `netstat` is read first. The system shows its table only to callers it knows, so a binary that is not signed gets
an empty table. When `netstat` shows no established connection, `lsof -nP -iTCP -sTCP:ESTABLISHED -F n` is run instead and
`method` says `lsof`: it asks about every process of the account, so it works for every caller but counts only the sockets
of that account (every connection once, by its address pair).

How Linux attributes connections without privileges: for every running workload that has an address of its own, the agent
finds one process through its control group (`docker-<id>.scope`, `/docker/<id>`, `pod<uid>`), which `/proc/<pid>/cgroup`
names for every account, and reads `/proc/<pid>/net/tcp` and `tcp6`, which show the network namespace of that process. A
Pod is read through its uid, so every container of the Pod is covered. A workload without an address of its own (host
network) shares the namespace of the machine and is not read.

Attribution rules:

- Every connection is counted once, at its **client end**. The server end (the local port is a listening port) is counted
  as `inbound`.
- Addresses are looked up **inside the network of the workload that holds the other end**, using the addresses of the same
  snapshot (Docker network membership; Pod `status.podIPs`; Service `clusterIPs`). Two networks that hand out the same
  address stay separate. A Pod address is scoped to its cluster, a Docker address to its network.
- An address inside a known network range that no workload holds, an address held by more than one workload, and a
  connection whose direction cannot be told (both ends look like clients) are **flagged, not guessed**: they count as
  `unattributed` or `ambiguous` and draw no edge.
- An address outside every known network range becomes an edge to an `external` node of its class: `public`, `private`
  (private, unique-local and shared address space) or `linkLocal`, with the id `external/_/_/endpoint/<class>`. No external
  address is ever named.
- A restarted Pod or a recreated container is the same node with a new `instance`, so its edges keep their ids.
- An empty window (no established connection) means **no observed edges**, and the summary says so with zero counts. It is
  never an unreadable source: that is `trafficAccess`.

Fields:

- `trafficAccess`: `available` when the connections could be read, `denied` when the agent may not read the tables,
  `unknown` for any other failure. It is `unsupported` while the capability is not granted and on a
  platform without a source; the `capabilities` section tells which. Nothing reads as an empty window while the access is
  not `available`.
- `trafficWindow`: `{ from, to }`, the moment range the connections were read in. It is not part of the change detection of
  the section.
- `traffic`: `method`, `attribution`, `workloads` (read), `unobserved` (running but unreadable), `connections` (all
  established connections that were read), `attributed` (counted into observed edges), `inbound`, `internal` (loopback or
  the workload to itself), `unattributed`, `ambiguous` and `truncated`. `connections` is the sum of the five outcome
  counts. `truncated` means a limit cut the read or the edge list, so the counts are a lower bound.

Bounds: 400 workloads per read, 100000 connections, 200000 processes scanned in 10 seconds, 300 observed edges (the flows
with the most connections are kept) and 5 seconds and 8 MiB for each of `netstat` and `lsof`. Because `connections` changes while the traffic
changes, a granted summary makes the section deliver more often than the topology alone would.

## `cleanupInventory` (slow tier, 4.4)

Delivered on change, at the latest every 15 minutes. Selectable concrete resources, sorted so the reclaimable ones come
first (not in use, then by estimated size):

| `kind`             | What                                                 | Executable |
| ------------------ | ---------------------------------------------------- | ---------- |
| `image`            | A tagged Docker image                                | yes        |
| `danglingLayer`    | An untagged image                                    | yes        |
| `volume`           | A Docker volume                                      | yes        |
| `buildCache`       | A BuildKit cache record                              | yes        |
| `stoppedContainer` | A Docker container that is not running               | yes        |
| `unusedClaim`      | A Kubernetes claim no pod mounts (read-only listing) | no         |
| `finishedPod`      | A Kubernetes pod that finished or failed (read-only) | no         |
| `systemLog`        | The journal size, rotated by its provider only       | no         |

Resource: `id`, `kind`, `engine`, `name` (what the user recognizes), `instance` (the runtime object, so the engine never acts
on a different object that reuses a name), `estimatedBytes`, `inUse` and `executable`. `estimatedBytes` is an estimate: Docker
reports decimal human sizes. `summary` has one entry per kind (`count`, `inUseCount`, `reclaimableBytes`) over **every**
candidate, also when `resources` is cut at 300. There is never an arbitrary file path in the section or in a job.

### Facts and groups (version 2)

`version` is `2`. A version 1 payload, without the fields below, is still read: a resource without `facts` has every fact
unknown. The facts describe an object for the risk assessment (`shared/src/cleanup-assessment.ts`). They never decide what
is removed and are not part of the inventory revision. Every fact is optional, and a fact that does not parse is dropped
(`CleanupResourceFactsSchema` in `shared/src/sections/workloads.ts` is the contract).

| Fact                                                                | Source                                                                                                               | Objects                                  |
| ------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- | ---------------------------------------- |
| `createdAt`                                                         | `CreatedAt` of the disk usage listing                                                                                | image, dangling layer, stopped container |
| `lastUsedAt`, `usageCount`                                          | `LastUsedAt`, `UsageCount` of the listing                                                                            | build cache                              |
| `repository`, `tag`                                                 | The reference of the image, or the image a stopped container was created from                                        | image, stopped container                 |
| `pullable`                                                          | `RepoDigests` (inspect); the registry digest of the listing when the inspect failed                                  | image, dangling layer                    |
| `composeProject`, `composeService`                                  | The labels `com.docker.compose.project` and `com.docker.compose.service`                                             | stopped container, volume                |
| `usedBy`, `usedByRunning`                                           | The containers that hold it: their `Image` (by reference or id) or their `Mounts` (by name)                          | image, dangling layer, volume            |
| `image`, `restartPolicy`, `exitCode`, `finishedAt`, `writableBytes` | `Image`, the restart policy (`no` when none), `State.ExitCode`, `State.FinishedAt` (inspect) and the writable `Size` | stopped container                        |
| `driver`, `anonymous`                                               | `Driver`; anonymous when the name is 64 hex characters                                                               | volume                                   |
| `keep`                                                              | The label `nodestats.cleanup=keep`                                                                                   | image, stopped container, volume         |

- Labels: only the compose project and service and the `nodestats.cleanup` label are read and sent. Other labels, mount
  paths and environment never leave the host.
- Times are RFC 3339 in whole seconds. `usedBy` holds at most 8 container ids, sorted; `usedByRunning` counts every running holder.
- The section adds `projects` (`{name, running, stopped}` per compose project) and `repositories` (`{name, runningTags,
newestTag}` per image repository, with the tags running containers use and the newest tag by creation time). Each list
  is sorted busiest first, holds at most 100 entries and is absent when Docker could not be read.
- One `docker inspect` per kind and collection, with the heavy timeout: the stopped containers and the images, at most
  300 of each, unused images first. The commands print only the fields above. When one fails, the facts it would have
  added are omitted (`restartPolicy`, `exitCode`, `finishedAt`, the `keep` of an image, and `pullable` unless the listing
  already shows a registry digest). The inventory is still sent, with the same ids, instances, `inUse`, `executable` and order.
  The image template reads the labels with `index . "Labels"`: an image whose config has no labels key would make `.Labels` a
  template error, and one failing image fails the whole call. Docker exits non-zero when a listed object vanished between the
  listing and the inspect, which also drops that kind's facts for one collection.

### Engine

`cleanup::engine` removes exactly the objects a user selected. It is a pure engine behind the `CleanupExecutor` trait
(`probe`, `remove`), so it is tested with a fake executor, and `cleanup::job` is the authorized entry for the control channel.

- Right before acting the engine **probes every selection again**. An object that is gone, was recreated (another
  `instance`) or became used is skipped (`skippedMissing`, `skippedInUse`), never removed.
- `dryRun` goes through the same validation and removes nothing (`wouldRemove`).
- The result is per item: `status` (`removed`, `wouldRemove`, `skippedInUse`, `skippedMissing`, `unsupported`, `failed`,
  `cancelled`), `attempts`, `retryable`, `estimatedBytes`, `reclaimedBytes`, `message`. A failure of one item never stops the
  others. `retry` runs only the items that failed in a way that may pass, up to 3 attempts per item.
- At most 200 items per job, no duplicate ids, a cancel flag is checked between items.
- The Docker executor runs exact-target commands without a shell and without `--force`. Build cache records are removed with
  `docker builder prune --force --filter id=<one id>`.
- `job::execute` authorizes the `cleanup` capability and, for Docker objects, `dockerControl` and the reachability of the
  daemon again at the moment of execution. Read-only mode, a missing grant, an expired command and an old state refuse the
  job before anything is touched.

Kubernetes objects and the system log are listed read-only in this release. Their kinds are not `executable`, and the job
reports them as `unsupported`.

## `workloadInventory` (slow tier, 4.6)

Delivered on change, at the latest every 15 minutes. Two lists in canonical order (by `id`, containers by name), each at
most 400 records:

- `deployments`: every Kubernetes Deployment, StatefulSet and DaemonSet. Record: `cluster`, `namespace`, `name`,
  `containers` and the extras `id` and `kind` (`deployment`, `statefulSet`, `daemonSet`).
- `containers`: every Docker container, whatever its state. Record: `engine`, `name` (the container name is the identity,
  the container id changes on recreate), `image`, `tag`, `digest` and the extra `id`.

Container image: `name`, `image` (`registry/repository`, or the reference as written when it names no repository, such as
an image id), `tag` and `digest`. The digest is the one the running instances were pulled as (the pod `imageID` through
ReplicaSets, or the Docker `RepoDigests`; the smallest when a rollout runs several) and the pinned one when none is known.
A missing `digest` means not known, never none.

A list is present exactly when its engine was read, so the server only treats a list as authoritative then. An engine that
could not be read (`denied`, `unknown`) is named in `unavailable` (`deployments`, `containers`) and makes `complete`
`false`. An engine that is absent or stopped has no list and keeps `complete` true. The server diffs consecutive
inventories, so a report that is not `complete` never means a removal. `engines` names the state of each engine as extra
context.

## `benchmark` (medium tier, 4.1)

The section delivers the last finished run: `{ version, lastResult, live? }` where `lastResult` is `null` until a run finished.
It is sent on change, at the latest every 6 hours, and it is on the medium tier so that the optional `live` field, the partial
per-second series of a running stress test (at most the last 300 points, see [`benchmark.md`](../benchmark.md#live-series)),
reaches the UI within seconds. The last result is cached and read from the store again when a run ends or after 5 minutes. A run is started on the command line today
(`nodestats benchmark run [--json] [--run-id ID] [--cases cpu,memory,disk] [--threads N] [--memory-mib N] [--disk-mib N]
[--max-seconds N]`) and over the control channel by `benchmark::job::execute` (capability `benchmark`, a write capability that
read-only mode turns off). `nodestats benchmark compare BASE CANDIDATE [--json]` compares two stored results.

### Tests

Every test does a fixed amount of work from fixed seeds, so two runs of the same `testVersion` and the same `settings` are
comparable.

| Test     | Work                                                                          | Metrics (all throughputs)                                        |
| -------- | ----------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| `cpu`    | A fixed number of rounds of an integer hash, per worker                       | `singleThread`, `multiThread` (Mops/s)                           |
| `memory` | Four write, four read and four copy passes over one buffer                    | `write`, `read`, `copy` (MiB/s)                                  |
| `disk`   | One file written and read back in fixed blocks, then fixed random 4 KiB reads | `sequentialWrite`, `sequentialRead` (MiB/s), `randomRead` (IOPS) |

The disk test writes only into `<state dir>/benchmark/scratch/run-<id>/`, after a free-space check (the file size plus a
1 GiB reserve must be free, otherwise the test is `skipped` with the reason). It tries to bypass the page cache and records
how it reached the device in `ioMode`: `directIo`, `method` (`o_direct`, `f_nocache`, `no_buffering`, `buffered`) and, when
direct I/O was refused, `fallbackReason`. A buffered run may read from memory and is not comparable with a direct one.

### Result

`lastResult`: `version`, `runId`, `testVersion`, `status` (`completed`, `cancelled`, `failed`), `startedAt`, `finishedAt`,
`host` (`os`, `arch`, `logicalCores`), `settings` and `cases`. A case has `case`, `status` (`ok`, `skipped`, `failed`,
`cancelled`), `reason`, `durationMs`, `metrics` (`name`, `value` with three decimals, `unit`), `ioMode` and `checksum` (a
digest of the work, equal across runs of one test version).

### Limits, cancel and cleanup

- A run is bounded: at most 120 s in total by default, at most 8 threads and the logical cores, memory at most 512 MiB and a
  quarter of the free memory, disk at most 1 GiB. Settings outside the limits are **refused**, never clamped.
- Only one run exists at a time (an exclusive lock in `<state dir>/benchmark/run.lock`). A second start returns `busy`.
- The run checks a cancel flag between units of work. A cancelled run keeps its report, the interrupted test is `cancelled`
  and the rest are `skipped`. On the command line SIGINT and SIGTERM cancel the run.
- The scratch directory is removed when the run ends, however it ends. A run that was killed leaves it behind, and the next
  run and the first collection of the section remove every leftover `run-*` directory (only when no run holds the lock).
- Dispatch is idempotent by `runId` (1 to 64 letters, digits, `-`, `_`): an id that has a stored result returns that result and
  never measures again. At most 20 results are kept.
- Results are comparable only with the same `testVersion` and `settings`. A disk test whose I/O mode differs between two
  runs is excluded from a comparison. A ratio above one means faster.

## Platforms

Docker and Kubernetes are read through the `docker` and `kubectl` command line tools wherever they are installed (macOS,
Linux, Windows). The system log is read from `journalctl` on Linux and is `unsupported` elsewhere. The benchmark uses
`O_DIRECT` on Linux, `F_NOCACHE` on macOS and `FILE_FLAG_NO_BUFFERING` on Windows.
