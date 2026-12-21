# Host sections (agent side)

The agent adds five optional sections to a sample and four metric series to the I/O metrics. The wire contract of the sections lives in
`shared/src/sections/host.ts`, the code in `client/src/host/` and `client/src/io_metrics.rs`. Every section follows the rules of
`docs/spec/contracts.md`: it is optional, the registry writes the `tier`, `status`, `collectedAt`, `partial` and `intervalMs`
metadata (`intervalMs` is the cadence at which the section reaches the server: `3600000` for the sections that are refreshed hourly), a section that is absent means "no change" and never a deletion, and a real zero is a number.

| Section           | Tier   | Delivery                    | Source of truth                                              |
| ----------------- | ------ | --------------------------- | ------------------------------------------------------------ |
| `cpuTopology`     | slow   | on change, refreshed hourly | sysfs, `ioreg`, `GetSystemCpuSetInformation`, `sysinfo`      |
| `osLimits`        | slow   | every collection            | `statvfs`, `/proc/sys/fs`, `/proc/<pid>/limits`              |
| `failedServices`  | slow   | on change, refreshed hourly | `systemctl`, `launchctl`, Windows service control manager    |
| `memoryBreakdown` | medium | every collection, partial   | `/proc/meminfo`, `host_statistics64`, `GlobalMemoryStatusEx` |
| `powerSources`    | medium | every collection            | the watt metrics of the collector                            |

A section whose platform cannot provide the data is registered as `unsupported` and a section whose source refuses access as
`denied`. Both carry only the metadata, so a missing permission, a missing source and a value that is not there stay three
different things.

## CPU topology (`cpuTopology`)

```json
{
    "source": "ioreg",
    "heterogeneous": true,
    "cpus": [
        { "id": 0, "osId": 0, "online": true, "class": "efficiency", "level": 1, "cluster": 0 },
        { "id": 4, "osId": 4, "online": true, "class": "performance", "level": 0, "cluster": 1 }
    ]
}
```

- `id` is the index of the `cpu.core.{id}` series. Online processors are numbered consecutively in `osId` order. An offline
  processor has no `id`, so a hotplugged processor never shifts the series of the others.
- `class` is `performance`, `efficiency` or `unknown`. `level` is the performance tier with 0 being the fastest. Both are
  absent on a uniform machine, and a processor the platform does not classify is `unknown`, never silently performance.
- Linux reads `/sys/devices/system/cpu`: the `cpu_core`, `cpu_atom` and `cpu_lowpower` hybrid PMUs first, then `cpu_capacity`
  (Arm big.LITTLE), `topology/physical_package_id` and `cluster_id`. macOS maps the `cluster-type` letters `E`, `M` and `P` to
  tiers. Windows reads the efficiency class of every CPU set. `sysinfo` is the fallback.
- At most 1024 processors are listed. `truncated` is set beyond that.

## OS limits (`osLimits`)

```json
{
    "inodes": {
        "state": "ok",
        "filesystems": [
            {
                "mount": "/",
                "id": "3f2a91c0",
                "fsType": "ext4",
                "state": "ok",
                "total": 6553600,
                "used": 410233,
                "free": 6143367,
                "percent": 6.26
            },
            {
                "mount": "/boot/efi",
                "id": "9a01bc44",
                "fsType": "vfat",
                "state": "unsupported",
                "reason": "noInodeAccounting"
            }
        ]
    },
    "fileDescriptors": {
        "state": "ok",
        "system": { "used": 5120, "unlimited": true },
        "processes": [{ "pid": 812, "name": "postgres", "used": 900, "limit": 1024, "percent": 87.89 }],
        "scanned": 214,
        "unreadable": 12
    }
}
```

- `id` is the same hash the `storage.{id}.*` metrics use, so the UI joins inode usage to the other storage series.
- A filesystem that keeps no inode table (FAT, exFAT and similar, `f_files == 0`) is `unsupported`, a network filesystem is
  `unsupported` with the reason `network`, and a mount that could not be read is `unknown`. None of them is a zero.
- A limit that the kernel states as unlimited is `unlimited: true` and carries no `percent`. A process without a readable limit has
  no `limit` and no `percent`.
