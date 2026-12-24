# Cleanup wizard

This document specifies the cleanup wizard (section 4.4): a user frees disk space on a host by selecting unused container
and cluster objects one by one, looking at a dry run, approving it and reading what happened to every single object. The
wire contract lives in `shared/src/monitor-cleanup.ts`, the backend in `backend/src/monitor/cleanup/`, the tables are part of
migration `0019_benchmark_cleanup` and the UI in `frontend/src/components/monitor/cleanup/`. The agent implements the
`cleanupInventory` section and the `cleanup` command below; the control channel that carries it is specified in
`docs/spec/control-protocol.md`.

## Principles

- **Never "prune all".** Objects are selected one by one. There is no route, button or command argument that removes a kind
  of object as a whole, and an id that is not an inventory object id is refused by the schema.
- **Dry run first, then one approval.** A dry run changes nothing. Only the explicit approval of a successful, fresh dry run
  creates the one job that removes objects.
- **The user approves what they saw.** The inventory is read again at the approval. A selection that moved is refused with the
  list of changes, the wizard shows them and the user selects again.
- **The agent decides last.** The agent validates every item again right before it acts (still there, same runtime object, not
  in use, supported) and reports a result per item.
- **Capability gated, default off.** The effective `cleanup` capability of the node gates both the dry run and the removal. A
  refusal carries the exact reason from the capability gate and stores nothing.
- **System logs are never deleted here.** Log files are rotated by their provider (`logrotate`, `journald`, the container log
  driver). The inventory lists them read-only, the server refuses them, and no path ever travels from the browser to the
  agent: items are opaque ids resolved against the stored inventory.

## Limits

| Limit                                         | Value  | Constant                          |
| --------------------------------------------- | ------ | --------------------------------- |
| Items in one job                              | 64     | `CLEANUP_MAX_ITEMS_PER_JOB`       |
| Attempts per item (first run and retries)     | 3      | `CLEANUP_MAX_ATTEMPTS`            |
| Time a successful dry run may be approved     | 15 min | `CLEANUP_APPROVAL_WINDOW_MS`      |
| Age after which the inventory counts as stale | 1 h    | `CLEANUP_INVENTORY_STALE_MS`      |
| Jobs kept per node                            | 50     | `CLEANUP_JOBS_PER_NODE`           |
| Resources of one inventory                    | 300    | `CLEANUP_INVENTORY_MAX_RESOURCES` |
| Time the agent gets for one job               | 5 min  | `CLEANUP_EXECUTION_TIMEOUT_MS`    |
| Active jobs per node                          | 1      | `CLEANUP_IN_PROGRESS` (409)       |

## Inventory

The agent publishes the `cleanupInventory` sample section:

```json
{
    "version": 1,
    "engines": { "docker": "available", "kubernetes": "denied" },
    "systemLog": "available",
    "complete": true,
    "summary": [{ "kind": "image", "count": 12, "inUseCount": 9, "reclaimableBytes": 2147483648 }],
    "resources": [
        {
            "id": "docker/local/_/image/registry.example.com_app_web:1.4",
            "kind": "image",
            "engine": "docker",
            "name": "registry.example.com/app/web:1.4",
            "instance": "sha256:0f3a9c",
            "estimatedBytes": 1073741824,
            "inUse": false,
            "executable": true
        }
    ]
}
```

- `id` is `engine/cluster/namespace/kind/name` with `engine` one of `docker`, `kubernetes`, `system` and `kind` one of `image`,
  `danglingLayer`, `volume`, `buildCache`, `stoppedContainer`, `unusedClaim`, `finishedPod`, `systemLog`. The agent shortens a
  segment to 96 characters and replaces every `/` and control character with `_`, so an id can be split and is never a path. A
  local Docker object has the cluster `local` and the namespace placeholder `_`, the journal is `system/local/_/systemLog/journald`.
  A stopped container is `docker/local/<compose project or _>/stoppedContainer/<name>`; the workload id of the same container
  uses the kind `container` and is a different id (agents before section version 2 sent the workload id, which the server dropped,
  so their stopped containers never appeared). The server accepts exactly this shape and refuses everything else.
- `instance` is the runtime identity of the object (image digest, volume creation id, container id). A recreated object keeps its
  `id` and gets a new `instance`, which is how a swap between selection and approval is noticed.
