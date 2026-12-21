# Network sections: listeners, mesh VPN, audit events, uptime checks, inventory

Five optional sample sections written by the agent (package WP13). They follow the rules of `docs/spec/contracts.md`: a section is an optional top-level field of a sample, an absent section means "no change" and never a deletion, and every field of every section is optional so an old agent, an old server and a newer agent keep working together. The zod schemas are in `shared/src/sections/network.ts` (`listenersSectionSchema`, `meshVpnSectionSchema`, `authEventsSectionSchema`, `uptimeChecksSectionSchema`, `inventorySectionSchema` and the combined `networkSectionsSchema`).

## Conventions

- Wire casing is `camelCase`. Timestamps are RFC 3339 strings with an offset. Sizes are bytes, durations are seconds (`...Seconds`) or milliseconds (`...Ms`), counts are plain integers.
- Every section carries the metadata the agent registry stamps on it: `tier` (`fast`, `medium`, `slow`), `status`, `collectedAt` (absent when `unknown`), `partial` (only when `true`) and `intervalMs`, the cadence at which the section reaches the server. They are described in "Sample tier metadata" of `contracts.md`.
- Several sections read independent sources, and the registry stamps only one `status` on the whole section, so a section also carries the status of each of its sources inside its own object. The vocabulary is the same everywhere:

| Status        | Meaning                                                                                                                                                                                                       |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ok`          | The latest read succeeded.                                                                                                                                                                                    |
| `stale`       | The latest read failed and the value is an older one. The age is in `collectedAt` (or `lastOkAt`). A stale value is kept for a bounded time, ten cadence intervals for `meshVpn`, and then becomes `unknown`. |
| `unknown`     | The source could not be read for a reason that may pass, and no older value is kept.                                                                                                                          |
| `denied`      | The source exists but the account the agent runs as may not read it.                                                                                                                                          |
| `unsupported` | The source does not exist on this machine or this platform, for example a missing client tool.                                                                                                                |

- A real zero is a number, never one of these statuses. A missing entry in a list is never evidence that the thing is gone: read `coverage`, `complete` and `partial` first.
- Account isolation applies as everywhere: the server binds every record to the authenticated account and node credential. No section contains a secret, a credential, a key or a token.
- Unchanged sections are not re-sent on every sample. Each one uses the `OnChange` delivery mode with a refresh interval (see the table below), so a server must treat the latest stored section as current until a newer one arrives.

| Section        | Tier   | Delivery                             | Platforms             | Switch (capability and `config.toml` key)         |
| -------------- | ------ | ------------------------------------ | --------------------- | ------------------------------------------------- |
| `listeners`    | slow   | on change, refreshed hourly          | Linux, macOS, Windows | `networkInventory`, `allow_network_inventory`     |
| `meshVpn`      | medium | on change, refreshed every 5 minutes | Linux, macOS, Windows | `vpnInventory`, `allow_vpn_inventory` and `[vpn]` |
| `authEvents`   | medium | on change, refreshed every 5 minutes | Linux, macOS, Windows | `auditEvents`, `allow_audit_events` and `[audit]` |
| `uptimeChecks` | medium | on change, refreshed every minute    | Linux, macOS, Windows | one or more `[[uptime.check]]` tables             |
| `inventory`    | slow   | on change, refreshed hourly          | Linux, macOS, Windows | none, metadata only                               |

## Capabilities added to the capability report

The `policy` object of the `capabilities` section gains three booleans: `networkInventory`, `vpnInventory` and `auditEvents`. They default to `false` in every host agent and are read capabilities, so read-only mode does not clear them. They are not part of the `effective` the agent reports. The server schema `AgentPolicySchema` keeps them as three optional flags, an absent flag stays absent (an older agent), and the server computes them into its own `effective` and `reasons` (`notSupported` for an absent flag, `capabilityMissing` for `false`). While a capability is `false` the agent does not read the data. A section that it had reported since it started and that loses its grant is sent once more, at once and not at the next tick of its tier (within about 7 seconds of the `config.toml` edit), with the status `denied` and the single field `reason: "policy"` (`revokedSectionSchema`). It is not repeated per sample and is sent again only with the refresh of the section. A section that was never reported stays absent, and an agent that restarts with a capability already off knows nothing to revoke, so the server does not rely on that delivery: it withholds the section (`state: denied`, `reason: capabilityMissing`, no payload) and deletes what it stored as soon as the `capabilities` section reports the flag as `false`, see "Switching an opt-in capability off" in `docs/spec/sections.md`. When a capability is switched on, the agent collects the section at once, as soon as it has re-read `config.toml` (every 2 seconds) and looked at the switch (every 5 seconds, spread by at most 5 seconds over the sections that open together), and does not wait for the next tick of its tier, so the first report comes within about 12 seconds plus the time of the first read. An older server ignores the three keys.

## `listeners`

The sockets this machine accepts connections on. Slow tier, opt-in.

| Field                    | Type                         | Notes                                                                                                                                                                                                                         |
| ------------------------ | ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `version`                | integer                      | Layout version, currently `1`.                                                                                                                                                                                                |
| `platform`               | string                       | `linux`, `macos` or `windows`.                                                                                                                                                                                                |
| `availability`           | status                       | `ok` when the table was read. Otherwise `unsupported`, `denied` or `unknown`, and no listener fields follow.                                                                                                                  |
| `processRates`           | `available` \| `unavailable` | Whether per process byte rates exist on this platform. Windows reports `unavailable` until a suitable source exists.                                                                                                          |
| `coverage`               | `complete` \| `partial`      | `partial` whenever `partialReasons` is not empty.                                                                                                                                                                             |
| `partialReasons`         | array                        | `permission` (some processes could not be inspected, so their sockets have no owner or are not listed), `otherNamespace` (processes live in another network namespace, Linux), `truncated` (the size or time bound was hit).  |
| `uninspectableProcesses` | integer                      | Optional. How many processes could not be inspected, so their sockets are missing from the list instead of being listed without an owner. Reported where the reader can count them (Linux); absent means unknown, never zero. |
| `total`                  | integer                      | Number of listeners found, which can be larger than the list.                                                                                                                                                                 |
| `listeners`              | array, at most 512           | Sorted by port, protocol, family and address, so an unchanged machine produces an identical list.                                                                                                                             |

A listener: `protocol` (`tcp`, `udp`), `family` (`ipv4`, `ipv6`, always separate entries), `address` (the literal bind address), `port`, `wildcard` (`true` for `0.0.0.0` and `::`), `owners` (at most 8, absent when no owner is visible), `ownersTruncated`.

An owner: `pid`, `started` (the process start identity, the same value the Task Manager reports as `started`, so a reused PID is never attributed to a new process) and `name` (the process name only, no command line).

Sources: `/proc/net/{tcp,tcp6,udp,udp6}` with the inode to PID map of `/proc/<pid>/fd` on Linux, `lsof` field output on macOS (it lists only sockets the account may inspect, so a non-root run is `partial` with `permission`), the owner tables of `GetExtendedTcpTable` and `GetExtendedUdpTable` on Windows. Several sockets on one address, such as `SO_REUSEPORT` workers, are one entry with several owners.

Privacy: addresses and ports of local listeners, process names and PIDs. No peers, no connections, no traffic.

## `meshVpn`

WireGuard and Tailscale peers, their paths and handshake freshness. Medium tier, opt-in.

| Field      | Type    | Notes                                                                                                                               |
| ---------- | ------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `version`  | integer | Currently `1`.                                                                                                                      |
| `adapters` | array   | One entry per enabled adapter (`[vpn]` toggles `wireguard` and `tailscale`). The section is not emitted when no adapter is enabled. |

An adapter: `kind` (`wireguard`, `tailscale`), `status`, `collectedAt` (only when `stale`, the time of the value shown), `backendState` (Tailscale: `running`, `stopped`, `starting`, `needsLogin`, `needsMachineAuth`, `noState`, `unknown`), `interfaces` (WireGuard: `name`, `peerCount`), `total` (peers found, can exceed the list), `peers` (at most 128, sorted by `peerId`).

A peer: `peerId` (hex SHA-256 prefix of the public key or the Tailscale node key, never the key), `name` (Tailscale host name, optional), `interface` (WireGuard), `online` (Tailscale), `path` (`direct`, `derp`, `relay`, `unknown`), `relay` (DERP region name when relayed), `pathSince` (set when the path changed after the peer was first seen), `handshake` (`fresh` when younger than 3 minutes, `stale`, `never`), `lastHandshakeAt`, and the optional `rttMs` with `rttAt` from a scheduled `tailscale ping` (off by default, `tailscale_ping = true` and `tailscale_ping_interval_secs`, 60 to 3600 seconds).

Statuses: a missing client binary is `unsupported`, a refused read is `denied` (for example `wg` without root), a failed read keeps the last good result as `stale` and later becomes `unknown`. Offline peers stay in the list with `online: false`; a peer that disappears from the source disappears from the list.

Privacy: WireGuard private and preshared keys, public keys, endpoints and allowed IPs, Tailscale login names, addresses and authentication URLs are never read into the report.

## `authEvents`

Login sessions and aggregated authentication events. Linux, macOS and Windows, medium tier, opt-in. Linux reads the systemd journal or the classic log files, Windows reads the Security event log and macOS reads the unified log. All three produce the same section shape.

| Field            | Type                                                           | Notes                                                                                                                                                                                                                                                                                 |
| ---------------- | -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `version`        | integer                                                        | Currently `1`.                                                                                                                                                                                                                                                                        |
| `coverage`       | `journal` \| `authlog` \| `eventlog` \| `unifiedlog` \| `none` | Where the events come from: the systemd journal, or `auth.log` and `secure` when the journal is unreadable or has never held an authentication entry (Linux), the Windows Security event log (`eventlog`), the macOS unified log (`unifiedlog`). `none` when no source could be read. |
| `eventsStatus`   | status                                                         | The state of the event sources. A source the account may not read is `denied`, never an empty result.                                                                                                                                                                                 |
| `eventsReason`   | `stateNotWritable`                                             | Present only when the agent could not save its reading position and counts in its state directory, in which case `eventsStatus` is `unknown` instead of `ok`. The counts of such a delivery are not trusted by a server.                                                              |
| `sourceStatus`   | object                                                         | One status per source that was tried: `journal` and `authlog` (Linux), `eventlog` (Windows), `unifiedlog` (macOS).                                                                                                                                                                    |
| `lastOkAt`       | timestamp                                                      | Present only while `eventsStatus` is `stale`.                                                                                                                                                                                                                                         |
| `bucketSeconds`  | integer                                                        | Width of a bucket, 300.                                                                                                                                                                                                                                                               |
| `windowSeconds`  | integer                                                        | Length of the reported window, 86400.                                                                                                                                                                                                                                                 |
| `includeSources` | boolean                                                        | Whether `users`, `addresses` and session user names are present.                                                                                                                                                                                                                      |
| `events`         | array, at most 512                                             | Absolute counts per bucket, oldest first.                                                                                                                                                                                                                                             |
| `eventsDropped`  | integer                                                        | Buckets older than the list limit.                                                                                                                                                                                                                                                    |
| `sessions`       | object                                                         | `status`, `source` (`loginctl`, `utmp`, `who` or `wts`), `total` and `items` (at most 64).                                                                                                                                                                                            |

An event bucket: `kind` (`loginSuccess`, `loginFailure`, `invalidUser`, `privilegeUse`, `logoff`, `logCleared`), `service` (`sshd`, `sudo`, `su`, `login`, `console`, `rdp`, `network`, `system`, `other`), `bucketStart`, `count` and, only with `includeSources`, `users` and `addresses` as lists of at most 8 `{ name, count }`. A reader that does not know a value must show it as `other`.

A session: `id`, `type`, `class`, `remote`, `service`, `state`, `startedAt` and, only with `includeSources`, `user` and `remoteHost`.

Counts are absolute for the bucket, not increments, so a replayed delivery overwrites instead of adding. The agent counts every journal entry, log line and event record once: the journal cursor, the inode and offset of the log file, the Windows event record id and the macOS timestamp cursor are persisted in the agent state directory (`auth-events.json`), survive a restart and a log rotation, and a repeated read never counts the same entry twice.

Privacy: by default the section carries only the kind, the program, the time bucket and the count. Names of failed attempts, source addresses and the user names and remote hosts of sessions leave the process only when `audit.include_sources = true` is set in `config.toml`.

### Linux: systemd journal and log files

- Source: `journalctl -o json` limited to the `auth` and `authpriv` syslog facilities, 15 seconds and 4 MiB per run. When the journal is unreadable or has never held an authentication entry, `auth.log` or `secure` is read by inode and offset.
- Resume: the cursor of the last counted entry is persisted, so a restart continues after it and nothing is counted twice.
- First read: without a cursor the agent looks back 24 hours. The output is read in pages. A run that reaches the 4 MiB output limit or the 15 second budget is a page, not a failure: its incomplete last line is dropped, the cursor moves to the last complete entry and the next run continues after it. One sample reads at most four pages (16 MiB) and starts no new page after 30 seconds. A journal that is larger is finished by the following samples, each medium tick adds the next pages, while the section reports `ok` and its counters only grow. A run that delivers no complete entry at all (a single entry larger than a page) is `unknown`.

### Windows: Security event log

- Source: `wevtutil` with a bounded XPath query on the `Security` log, 20 seconds and 4 MiB per read, at most four pages of 500 records per sample. The agent parses the numeric event ids and fields only, so the display language of the system does not matter.
- Counted event ids: `4624` (`loginSuccess`), `4625` (`loginFailure`, or `invalidUser` when the sub status says the account does not exist), `4634` and `4647` (`logoff`, one per logon session, because a user initiated logoff writes both) and `1102` (`logCleared`). The service comes from the logon type: `console` (2, 7, 11, 13), `rdp` (10, 12), `network` (3, 8, and `sshd` when the logon process is the OpenSSH server) and `system` (4 and 5, batch jobs and services of real accounts). Other logon types are not counted. Logons of the machine account, of the `SYSTEM`, `LOCAL SERVICE` and `NETWORK SERVICE` accounts, of the session helper accounts (`UMFD-*`, `DWM-*`) and of virtual service accounts are noise and are left out.
- Resume: the highest record id seen is the bookmark. A restart queries only newer records, so nothing is counted twice. The first read looks back one day and takes at most the newest 1000 failures and clearings and the newest 2000 other counted events, and reports older buckets as dropped. A record id that falls back below the bookmark means the log was cleared or recreated: the bookmark is reset and the next read starts again from the new log. A `1102` record is reported as `logCleared`, so the loss of history is visible and is never read as a quiet system.
- Privileges: reading the Security log needs an elevated administrator, the `SYSTEM` account or membership of the `Event Log Readers` group. The managed background agent that `nodestats setup` installs runs as `NT AUTHORITY\LOCAL SERVICE`, which the default access list of the Security log does not name, so it reports `eventsStatus: denied`, `coverage: none` and `sourceStatus.eventlog: denied` until the access is granted. The agent never changes a group on its own. `nodestats setup --audit-log-access` (Windows only, behind the administrator prompt of the setup) adds `LOCAL SERVICE` to `Event Log Readers` and starts the agent again; running it again later reuses the existing pairing and adds the access to an agent that is already installed. When the switch itself added the account it writes an empty `audit-log-access` marker into the state directory (read only for `LOCAL SERVICE`), and `nodestats unregister-startup` removes the account from the group again only when that marker exists; a membership that was already there, for example granted by an administrator, leaves no marker and is never revoked. To take the access away without uninstalling, remove the account with `net localgroup "Event Log Readers" "NT AUTHORITY\LOCAL SERVICE" /delete` and restart the agent. Failed and successful logon auditing must be on in the local security policy, which is the Windows default for client editions.
- Sessions: `WTSEnumerateSessions` and `WTSQuerySessionInformation` (`source: wts`) list the active and disconnected sessions with their state, type (`console`, `rdp`) and logon time. Names and client hosts are present only with `includeSources`.

### macOS: unified log

- Source: `log show --style ndjson` with a predicate on the `loginwindow`, `sshd`, `authd`, `su` and `sudo` processes, 30 seconds and 4 MiB per read, run at most once a minute. The first read looks back 15 minutes, a later read starts at the persisted timestamp cursor minus a short overlap that the entry hashes de-duplicate, and a gap is capped at 30 minutes.
- Events: `loginwindow` login and unlock (`loginSuccess`, `console`), logout (`logoff`), `authd` failed authorizations of `system.login.*` (`loginFailure`, `console`), `sshd` and `su` as on Linux. `sudo` is counted from the entries it writes to the unified log.
- Privileges: `log show` of these processes works for an administrator. When the account may not read the log the section reports `eventsStatus: denied`, `coverage: none` and `sourceStatus.unifiedlog: denied`. A missing `log` binary is `unsupported`.
- Sessions: `who` (`source: who`) lists the logins recorded in `utmpx`, which are the console and the terminal sessions. Names and hosts are present only with `includeSources`.

## `uptimeChecks`

The state of the probes an administrator configured in `config.toml`. Medium tier. The section is reported whenever the agent can probe: with no `[[uptime.check]]` table the `checks` list is empty (a viewer shows "No checks configured"), and it stays empty after the last check is removed.

| Field      | Type              | Notes                                                                                                                                        |
| ---------- | ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `version`  | integer           | Currently `1`.                                                                                                                               |
| `checks`   | array, at most 32 | One entry per accepted check, in configuration order.                                                                                        |
| `rejected` | array             | `{ name, reason }` for a check that parsed but cannot run (an invalid target, a duplicate name, credentials in the target, too many checks). |

A check: `name`, `kind` (`http`, `tcp`), `target` (the URL without credentials, query string and fragment, or `host:port`), `intervalSeconds` (10 to 86400), `timeoutSeconds` (1 to 30), `failureThreshold` (1 to 10, default 2), `state` (`up`, `down`, `unknown`), `lastProbeOk`, `consecutiveFailures`, `checkedAt`, `changedAt` (the last change of `state`), `latencyMs`, `httpStatus`, `error` (bounded text of the last failure, absent while it succeeds) and `tls`.

`tls` (HTTPS checks): `error` (certificate validation failure, bounded text), `notAfter` (the leaf certificate expiry) and `daysRemaining` (whole days until `notAfter`, negative when expired). The expiry is reported even when validation fails, for example for an expired or self-signed certificate. It is kept across probes that never reached the TLS handshake.

State machine: a probe that fails raises `consecutiveFailures`; `state` becomes `down` only when it reaches `failureThreshold`, and `up` again on the first success, so one lost probe does not flap the state. `unknown` means no probe has succeeded yet and the threshold was not reached. A check passes when the connection works and, for HTTP, the status equals `expect_status` or, when it is not set, is between 200 and 399.

Network limits: at most four probes run at the same time. At most three redirects are followed. A redirect never leads to a private, loopback or link-local address unless the target of the check itself is private and `allow_private = true` is set on the check. HTTPS validates the certificate chain against the public web roots.

Privacy: the target is reported without query string and fragment because they often carry a token, and credentials in a target are refused. Response bodies and headers are never read or reported.

## `inventory`

What the machine is, not how it is doing. Slow tier, versioned, delivered at start and whenever the content changes, so nothing volatile is part of it.

| Field              | Type              | Notes                                                                                                                                                                                                                                    |
| ------------------ | ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `inventoryVersion` | integer           | Layout version, currently `1`. A drift log compares only inventories of the same version.                                                                                                                                                |
| `complete`         | boolean           | `false` when something could not be collected this time.                                                                                                                                                                                 |
| `uncollected`      | array of strings  | The fields that could not be collected, for example `os.kernel`, `disks`, `disks.id` or `containerEngines.docker`.                                                                                                                       |
| `host`             | object            | `hostname`, `agentVersion`.                                                                                                                                                                                                              |
| `os`               | object            | `name`, `version`, `kernel`, `architecture`.                                                                                                                                                                                             |
| `cpu`              | object            | `model`, `logicalCount`, `physicalCount`. `model` is the brand string, on Linux machines without one (ARM, many virtual machines) the name `lscpu` or the ARM core part numbers give, and in the last resort the firmware or board name. |
| `memory`           | object            | `totalBytes` (installed physical RAM).                                                                                                                                                                                                   |
| `disks`            | array, at most 64 | Absent when the disks could not be read.                                                                                                                                                                                                 |
| `containerEngines` | array             | Installed engines, sorted by name, empty when none was found.                                                                                                                                                                            |

A disk: `id` (the first 12 bytes of a SHA-256 over model and serial, or over the WWN, as lower-case hex; never a device node name such as `/dev/sda`), `idSource` (`serial` or `wwn`), `model`, `sizeBytes`. A disk without a serial or WWN has no `id` and `disks.id` is listed in `uncollected`.

A container engine: `name` (`docker`, `podman`, `containerd`), `version`, `source` (`server` for the running daemon, `client` for the command line tool).

A partial inventory never means "removed". A consumer compares only the fields present in both inventories and treats a field named in `uncollected` as unknown. Kubernetes image tags and digests are not part of this section.

Privacy: the host name, OS, hardware model and counts, and a hashed disk identity. Serial numbers and WWNs themselves never leave the machine.

## Examples

Trimmed payloads captured from real agents (Debian 13, macOS) are in `docs/spec/sections/examples/`, one file per section. `frontend/test/network-sections.test.mjs` parses them with the zod schemas, so the documentation, the schemas and the agent output cannot drift apart silently. Two hand-written payloads follow.

```json
{
    "listeners": {
        "tier": "slow",
        "status": "ok",
        "collectedAt": "2026-01-01T00:00:00Z",
        "intervalMs": 3600000,
        "version": 1,
        "platform": "linux",
        "availability": "ok",
        "processRates": "available",
        "coverage": "partial",
        "partialReasons": ["permission"],
        "total": 2,
        "listeners": [
            {
                "protocol": "tcp",
                "family": "ipv4",
                "address": "0.0.0.0",
                "port": 22,
                "wildcard": true,
                "owners": [{ "pid": 812, "started": "1767225600", "name": "sshd" }]
            },
            { "protocol": "udp", "family": "ipv6", "address": "::1", "port": 323, "wildcard": false }
        ]
    },
    "uptimeChecks": {
        "tier": "medium",
        "status": "ok",
        "collectedAt": "2026-01-01T00:00:00Z",
        "intervalMs": 60000,
        "version": 1,
        "checks": [
            {
                "name": "public site",
                "kind": "http",
                "target": "https://example.com/health",
                "intervalSeconds": 60,
                "timeoutSeconds": 10,
                "failureThreshold": 2,
                "state": "up",
                "lastProbeOk": true,
                "consecutiveFailures": 0,
                "checkedAt": "2026-01-01T00:00:00Z",
                "changedAt": "2025-12-31T23:00:00Z",
                "latencyMs": 42,
                "httpStatus": 200,
                "tls": { "notAfter": "2026-03-01T00:00:00Z", "daysRemaining": 59 }
            }
        ],
        "rejected": []
    }
}
```