- The top five processes are ranked by the share of their own limit, not by absolute count. A scan has a three second budget.
  `scanned`, `unreadable` and `truncated` say how complete the ranking is. A process that exits during the scan is skipped.
- Linux reads descriptors from `/proc`. macOS reads the system figure from `kern.num_files` against `kern.maxfiles` and the
  processes from `proc_pidinfo(PROC_PIDLISTFDS)` inside the same three second budget. The kernel states no soft limit of another
  process there, so a macOS process has a count but no `limit` and no `percent`, and the top five are ranked by count. A process of
  another user is `unreadable` unless the agent is privileged. Windows has no inode or descriptor model, so the whole section is
  `unsupported` there.

## Failed services (`failedServices`)

```json
{
    "manager": "systemd",
    "total": 2,
    "units": [
        {
            "name": "nginx.service",
            "state": "failed",
            "result": "exit-code",
            "exitCode": 1,
            "since": "2026-12-14T08:12:03+00:00"
        },
        { "name": "backup.service", "state": "restarting", "result": "signal", "signal": 11 }
    ]
}
```

- Only failures are listed. A unit counts when systemd says it is `failed` or about to restart. A unit that is `inactive` because it was
  stopped on purpose, never ran or finished successfully is not a failure. On Windows a service that was stopped normally (exit code 0)
  or that never started since boot (exit code 1077, which is what delayed and trigger started services show) is not one either.
- systemd: `systemctl list-units --all --plain --no-legend --no-pager --full` selects the units, `systemctl show` (with
  `--timestamp=unix`, retried without it on older systemd) supplies the result, the exit status and `StateChangeTimestamp`. A unit in
  `auto-restart` is `restarting`. A textual timestamp is only trusted in UTC.
- launchd: the jobs of `launchctl list` with a non zero exit status. Apple's own jobs (`com.apple.*`), application jobs and
  status 0 or -15 (SIGTERM) are not reported.
- Windows: automatic services in the state `Stopped` with an exit code other than 0. A service specific exit code is preferred over the
  generic 1066, and a service that chose the code 0 stopped normally. Two groups are counted in `excluded` and never listed:
  services with a start or stop trigger (the `TriggerInfo` registry key of the service exists, so the manager starts them on demand
  and a stopped one is expected, `excluded.triggerStart`) and services that stopped with a code that is not a failure, 1077 (never
  started since boot), 3010 and 3011 (success, reboot required), `excluded.benignExitCode`. `excluded` is absent when nothing was left out.
- The list is newest first and holds at most 100 entries. `total` counts every failure, `excluded` candidates not included, and `truncated` says the list was cut.
  An unreadable manager is `denied`, a missing one `unsupported` and a failing command `unknown`.

## Memory breakdown (`memoryBreakdown`)

```json
{
    "basis": "linuxMeminfo",
    "physicalBytes": 16777216000,
    "availableBytes": 9437184000,
    "parts": [
        { "key": "used", "bytes": 4194304000 },
        { "key": "cache", "bytes": 5242880000 },
        { "key": "kernel", "bytes": 838860800 },
        { "key": "free", "bytes": 6501171200 }
    ],
    "processes": {
        "accounting": "rss",
        "summable": false,
        "items": [{ "pid": 812, "name": "postgres", "bytes": 734003200 }]
    },
    "containers": {
        "accounting": "cgroupWorkingSet",
        "items": [{ "id": "4be1c0ffee00", "runtime": "docker", "bytes": 268435456 }]
    }
}
```

- `parts` is a partition: its entries add up to `physicalBytes`, anything the platform cannot attribute is the part `other`. A part
  the platform cannot state is listed in `missing` and absent from `parts`. It is never reported as zero.
- Linux: `used` is anonymous memory plus shared memory, `cache` is buffers, page cache and reclaimable slab minus shared memory,
  `kernel` is unreclaimable slab, kernel stacks and page tables. macOS follows the Activity Monitor rules through
  `host_statistics64`: `used` is application memory only (`internal_page_count` minus `purgeable_count`), the wired memory is `kernel`
  and the compressor is `compressed`, so Activity Monitor's Memory Used is `used + kernel + compressed`. The panel names the macOS
  `used` part "App memory". The `memory.used` metric is a different figure (`sysinfo`: active + wired + compressor + speculative pages). Windows reports used and available only, with `cache`, `free` and `kernel` missing.