- `inUse` is the agent's view at collection time. `executable` is `false` for objects the agent lists but would not remove.
- `summary` covers every candidate, `resources` at most 300 of them. A resource that does not parse is dropped, the rest of the
  section is kept. `complete` is `false` when the collection was cut short.
- An access value is `available`, `unavailable`, `denied`, `unsupported` or `unknown` and is shown per engine, so a host without
  Kubernetes access never looks like a host with nothing to clean.

The server keeps the newest inventory per node. A section that is not current (stale, denied, unsupported) never clears it. The
inventory is `unknown` when the node never reported one, `stale` after one hour (listed, but no object can be selected) and
`available` otherwise. Its `revision` is a hash of the object ids, their instances, their use flag and whether they are executable; sizes are left out, so a
growing build cache does not look like a change.

## Assessment

Every resource of the inventory carries an `assessment` (`CleanupResourceViewSchema`). It is `null` only from a server older than
the assessment. The rules are one table in `shared/src/cleanup-assessment.ts` (`assessCleanupInventory`, `CLEANUP_RULESET = 1`).
The server attaches it in `backend/src/monitor/cleanup/cleanup-inventory.ts`, and the desktop computes the same assessment in
`frontend/src/components/monitor/cleanup/cleanup-local.ts`, so the local machine needs no server. The reasoning and the worked
examples are in [`smart-cleanup.md`](../plans/smart-cleanup.md).

- **Inputs.** The resources with their `facts` (section version 2), and the `projects` and `repositories` lists. A version 1
  section has none of them. An object without facts gets `noEvidence`, which is `medium`, so an old agent is rated conservatively.
- **Levels.** `safe`, `low`, `medium`, `high` and `protected`. The baseline comes from what removal costs (the recoverability).
  Raising rules set a floor, and the highest floor wins. Lowering rules move the level down one step at most, and only when no
  raising rule fired and the recoverability is known. A volume is never below `medium`.
- **Reasons.** Strongest first: protection, raising, lowering, then the baseline. Each text is at most 200 characters. A name
  based reason has the strength `hint` and reads as a guess ("Tag name suggests…"). A fact has the strength `fact`.
- **Recommended.** `safe` or `low`, selectable and not protected. "Select recommended" ticks only those.
- **Protection.** Objects can be protected by an exact user pin (`item`), a pattern rule (`imageRepository`: every image of
  `<repository>`, or `composeProjectVolume`: every volume of project `<project>`), or the label `nodestats.cleanup=keep`.
  Protected objects are `protected`, not selectable and never recommended. Their `blockedReason` is `"Pinned by user"`,
  `"Protected by pattern: every image of <repository>"`, `"Protected by pattern: every volume of project <project>"`, or
  `"Protected by the label nodestats.cleanup=keep"`. Protection is checked at dry run, approval and retry on the server
  (returning `409 Conflict` with `{ code: 'PROTECTED', message, protectedIds, items }`), in the desktop shell (`local-cleanup.cjs`)
  on both dry run and execution, and directly in the agent right before removing any Docker image, container or volume
  (failing closed if the label cannot be verified, non-retryable).
- **Stale inventory.** The assessment is kept, but nothing in a stale inventory is selectable or recommended.
- **Bundles (phase 5).** Each stopped container that exclusively holds one or more `inUse` images or volumes
  (`usedByRunning === 0`, non-empty `usedBy`, every holder in `usedBy` is an executable `stoppedContainer` in the inventory)
  is grouped into a `CleanupBundle` (`bundleId`, `containerId`, `containerName`, `memberIds`, `reclaimableBytes`, `level` =
  highest risk level among its members). Single-container bundles attach `bundleId` to the container and each exclusive
  member's `assessment`; multi-holder objects stay unbundled (`bundleId: null`) but are still allowed when every holder in
  `usedBy` is included in the same selection. D1 protections (pins, patterns, `nodestats.cleanup=keep`) always win: a
  protected member or a member held by a protected stopped container cannot be selected.
    - _Capability gate._ Agents that support dependency-ordered execution advertise `cleanupBundles.v1` in `hello.features`
      (`CLEANUP_BUNDLES_FEATURE`). The server exposes `bundlesSupported: boolean` and `bundles: CleanupBundle[]` on
      `CleanupInventoryView`. On older agents without `cleanupBundles.v1`, `inUse` objects remain non-selectable and the UI
      explains that updating the agent enables bundled removal. The desktop local transport always sets `bundlesSupported: true`.
    - _Execution & dry-run order._ The server, local transport and agent sort items by dependency:
      **stopped containers → images (and dangling layers) → volumes → build cache**, preserving relative order within each kind.
      In a dry run, the agent simulates release of stopped containers that pass probing as `wouldRemove` (still checking
      `nodestats.cleanup=keep` on simulated members). In a real run, every item is probed live against Docker with no
      simulation: if removing the stopped container fails or is protected, dependent images and volumes report `skippedInUse`
      and stay intact.
