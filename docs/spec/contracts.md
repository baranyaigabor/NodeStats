# Cross-component contracts

This document fixes the interfaces that more than one component implements at the same time.
Every addition is optional on the wire so an old agent, an old sample and an old backend keep working.

## Conventions

- Wire casing is `camelCase` for JSON payloads and `snake_case` for the agent `config.toml`.
- A section that is collected on a slower tier carries `collectedAt` (ISO-8601 with offset) and `status`.
- `status` is one of `ok`, `stale`, `unknown`, `denied`, `unsupported`. A real zero is a number, never one of these.
- A consumer must never infer "gone" from a partial section. Partial sections set `partial: true`.
- Account isolation is mandatory: every record is bound to the authenticated account and node credential.

## Agent capabilities

Reported by the agent in `MonitorSample.capabilities` on startup, on every policy change and at least once per hour.

```json
{
    "version": 1,
    "agentVersion": "0.2.5",
    "policyRevision": "sha256 hex of the canonical policy",
    "readOnly": false,
    "policy": {
        "taskManagement": false,
        "workloadManagement": false,
        "dockerControl": false,
        "kubernetesControl": false,
        "processKill": false,
        "logRead": false,
        "benchmark": false,
        "updater": false,
        "cleanup": false,
        "remoteExec": false
    },
    "engines": {
        "docker": "available",
        "kubernetes": "unavailable",
        "processes": "available"
    },
    "effective": {
        "processKill": false,
        "dockerControl": false,
        "kubernetesControl": false,
        "logRead": false,
        "benchmark": false,
        "updater": false,
        "cleanup": false
    },
    "reportedAt": "2026-01-01T00:00:00+00:00"
}
```

- `policy` is what the local policy allows. `engines` is what the host can actually reach: `available`, `unavailable`, `denied` or `unknown`.
- `effective` is the intersection of `policy`, `engines` and `readOnly`. The UI enables a control only from `effective`.
- `readOnly: true` forces every write capability (`processKill`, `dockerControl`, `kubernetesControl`, `benchmark`, `updater`, `cleanup`, `remoteExec`) to `false` in `effective`. `logRead` stays allowed because it is read only.
- `remoteExec` is reserved and must stay `false`; this specification adds no general remote shell.

### Policy sources and legacy mapping

Resolution order, highest priority first: global read-only, CLI flags, environment, `config.toml` in the agent state directory, defaults.
New capabilities default to `false`.

| Legacy flag                   | Maps to                                                               |
| ----------------------------- | --------------------------------------------------------------------- |
| `--allow-task-management`     | `taskManagement`, `processKill`                                       |
| `--allow-workload-management` | `workloadManagement`, `dockerControl`, `kubernetesControl`, `logRead` |

`config.toml` keys: `read_only`, `allow_task_management`, `allow_workload_management`, `allow_docker_control`, `allow_k8s_control`, `allow_process_kill`, `allow_log_read`, `allow_benchmark`, `allow_updater`, `allow_cleanup`.
Environment variables use the `NODESTATS_` prefix and upper-case key names.

### Server exposure

The backend stores the latest capabilities per node, returns them with the node tree, and rejects or ignores any command whose capability is absent from the last report or whose report is older than 3 × the heartbeat window (stale). The agent re-checks the policy, the target and the freshness again before executing.

## Control channel

Owned by the backend control-plane work package. Its wire protocol is documented in `docs/spec/control-protocol.md`, which that package creates and keeps current. The agent keeps the existing HTTP ingest-response command path as a fallback.

## Time series tiers

Owned by the time series work package. Tier metadata is added to history responses as optional fields.

## Alerts

Owned by the alert engine work package; the full specification is `docs/spec/alerts.md`.

- Alert state is `ok`, `pending`, `firing`, `resolved` per account, rule and node. Missing data follows an explicit `keep`, `resolve` or `fire` policy per rule.
- Mutes are stored as UTC `mutedUntil` with `account`, `node` and `rule` scope. Snooze affects delivery only; the incident state and the event are still recorded. An incident that fired during a snooze sends one reminder when the snooze ends and the incident is still firing.
- Channels implement one provider contract: `discord`, `telegram`, `slack`, `email`, `ntfy`, `webhook` and a reserved `push` slot. The generic webhook body is versioned and signed with `X-NodeStats-Signature`.
- Exactly one source delivers each incident: with server evaluation enabled the server delivers host and Prometheus rules, otherwise the device does. Restart rules stay on the device.