- `availableBytes` is what can be obtained without swapping. It overlaps `cache` and `free` and is not a part.
- Per process memory is resident set size, which counts shared pages once in every process. `summable: false` tells consumers not
  to add the items up. Processes that belong to a container are excluded (`excludedContainerProcesses` counts them).
  The list needs the task management capability of the policy and is absent without it.
- A container is measured by its cgroup working set (usage minus inactive file cache) and counted once per container id.
  The list needs the workload management capability and a platform with control groups (Linux).
- `processesStatus` and `containersStatus` say whether the matching list is present: `ok`, `denied` (the policy lacks the capability) or
  `unsupported` (the platform cannot produce the list, so no policy change helps; containers on macOS and Windows run inside the Docker VM).
  Both fields are optional: a consumer that gets none from an older agent infers the reason from `basis`.
- `partial: true` is always set: the drill-down lists are bounded to ten processes and fifty containers.

## Power sources (`powerSources`)

```json
{
    "counterEpoch": "19b2c3d4e5f-1a2b",
    "observedAt": "2026-12-14T09:00:00+00:00",
    "designated": {
        "key": "power.system.load",
        "kind": "system",
        "label": "System load",
        "coverage": "system",
        "watts": 11.4,
        "energyWh": 3.62
    },
    "sources": [
        { "key": "power.system.load", "kind": "system", "label": "System load", "watts": 11.4, "overlap": true },
        { "key": "power.soc.a1b2c3d4", "kind": "package", "label": "Package Power", "watts": 7.9, "overlap": true }
    ]
}
```

- Sources overlap: package power contains the cores and the system contains both. A reading with `overlap: true` must never be
  added to another reading. The agent never adds sources up itself.
- One source is designated for the node so the server accumulates exactly one energy series. The order is system, package,
  cpu, gpu and battery. Memory and unclassified readings are never designated, and neither is the signed battery flow of macOS, which is positive while charging and so never measures consumption. `coverage` is `system` only when the
  designated source measures the whole machine, otherwise `partial`.
- `energyWh` is the integral of the designated watt series, using the same trapezoid rule and large gap skip as the collector. It
  is monotonic within one `counterEpoch`. The epoch is `{collector start}-{pid}:{designated key}` and changes when the agent
  restarts and when another source takes over, because the counter restarts from zero. **A consumer must treat a changed epoch
  as a reset and never subtract across epochs.**
- Readings older than 90 seconds are not reported, so a stalled collector never presents an old watt value as current. `unavailable`
  lists known sources that currently have no value, with a reason.
- The section is `unsupported` where no power sensor is present at all.

## Disk queue depth and latency

The I/O metrics gain two series per physical disk (group `storage`, scope host):

| Key                        | Unit  | Meaning                                                         |
| -------------------------- | ----- | --------------------------------------------------------------- |
| `storage.{id}.queue_depth` | `ops` | Average number of operations in flight during the last interval |
| `storage.{id}.inflight`    | `ops` | Operations in flight at the moment of the sample                |

- Linux derives the queue depth from `/proc/diskstats`: the delta of the weighted I/O time (field 13, milliseconds) divided by the elapsed
  time. In flight is field 11. Windows reads `Avg. Disk Queue Length` (time weighted, accumulated by PDH) and
  `Current Disk Queue Length` from the same background PDH query as the latency. macOS exposes no queue counter, so the series is absent.
- An idle interval with the counters unchanged is a measured `0`. A device that never performed an operation emits nothing.
- A counter that went backwards (disk reset, driver reload), a device that appeared since the last sample and an interval longer than
  four times the collection interval (at least ten seconds) produce no interval value. In flight, being a gauge, is still reported.
  The next regular sample restores the series.
- Latency (`storage.{id}.latency.read|write`) is the average of the interval. It is not a percentile. The server computes P95 and P99
  only from the distribution it stores and labels a percentile of interval averages as such (`latency.sampled_avg_p95`). The agent
  does not emit that series because no per operation source exists on any supported platform.

## Compatibility

All fields are optional additions. An older backend ignores unknown sections, an older agent simply omits them, and the shared schemas strip
unknown fields instead of rejecting them. New payload fields must stay optional.