- **Learning from history (phase 6).**
    - _Last seen running._ Running/in-use objects observed in `cleanupInventory` (`repositories.runningTags`, `inUse`/`usedByRunning`)
      and `workloadInventory` are recorded per node (`monitor_cleanup_observation` on the server, `cleanup_observations` in
      `local-history.sqlite`). A run within `CLEANUP_LAST_RUN_RECENT_MS` (7 d) raises with `recentlyRan` (`stillNeeded: 'likely'`,
      floor `medium`, e.g. `"Image x last ran here 3 days ago"`). No run within 7 d (or never observed across at least 7 d of kept
      history) lowers with `notRunRecently` (`stillNeeded: 'unlikely'`, respecting the one-step cap and the volume `medium` floor).
    - _Regret signal._ When an image (`repository:tag`) or volume (name) removed by a succeeded/partial `execute` job reappears in
      inventory within `CLEANUP_REGRET_WINDOW_MS` (48 h), it is recorded in `monitor_cleanup_regret` / `cleanup_regrets`. Objects
      recreated by the same compose project within `CLEANUP_REGRET_COMPOSE_GRACE_MS` (5 min) are treated as normal compose restarts
      and ignored. Matching objects fire `regretted` (`floor: 'medium'`, `stillNeeded: 'likely'`, `recommended: false`, reason
      `"You restored <name> after the last cleanup"`).
    - _Pin suggestions ("Your choices")._ Unticking an object after clicking "Select recommended" increments its count per account
      and node (`monitor_cleanup_choice` / `cleanup_choices`). Once unticked `CLEANUP_UNTICK_SUGGESTION_THRESHOLD` (3) times and not
      dismissed or already protected, the wizard surfaces `"You unticked <name> 3 times — Keep it?"` with one-click pin (reusing
      D1's protection flow) and dismiss.
- **Revision.** The assessment and the facts are not part of the inventory `revision`. A rule change never invalidates a dry run.
- **Thresholds.** `CLEANUP_RECENT_MS` (24 h), `CLEANUP_EXPERIMENT_MS` (7 d, for experiment tags and one-off containers),
  `CLEANUP_CRASH_WINDOW_MS` (7 d), `CLEANUP_CACHE_STALE_MS` (14 d), `CLEANUP_CACHE_NEW_MS` (3 d), `CLEANUP_ORPHAN_MS` (30 d) and
  `CLEANUP_ONE_OFF_MAX_WRITABLE_BYTES` (1 MiB).
- **Database words.** `databaseVolume` matches whole words of the volume name, its compose labels and its container image
  (split at every character that is not a letter or digit): `postgres`, `mysql`, `redis`, `db`, `pgdata`, words ending in `db`
  and the like. A plain `data` does not count, so `virus-scanner-data` is not a database.
- **Not in ruleset 1.** The `pullable` lowering rule of the plan needs facts the agent does not send (a public registry and
  "not a base of a local image"). The rule is not evaluated, so a repullable image stays `low`.
- **Storage.** `monitor_cleanup_inventory` keeps `projects` and `repositories` (migration `0022_cleanup_inventory_facts`). Both are
  `null` for an inventory of a version 1 agent.

## Job lifecycle

| Status      | Meaning                                                                              |
| ----------- | ------------------------------------------------------------------------------------ |
| `queued`    | Stored and handed to the control channel.                                            |
| `running`   | The agent acknowledged or started the command.                                       |
| `succeeded` | No item is failed or cancelled: every item is done, would be removed or was skipped. |
| `partial`   | Some items are done or skipped, some are failed.                                     |
| `failed`    | Every item failed, or the job itself failed (`failure.code`).                        |
| `expired`   | The command expired before the agent picked it up.                                   |
| `cancelled` | The command was cancelled before delivery.                                           |

The status of a finished job is derived from the totals of its items (`cleanupStatusFromTotals`), never reported by the agent.

Item statuses: `pending`, `removed` (shown as "done"), `wouldRemove` (dry run), `skippedInUse` ("skipped: in use"),
`skippedMissing` ("skipped: no longer present"), `unsupported` ("skipped: not supported"), `failed` ("failed: reason") and `cancelled`. An item the agent leaves out
of its outcome is `failed` with the reason "The agent reported no result for this item" and is retryable. `reclaimedBytes` is what
the agent measured, `estimatedBytes` what the inventory promised; they are never mixed.

`reclaimedExact` says how far the `reclaimedBytes` of an item can be trusted. It is `true` only for a removed item whose typed
result carries a `reclaimedBytes` the agent measured; the server sets it and ignores what an agent sends. It is `false` for a figure
that is the share of a text report (the agent states the bytes for the whole job and the server splits them), for an item that was
not removed and for a removed item the agent could not measure (`reclaimedBytes` is then `null`, never an estimate). The UI shows an
exact figure without a prefix and every other figure with `~` in front. The `totals` of a job add up the figures of the removed items
and `reclaimedUnmeasured` counts the removed items without one: while it is above 0 the total is a lower bound and the UI says "at
least" (and never states a total it cannot stand behind as exact).

An unknown outcome (`timeout`, `agentRestarted`) fails the job with that code. The control channel accepts one late result for a
timed out command, and the late outcome corrects the job. Any other failure is final. The attempts of an item are counted by the
server (the agent does not know them), and an item that failed for a reason a retry cannot change (`notSupported`,
`invalidArguments`, an outcome that did not parse) is not retryable.

### Flow

1. **Select.** The user selects objects in the inventory. Objects that are in use, read-only or system logs cannot be selected and
   show why.
2. **Dry run.** `POST .../cleanup/dry-runs` stores a job in mode `dryRun` and queues a `cleanup` command with `dryRun: true`. The
   server refuses the request when a selected object is missing, was recreated, is now in use or cannot be selected
   (`INVENTORY_CHANGED` with the changes), when no inventory exists (`INVENTORY_UNKNOWN`) or when it is stale (`INVENTORY_STALE`).
3. **Review.** The wizard shows what would be removed with the estimated size, and what would be skipped and why.
4. **Approve.** `POST .../cleanup/approvals` names the dry run. The server checks that it succeeded (`DRY_RUN_NOT_READY`), is at
   most 15 minutes old (`DRY_RUN_EXPIRED`), has something to remove (`NOTHING_TO_REMOVE`) and compares the items to the current
   inventory. The changes are refused with `INVENTORY_CHANGED`. Otherwise **exactly one** job in mode `execute` is created for the
   items the dry run would remove. A second approval of the same dry run returns the job of the first one (unique `(node, dryRun)`).
5. **Result.** The wizard polls the job and shows the result of every item. A job with failed items is `partial` (or `failed`).
6. **Retry.** `POST .../cleanup/jobs/:jobId/retry` creates a new job for the failed items worth a retry only (`retryable` and fewer
   than 3 attempts). Items that were done or skipped are not touched again. The results of the retry are carried back to the
   source job, so one row of the history shows the final state of every item (`retryJobIds` lists the attempts).
   `NOT_RETRYABLE` and `NOTHING_TO_RETRY` refuse a retry that makes no sense.

Every start takes a lock of the node, so two requests cannot create two active jobs (`CLEANUP_IN_PROGRESS`). Repeating a job id
returns the stored job and queues nothing.

## API

All routes are account scoped. A node or job of another account is `404`.

| Route                                                                   | Purpose                                                                                            |
| ----------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| `GET  /api/monitor/nodes/:id/cleanup/inventory`                         | The inventory with `selectable`, `blockedReason`, `assessment`, `bundlesSupported`, and `bundles`. |
| `GET  /api/monitor/nodes/:id/cleanup/protections`                       | Explicit object pins and pattern protections configured for the node.                              |
| `POST /api/monitor/nodes/:id/cleanup/protections`                       | Body `{ kind, value, label? }`. `201` with the stored protection.                                  |
| `DELETE /api/monitor/nodes/:id/cleanup/protections/:protectionId`       | Removes one protection rule (`204`).                                                               |
| `GET  /api/monitor/nodes/:id/cleanup/suggestions`                       | Active pin suggestions (unticked 3+ times, not dismissed or protected).                            |
| `POST /api/monitor/nodes/:id/cleanup/choices/untick`                    | Body `{ kind, value, label? }`. Records an untick after "Select recommended".                      |
| `POST /api/monitor/nodes/:id/cleanup/suggestions/:suggestionId/dismiss` | Dismisses one pin suggestion (`204`).                                                              |
| `GET  /api/monitor/nodes/:id/cleanup/jobs`                              | Jobs of the node, newest first, with every item.                                                   |
| `GET  /api/monitor/nodes/:id/cleanup/jobs/:jobId`                       | One job.                                                                                           |
| `POST /api/monitor/nodes/:id/cleanup/dry-runs`                          | Body `{ jobId?, items: [{ id, instance }] }`. `202` with the job.                                  |
| `POST /api/monitor/nodes/:id/cleanup/approvals`                         | Body `{ jobId?, dryRunId }`. `202` with the job.                                                   |
| `POST /api/monitor/nodes/:id/cleanup/jobs/:jobId/retry`                 | Body `{ jobId? }`. `202` with the new job.                                                         |

A job carries `canApprove` (a successful dry run inside its window with something to remove and no active job), `approvableUntil`,
`canRetry`, `retryOf`, `approvedJobId`, `retryJobIds`, the `totals` and the `items`. Refusals are `403` and `409` capability codes,
`409` with the codes above, `404`, and `400` for a body that does not match the schema (an unknown key, a duplicate item, more
than 64 items, an id that is not an inventory object id).

## Agent contract

The agent side is specified in `docs/spec/sections/workloads.md` (`cleanupInventory`) and implemented in `client/src/cleanup/`
(`cleanup::job::execute` and `retry` are its authorized entries for the control channel). The wire shape of the section is
`CleanupInventorySectionSchema` of `shared/src/sections/workloads.ts`; the server reads it through the stricter
`CleanupInventoryPayloadSchema`, which drops a resource that does not parse.

The command `cleanup` carries `{ dryRun, items: [{ id, kind, name, instance }] }` and nothing else (the agent refuses unknown
keys) and is only queued by the endpoints above. The job is found again by the request key of the command, which is the job id.
The agent:

- authorizes the `cleanup` capability **and**, when the job contains Docker objects, the `dockerControl` capability and the
  reachability of the Docker daemon at the moment of execution, and refuses the whole job otherwise (result `denied`). The dry run
  needs the same grants. The server checks both capabilities before it queues anything, so a missing grant is a `403` with the
  reason of the capability gate ("Removing Docker objects also needs container engine control: …") and no job is stored;
- accepts at most 200 items (the server sends at most 64) and refuses a duplicate id;
- probes every item again right before acting: the object exists, its runtime identity equals `instance`, it is not in use;
  otherwise the item is `skippedMissing` or `skippedInUse` and is never removed;
- with `dryRun: true` removes nothing and reports `wouldRemove` with `estimatedBytes` for items that pass the checks;
- removes exactly the selected object with exact-target commands, without a shell and without `--force` (a build cache record with
  `docker builder prune --force --filter id=<one id>`); a failure of one item never stops the others;
- lists Kubernetes claims and finished pods and the system log read-only (`executable: false`) and reports them `unsupported` if a
  job names them anyway; it never touches system logs, never accepts a path and never runs a shell;
- reports one result per item as typed `output.cleanup` and as text (below); the server counts the attempts and stops after 3 per item;
- delivers the `cleanupInventory` section on change and at the latest every 15 minutes, sorted so the reclaimable objects come first.
  `estimatedBytes` is an estimate (Docker reports decimal human sizes); `reclaimedBytes` of a removed item is measured: Docker's
  own total for a build cache prune, otherwise the size Docker listed right before the removal, counted only when a fresh listing
  right after it no longer holds the object (an image that only lost one of several tags reports `0`, and the field is left out
  when the listing cannot be read).

The result carries the report as text in `output.logs` (the agent keeps the last 12 000 characters), in three shapes the server
reads with `cleanup-report.ts`:

- **`succeeded`**: one line per item, `<label>: <id>` with an optional `(<message>)`, and a last line of counts under the heading
  `Dry run` or `Cleanup`:

    ```text
    removed: docker/local/_/image/registry.example.com_app_web:1.4
    skipped, in use: docker/local/_/volume/build_cache (Mounted by a container)
    Cleanup: 1 removed (1073741824 bytes reclaimed), 0 would be removed, 1 skipped in use, 0 skipped missing, 0 unsupported, 0 failed, 0 cancelled
    ```

    The labels are `removed`, `would remove`, `skipped, in use`, `skipped, missing`, `unsupported`, `failed` and `cancelled`.

- **`failed` / `cleanupFailed`** (some item failed): the message is the counts line, `. ` and the first three failed items
  (`failed: <id> (<message>)`) joined by `; `. The listed items get their reason. The other items are placed only when the counts
  leave exactly one possible status for all of them (for example `1 removed, 1 failed` with one failed item listed), otherwise
  they are not reported and settle as "The agent reported no result for this item", which a retry runs again harmlessly (an
  object that is already gone is `skipped, missing`).
- **`unavailable` / `notSupported`** (items the machine cannot clean up): the same, listing `unsupported` items. A message without
  counts fails the whole job with the reason of the agent.

The text is only matched against the ids of the job: a line for an object the job did not name is ignored, a report of the other
kind (`Cleanup` for a dry run) or without the counts line is not a report and fails the job with `invalidOutcome`. The agent states
the reclaimed bytes for the whole job, so the server splits them over the removed items in proportion to their estimated sizes
(the sum is exact, a single removed item gets all of it).

The agent of this repository sends the typed `output.cleanup` with every result of a job that ran (also `failed` and
`unavailable` ones, at most 64 items, item messages shortened first when the frame is too large) and keeps the text above as the
fallback. The typed outcome (`CleanupOutcomeSchema`: `{ dryRun, results: [{ id, status, attempts?, retryable?, estimatedBytes?,
reclaimedBytes?, message? }] }`) wins over the text when it parses; a result for an id that is not in the job is ignored and an
outcome whose `dryRun` does not match the job is ignored. Docker rounds the figures it reports to four significant digits, and an
image that only lost one of several tags frees `0` bytes: both are shown as they are measured.

A command that succeeds without an applicable report fails the job with `invalidOutcome`. The reasons shown for whole-job failures
are `commandExpired`, `dispatchLost`, `policyDenied`, `targetUnavailable`, `agentError`, `invalidOutcome`, `capabilityRevoked`,
`cancelledByUser`, `timeout` and `agentRestarted`. The engine codes of the agent (`engineUnavailable`, `engineUnknown`,
`engineDenied`) arrive as `targetUnavailable` or `policyDenied` with the message of the agent.

## Database

| Table                         | Holds                                                                                                                                          |
| ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `monitor_cleanup_inventory`   | The newest inventory of a node (primary key `node_id`): revision, access states, summary, objects.                                             |
| `monitor_cleanup_job`         | Jobs (primary key `(node_id, id)`): mode, status, `retry_of`, `dry_run_id`, the inventory revision.                                            |
| `monitor_cleanup_item`        | The items of a job with status, attempts, `retryable`, estimated and reclaimed bytes (`reclaimed_exact` marks a measured figure), message.     |
| `monitor_cleanup_protection`  | Explicit object pins (`item`) and pattern pins (`imageRepository`, `composeProjectVolume`) per account and node (`0024_cleanup_protection`).   |
| `monitor_cleanup_observation` | Compact last-seen-running timestamps per node and object key (`0026_cleanup_history`).                                                         |
| `monitor_cleanup_regret`      | Objects (`image`, `volume`) that reappeared within 48 h after cleanup, excluding 5 min same-project compose restarts (`0026_cleanup_history`). |
| `monitor_cleanup_choice`      | Per-account untick counts and dismissed flags for "Your choices" pin suggestions (`0026_cleanup_history`).                                     |

A partial unique index on `(node_id, dry_run_id)` is what makes an approval create one job. All three tables are deleted with the
node. A settlement pass (every 2 s) settles jobs from the state of their commands, so an expired, lost or timed out job never stays
`queued` or `running`.

## UI

The wizard `frontend/src/components/monitor/cleanup/CleanupWizard.tsx` is a registered panel of the node detail
(`cleanup-panel.ts`, one line in `sections/panels.ts`; see [`frontend-panels.md`](frontend-panels.md)). It reads the
`cleanupInventory` section, so it is drawn once the host has reported that section, and a host with an older agent does not show
it. It sets `requiresServer` and `localTransport`: a server node is cleaned through the server, and the local desktop machine through
the desktop shell (see [Local transport](#local-transport)), also while the app is signed in. A panel that sets `requiresServer`
without `localTransport`, like the benchmark panel, shows "Requires a connected server and a paired agent." on the local machine.
It sets no `requiresCapability`, so the inventory stays readable and the
dry run button explains why it is disabled. It follows the confirmation patterns of `WorkloadControls.tsx`:

- the inventory with the summary, the access state of every engine, an explanation for every object that cannot be selected, and a
  notice when the inventory is unknown, stale or incomplete. The view **By risk** (default) lists recommended objects first, then
  by level and size; **By kind** groups as before. Every row shows its level in words (`CleanupRiskBadge.tsx`), the main reason,
  and behind an expander the other reasons, with name based hints marked as such, and the three dimensions
  (`CleanupRiskDetails.tsx`). A summary bar shows the reclaimable bytes per level (`CleanupRiskSummary.tsx`). Without an
  assessment (an older server) no level is shown and the wizard behaves as before;
- smart selection (`CleanupSmartSelect.tsx`, rules in `cleanup-risk.ts`): **Select safe**, **Select recommended** and **Free up a
  target** (lowest level first, most bytes first within a level). They only tick boxes, never tick `medium`, `high` or
  `protected`, respect the limit of 64 items per job and say when the target needs riskier objects or more remain;
- the selection with a count and an estimated size, and a button that starts the dry run (disabled with an explanation when the
  host does not allow cleanup, is not connected, runs an agent without support or has not reported yet);
- the dry run result grouped by level, the changes found since the selection (a banner with every object that moved) and the
  approval dialog that states how many objects are removed and that this cannot be undone. A selection with `high` objects lists
  them with their reasons and needs one checkbox per object before it can be approved; `medium` objects get a summary line. The
  desktop native confirmation gets the same warnings: the renderer passes the levels and reasons as an optional third argument,
  which the main process treats as untrusted display text (only ids of the approved dry run, known levels, at most 3 reasons of
  200 characters, at most 64 entries). They can only add warnings, never remove an object from the list or skip the
  confirmation. The desktop shell refuses an object labelled `nodestats.cleanup=keep` like the server does;
- the job with the result of every item and a retry button for the failed items; the history of earlier jobs.

The wizard reads the inventory and the jobs every 2 s while a job is active (and for 30 s after it finished, because the agent
publishes the new inventory a little later) and every 10 s otherwise, only while the workspace is visible.

## Local transport

The desktop app cleans the machine it runs on without a server. The wizard is the same: `cleanup-client.ts` picks a
`CleanupTransport` (`cleanup-transport.ts`), the server one for a node of the server and `cleanup-local.ts` for the local machine.
The local transport is the default for the local machine even when the app is signed in and the machine is also a paired node,
because it is more direct and does not depend on the server (`localTransport` in the panel definition keeps the panel on the
local scope; `readsPairedHost` ignores such a panel).

- **Collector.** `nodestats desktop-local` reads one more line command on stdin,
  `{"type":"cleanup","id":"<uuid>","dryRun":true,"items":[{"id","kind","name","instance"}]}`. It runs the same
  `control/executors/cleanup.rs` `Cleanup` executor with `DockerCleaner` behind the same gate as the control channel: the
  `cleanup` and `dockerControl` capabilities, `read_only`, the engine probe and the check of every object right before it is removed
  (a recreated or used object is skipped and reported per item). The job runs on a background thread like a workload action, at
  most one at a time. The answer is one line `{"id","status","output":{"cleanup":CleanupReport},"failure"}` with the same
  `CleanupReport` the control channel sends; a command that arrives while a job runs is answered `unavailable` with the code
  `cleanupRunning`.
- **Desktop shell.** `local-collector.cjs` sends it with a five minute timeout (`CLEANUP_EXECUTION_TIMEOUT_MS`) and allows one
  cleanup at a time. `local-cleanup.cjs` owns the rules of the shell:
    - the selection (`{id, instance}` per object, at most 64) is resolved against the `cleanupInventory` section of the collector, the
      way the server resolves it; an object that is missing, recreated, in use or not selectable is answered as `changed` and nothing runs;
    - `desktop:local-cleanup-dry-run` runs the dry run and keeps it as the one approvable dry run; the approval window is 15 minutes;
    - `desktop:local-cleanup-execute` runs only when the dry run is the last successful one, within the window, not yet approved, and
      the objects it names are exactly the ones the dry run would remove; the main process then asks in a native dialog that lists
      the objects and the estimated size, and removes nothing unless the user confirms;
    - `desktop:local-cleanup-jobs` lists the jobs, the running one first.
    - `desktop:local-cleanup-protections`, `desktop:local-cleanup-add-protection` and `desktop:local-cleanup-remove-protection`
      manage local pins and patterns persisted in `cleanup_protections` in `local-history.sqlite`. Both dry run and execute
      enforce them (plus the `nodestats.cleanup=keep` label), returning `status: 'protected'` with `code: 'PROTECTED'`.
    - `desktop:local-cleanup-history`, `desktop:local-cleanup-suggestions`, `desktop:local-cleanup-record-untick` and
      `desktop:local-cleanup-dismiss-suggestion` read and manage local last-seen-running observations, regret signals and "Your
      choices" pin suggestions persisted in `cleanup_observations`, `cleanup_regrets` and `cleanup_choices` in
      `local-history.sqlite`. All ten channels call `authorize(event)`.
- **History.** The jobs are kept in the `cleanup_jobs` table of the local history database, at most 50 (`CLEANUP_JOBS_PER_NODE`),
  the oldest dropped first.
- **Retry.** A retry on the local machine runs a new dry run of the failed items that are worth another attempt, so every removal has
  its own approval and its own native confirmation.
- **Gate.** The local machine has no control channel, so the controls are enabled unless the capability view derived from the
  `capabilities` section of the collector denies the cleanup; the collector refuses and explains what it does not allow.

## Process selector

`frontend/src/components/monitor/process-watch/` holds the selector of the watched processes of the memory growth rule
(`/monitor/anomaly/watches`, see [`anomaly.md`](anomaly.md)). It is a registered panel (`watched-processes`, group memory) that
reads the `processSample` section, so it appears on a host that shares its tasks. It lists the busiest processes of the latest
sample by name (one row per name, the largest instance, at most 15 rows) with a watch or stop button per row, lists watches whose
name is not in the sample on their own (a missing process is never treated as exited), and shows the account limit of 20 watches
with the reason when it is reached. Watches are per account, and a watch of another host never marks a row. The watches live on the server, so the panel sets `requiresServer`
and the local desktop machine shows "Requires a connected server and a paired agent." instead.

## Tests

- Unit: `shared/test/cleanup-assessment.test.mjs` (the rules, the worked examples as table tests),
  `backend/test/cleanup-inventory.test.mjs` (the view, protection, storage of version 2), `backend/test/cleanup-model.test.mjs`,
  `backend/test/cleanup-lifecycle.test.mjs`, `frontend/test/cleanup-model.test.mjs`,
  `frontend/test/operation-gate.test.mjs`, `frontend/test/cleanup-local.test.mjs`, `frontend/test/benchmark-cleanup-panels.test.mjs`,
  `desktop/test/local-cleanup.test.cjs`, the `control::executors::cleanup` tests of the collector, `frontend/test/process-watch-model.test.mjs`,
  `frontend/test/process-watch-panel.test.mjs`.
- Integration (native PostgreSQL, `ControlTestClient`): `backend/test/integration/cleanup.mjs` covers the dry run, an approval that
  creates one job, a changed inventory, a partial failure with a retry that re-queues only the failed items, an unknown outcome and
  its correction, system logs, capability refusals, the caps and two accounts.
- Browser (Chromium and WebKit, mock backend): selection item by item, dry run, changed inventory, approval, partial failure,
  retry, disabled states and account isolation.
