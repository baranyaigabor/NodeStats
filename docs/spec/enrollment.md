# Dashboard enrollment and remote update

This document describes how an account installs an agent from the dashboard without a pairing code, and how an agent
can be updated remotely when its owner opted in. The code pairing flow (`pair/start`, `pair/poll`, `pair/approve`)
stays unchanged next to it.

Sources of truth: `shared/src/monitor-enrollment.ts` (schemas and limits), `backend/src/monitor/enrollment/` and
`backend/src/monitor/update-job/` (server), `client/src/enroll.rs` and `client/src/update/` (agent),
`frontend/src/app/(main)/downloads/` (install commands), `deploy/` (Compose and Helm).

## Enrollment

### Token

An enrollment is a short lived, single use token created by a signed in account.

| Item          | Value                                                                                                   |
| ------------- | ------------------------------------------------------------------------------------------------------- |
| Format        | `nsenr_` followed by 43 base64url characters (32 random bytes). A device credential starts with `ns_`.  |
| Storage       | Only the SHA-256 hash is stored. The token is returned once, in the creation response.                  |
| Lifetime      | 15 minutes by default, 1 minute at least, 60 minutes at most. Configurable, see below.                  |
| Binding       | One account, an optional label (at most 80 characters, no control characters) and an optional platform. |
| Platforms     | `macos`, `linux`, `windows`, `container` (Docker and Kubernetes agents).                                |
| Pending limit | An account holds at most 20 pending enrollments. Closed rows are pruned a day after they closed.        |

Server configuration (environment variables):

| Variable                               | Meaning                                         | Default |
| -------------------------------------- | ----------------------------------------------- | ------- |
| `NODESTATS_ENROLLMENT_TTL_MINUTES`     | Lifetime when the request does not choose one   | 15      |
| `NODESTATS_ENROLLMENT_MAX_TTL_MINUTES` | Longest lifetime a request may ask for (1-1440) | 60      |

### Endpoints

| Method and path                        | Authentication | Purpose                                                                |
| -------------------------------------- | -------------- | ---------------------------------------------------------------------- |
| `POST /api/monitor/enrollments`        | Session        | Create an enrollment. Body: `{ label?, platform?, ttlMinutes? }`.      |
| `GET /api/monitor/enrollments`         | Session        | List the enrollments that can still be redeemed, newest first.         |
| `DELETE /api/monitor/enrollments/{id}` | Session        | Revoke a pending enrollment. Repeating it succeeds, a used one is 409. |
| `POST /api/monitor/enroll/redeem`      | Token          | Exchange the token and the host identity for a node and a credential.  |

The redeem response is `{ nodeId, token }` with a credential in the exact format the pairing flow issues
(`ns_` and 64 hex characters).

### Redeem guarantees

- **Single use under concurrency.** The redemption runs in one transaction that serializes on the token hash with an advisory
  lock and locks the row with `FOR UPDATE`. Of any number of parallel attempts exactly one succeeds and creates the node.
- **One generic error.** An unknown, expired, revoked, used or platform mismatching token is answered with the same
  `410 Gone` and the same message, so a caller cannot tell the reasons apart. A platform mismatch does not consume the token.
- **Rate limit.** At most 10 redeem attempts per client address per window, then `429`.
- **Known host.** Enrolling a host the account already has keeps its node and rotates the credential, as pairing does.
- **No secrets in logs.** Neither the token nor the credential is logged or echoed.

### Agent

```
nodestats enroll --token <token> --server <url> [--name <label>] [--force]
```

`NODESTATS_ENROLL_TOKEN`, `NODESTATS_SERVER` and `NODESTATS_NAME` are read when the options are absent, which is how
containers enroll on their first start (`nodestats run` redeems the token when it has no identity yet).

The command is idempotent. When `identity.json` exists it prints that the identity was kept and exits successfully without
contacting the server, so the token of the second run stays unused. `--force` replaces the identity. A restart of a
container with a persistent state volume keeps its identity even though the consumed token is still in its environment.

### Install commands

The dashboard builds the commands in `frontend/src/app/(main)/downloads/install-command.ts`:

- **POSIX shells** quote every value as one single quoted word and write a literal `'` as `'\''`.
- **PowerShell** doubles `'` and the typographic single quotes, and passes the label through the `NODESTATS_NAME`
  environment variable, because Windows PowerShell 5.1 does not escape double quotes when it starts a native program.
- Control characters, line and paragraph separators and bidirectional override characters are refused instead of quoted.
- **Docker Compose** writes the private `nodestats.env` file with `umask 077`, so the token never enters the compose file.
- **Kubernetes** stores the token in a Secret and installs the chart with `enrollment.existingSecret`.

## Compose and Helm

`deploy/compose/nodestats-agent.yaml` reads `NODESTATS_SERVER` and `NODESTATS_ENROLL_TOKEN` from `nodestats.env` and keeps
`NODESTATS_STATE_DIR` on a named volume. `deploy/helm/nodestats-agent/` renders a Deployment with the same contract: values for
the server URL, an existing Secret (or a token value for tests), a persistent volume claim, resources and the `readOnly`
policy. `values.schema.json` rejects malformed values at install time.

## Remote update

### Opt-in and trust

- The capability `updater` must be allowed by the local policy and is off by default. The server refuses the command while
  the capability is not effective on the node.
- The `selfUpdate` command carries `{ channel?, version? }`. It never carries a URL. The release origin and the Ed25519 public
  key are compile time configuration of the agent (`NODESTATS_UPDATE_ORIGIN`, `NODESTATS_UPDATE_PUBLIC_KEY`).
- Channels select the feed `nodestats-updates-v1-<channel>.json`, `stable` selects `nodestats-updates-v1.json`.
- Plain HTTP is accepted for the release origin only when it points at the loopback interface, which makes local test feeds
  possible. Every other origin must use HTTPS.

### Job stages

1. **Prepare.** Fetch the signed feed, verify the signature, select the release (the newest one, or the exact `version`),
   download the binary of this platform and check length and SHA-256. A failure here changes nothing.
2. **Stop and swap.** The update job record and the staged binary become visible together in the private update store
   (`updates-v1/`; on Windows `%LOCALAPPDATA%\NodeStats\updates-v1`). The installed binary is never overwritten: it is the
   rollback anchor.
3. **Restart.** The agent leaves with exit code 75 (or the service manager restarts it) and the supervisor starts it again.
   The bootstrap of the installed binary starts the staged one with `--skip-update` and writes the `startup-pending` marker.
4. **Startup check.** The staged binary clears the marker once it is ready to upload. A start that finds the marker still set
   for its candidate treats the candidate as broken and continues with the installed binary.
5. **Result.** `update-job.json` keeps the outcome across restarts until it was reported.

### Outcomes and failure codes

| Outcome       | Command result | Failure code (`error.code`)                                                                                                                                                    |
| ------------- | -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `succeeded`   | `succeeded`    | none                                                                                                                                                                           |
| `rolledBack`  | `failed`       | `updateRolledBack`                                                                                                                                                             |
| `failed`      | `failed`       | `updateFeedUnavailable`, `updateSignatureInvalid`, `updateVersionUnavailable`, `updateHashMismatch`, `updateDownloadInterrupted`, `updateSwapFailed`, `updateInvalidArguments` |
| `unsupported` | `unavailable`  | `updateUnsupported` (containers, desktop app, unmanaged or elevated processes)                                                                                                 |
| not applied   | `unavailable`  | `updateAlreadyCurrent`, `updateInProgress`                                                                                                                                     |

The shared result status has no `rolledBack`, so a rollback travels as `failed` with the code `updateRolledBack`. The server
maps the stored command back into the outcome an account sees:

`GET /api/monitor/nodes/{id}/update` returns `{ job }` with `commandId`, `outcome` (`pending`, `succeeded`, `rolledBack`,
`failed`, `unsupported`), the requested `channel` and `version` when the command named them, the agent's `code` and `reason`,
`requestedAt` and `finishedAt`, or `{ job: null }` when the node never updated. The agent's own error code wins over the code
the server assigned to an `unavailable` result.

An update is started with the generic command endpoint, `POST /api/monitor/nodes/{id}/commands` with
`{ "kind": "selfUpdate", "args": { "channel": "stable" } }`, which is idempotent per `requestId`.

### Update agent in the dashboard

The node settings (`Manage node`) of a remote node carry an **Agent update** section below the form.

- It is rendered only when the node reports a current or stale capability view whose `updater` capability is usable. Nodes
  without a capability report, agents with the capability off, the desktop app and container agents never show it.
- A read-only host, a stale report or an agent that is not connected over the control channel shows the action disabled with the
  reason.
- It shows the installed agent version and two optional fields, the channel (`stable`, `beta`, ...) and an exact version
  (`1.2.3`). Both are validated like the command arguments, and there is no field for an address.
- **Update agent** asks for a confirmation that explains the restart and the automatic rollback, then sends `selfUpdate`.
- While the job is pending the section reads `GET .../control` and `GET .../update` every three seconds. The final status is
  one of `Updated`, `Rolled back` (with the reason the agent gave), `Update failed` (with the failure reason) and
  `Not supported on this host`, together with what was requested and when.

### Not covered by the update job

| Environment                    | Behavior                                                                         |
| ------------------------------ | -------------------------------------------------------------------------------- |
| Container (Docker, Kubernetes) | `unsupported`: update by redeploying the image                                   |
| Desktop app                    | `unsupported`: the Electron updater owns updates                                 |
| Process that is not a service  | `unsupported`: nothing restarts it                                               |
| Elevated Unix process          | `unsupported`: a user writable update store must never feed a privileged process |

### Agent integration contract

The job lives in `client/src/update/job.rs`. The control channel command executor calls:

- `Environment::for_build(state, unsupported_reason(managed, desktop))` to describe the installation.
- `execute(&environment, access, command_id, &args) -> Execution`. `Execution::Finished(result)` is reported at once.
  `Execution::RestartRequired` means the update is staged: persist the command id in `hello.resume.inflight`, call
  `exit_for_restart()` and let the supervisor restart the process.
- After the restart, `unreported(directory)` returns the settled job. Send its result, list the id in
  `hello.resume.unconfirmed` until `stored` arrives, then call `mark_reported(directory, command_id)`.

The server gives a `selfUpdate` command 15 minutes after delivery. A result that arrives after a timeout still replaces it.

`nodestats update` runs the same job from a terminal, `nodestats update --status` prints the outcome of the latest job.

## Verification

`infrastructure/sign-test-feed.mjs` signs a local feed with a throw away key for tests:

```
node infrastructure/sign-test-feed.mjs --out www/downloads --version 0.3.1 --key-file test-key.pem --artifact linux-arm64=./nodestats
```

Build the agent with `NODESTATS_UPDATE_PUBLIC_KEY` set to the printed public key and `NODESTATS_UPDATE_ORIGIN` set to a
loopback URL that serves `www/`, then run `nodestats update`. The checks that cover this document:

- `backend/test/enrollment.test.mjs`, `backend/test/update-job.test.mjs`, `backend/test/integration/enrollment.mjs` (parallel
  redemption on native PostgreSQL) and `backend/test/integration/update-job.mjs`.
- `frontend/test/enrollment-install-command.test.mjs` (hostile quoting round trips).
- `client/src/enroll/tests.rs` and `client/src/update/job/tests.rs` (a fake server fails every stage).
- `infrastructure/helm-chart.test.mjs`, `infrastructure/agent-compose.test.mjs`, `infrastructure/sign-test-feed.test.mjs`.
