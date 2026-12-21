# Smart cleanup: risk assessment, recommendations and safe bundles

Status: draft, waiting for the [decisions](#decisions) below.

## Goal

The cleanup wizard (`docs/spec/cleanup.md`) lists unused objects by kind and size and leaves every judgement to the user. On a
real host this is a list of 70 images with names like `rust:1-bookworm`, `nodestats-7fe7ee-backend:before-auth-fix`,
`nodestats-rate-limit-backend:rollback` and `cardy-backend:prior-20261130`. The user has to know what each one is, whether it can
come back and what breaks if it goes.

The wizard should answer these questions for every object:

1. **What happens if I remove it?** Can it be pulled again, rebuilt, or is it gone forever?
2. **How likely is it that I still need it?** Is it a rollback point, the data of a stopped database, a forgotten experiment?
3. **What is the best thing to remove first?** The most space for the least risk.

It answers them with a **risk level, a recommendation and the reasons in plain words**, and it offers a one click selection of
the safe objects. The decision stays with the user, and every rule of the current wizard stays in force.

## Principles

- **Explain, never guess silently.** Every level comes with the facts that produced it ("No container used it in 41 days",
  "Tag name says rollback"). A level without reasons is a bug.
- **Unknown is never safe.** A missing fact can only keep or raise a level, never lower it. An old agent that sends no facts
  gets conservative levels and a note that the assessment is limited.
- **Recoverability first.** The baseline comes from what removal costs if it was a mistake (pull again, rebuild, data lost).
  Weak signals such as names and age only move it within bounds.
- **Suggestions are selections, not actions.** "Select recommended" ticks individual boxes. There is still no prune, the dry run
  and the approval are unchanged, every item is still checked again by the agent right before removal.
- **Deterministic and offline.** The same inventory always gives the same result, on the server, in the browser and in the
  desktop app without a server. No data leaves the host for the assessment.
- **The user overrules.** A protected object is never recommended, and the user can always select a high risk object on purpose.

## What exists today

| Building block       | Where                                                                                       | Notes for this plan                                                                 |
| -------------------- | ------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| Inventory collection | `client/src/cleanup/docker.rs` (`docker system df -v --format json`)                        | Already reads every field below; most are thrown away after parsing                 |
| Resource wire type   | `client/src/cleanup/model.rs`, `shared/src/sections/workloads.ts`                           | `id, kind, engine, name, instance, estimatedBytes, inUse, executable`               |
| Server view          | `backend/src/monitor/cleanup/cleanup-inventory.ts`                                          | Adds `selectable` and `blockedReason`; the assessment is attached at the same place |
| Local transport      | `frontend/src/components/monitor/cleanup/cleanup-local.ts`, `desktop/src/local-cleanup.cjs` | Must compute the same assessment without a server                                   |
| UI                   | `frontend/src/components/monitor/cleanup/CleanupInventory.tsx` and siblings                 | Grouped by kind, sorted by size, "showing 27 of 70"                                 |
| Execution order      | `client/src/cleanup/engine.rs` (items run in the order selected)                            | Needs a dependency order for bundles (phase 5)                                      |
| Job history          | `monitor_cleanup_job`, `monitor_cleanup_item`, local `cleanup_jobs`                         | Source for the regret signal (phase 6)                                              |
| Workload history     | `workloads` sections, host events                                                           | Source for "last seen running" (phase 6)                                            |

Facts that `docker system df -v` already returns and the agent drops today:

| Object     | Fields available                                                                                                             |
| ---------- | ---------------------------------------------------------------------------------------------------------------------------- |
| Image      | `CreatedAt`, `Repository`, `Tag`, `Digest`, `Containers` (counts stopped ones too), `SharedSize`, `Size`, `UniqueSize`       |
| Container  | `State`, `Status` (`Exited (0) 3 weeks ago`), `CreatedAt`, `Image`, `Labels` (compose project and service), `Mounts`, `Size` |
| Volume     | `Labels` (compose project, volume name), `Links`, `Driver`, `Scope`, `Size`                                                  |
| BuildCache | `CacheType`, `CreatedAt`, `LastUsedAt`, `UsageCount`, `Shared`, `InUse`, `Description`                                       |

Running containers are in the same document, so relationships (this image is an older tag of a running one, this volume belongs
to a compose project that is still up) need no extra command. Only restart policy, exit code, finish time and `RepoDigests`
(whether an image can be pulled again) need one bounded, batched `docker inspect` per collection.

## The model

### Three dimensions, one level

Each object is rated on three dimensions, which are shown separately and combined into one level.

| Dimension        | Values                                                                 | Question it answers                         |
| ---------------- | ---------------------------------------------------------------------- | ------------------------------------------- |
| `recoverability` | `regenerable`, `repullable`, `rebuildable`, `irrecoverable`, `unknown` | What does a mistake cost?                   |
| `stillNeeded`    | `unlikely`, `possible`, `likely`, `unknown`                            | Is there evidence it is still part of work? |
| `disruption`     | `none`, `restartCost`, `breaksRollback`, `breaksService`, `unknown`    | What stops working right away?              |

The combined `level`:

| Level       | Meaning                                                  | Default selection                     |
| ----------- | -------------------------------------------------------- | ------------------------------------- |
| `safe`      | Comes back by itself or costs nothing to recreate        | Ticked by "Select safe"               |
| `low`       | Can be pulled or rebuilt, no sign anyone needs it        | Ticked by "Select recommended"        |
| `medium`    | Recoverable with effort, or some sign it is still needed | Never preselected                     |
| `high`      | Data loss or a broken rollback/service is likely         | Never preselected, extra confirmation |
| `protected` | Pinned by the user or by a label                         | Not selectable                        |

### How the level is computed

1. **Baseline from recoverability** (per kind):

    | Kind                                              | Baseline recoverability | Baseline level |
    | ------------------------------------------------- | ----------------------- | -------------- |
    | Build cache record                                | `regenerable`           | `safe`         |
    | Dangling layer                                    | `regenerable`           | `safe`         |
    | Image with a registry digest                      | `repullable`            | `low`          |
    | Image built locally                               | `rebuildable`           | `medium`       |
    | Stopped container, no writes                      | `regenerable`           | `low`          |
    | Stopped container with data in its writable layer | `irrecoverable`         | `medium`       |
    | Volume                                            | `irrecoverable`         | `medium`       |
    | Anything with missing facts                       | `unknown`               | `medium`       |

2. **Raising rules** set a floor. The level is the maximum of the baseline and every floor that fired.
3. **Lowering rules** move the level down **one step at most**, only when no raising rule fired and recoverability is known.
   A volume can never go below `medium` (its data cannot come back), whatever the lowering rules say.
4. **Protection** wins over everything.

Each rule has a stable code, a weight for sorting within a level and a sentence for the UI. Rules are versioned
(`ruleset: 1`), so the UI can say "Assessment rules updated" and tests pin exact outcomes.

### Rules (ruleset 1)

**Raising**

| Code                          | Applies to        | Floor    | Condition                                                                                                                                                       | Reason shown                                                                     |
| ----------------------------- | ----------------- | -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| `volumeOfLiveProject`         | volume            | `high`   | Compose project label, and the project still has containers (running or stopped)                                                                                | Belongs to compose project `shop`, which still has containers                    |
| `databaseVolume`              | volume            | `high`   | Name, labels or the image of its last container match a database (`postgres`, `mysql`, `mariadb`, `mongo`, `redis`, `clickhouse`, `elastic`, `*db*`, `*data*`)  | Looks like database data (last used by `postgres:16-alpine`)                     |
| `stoppedServiceOfLiveProject` | stopped container | `high`   | Compose project still has running containers, or the container has a restart policy other than `no`                                                             | Part of compose project `nodestats-prod`, which is running                       |
| `crashedNotStopped`           | stopped container | `medium` | Exit code not 0 and finished in the last 7 days                                                                                                                 | Exited with an error 2 days ago; its logs go with it                             |
| `rollbackTag`                 | image             | `high`   | Tag matches `rollback`, `backup`, `stable`, `prod`, `production`, `last-known-good`                                                                             | Tag name marks a rollback point                                                  |
| `previousRelease`             | image             | `medium` | Locally built, same repository as a running or newer image, and the newest older tag of it (by `CreatedAt`), or tag matches `prior-*`, `release-*`, `v<semver>` | Previous version of the running `cardy-backend:local`; keeps a rollback possible |
| `imageForStoredData`          | image             | `medium` | A volume classified `databaseVolume` was last used with this image (same repository and major version)                                                          | Volume `pgdata` was written by this version; needed to read or upgrade it        |
| `usedByStoppedOnly`           | image, volume     | `medium` | Only stopped containers use it (today shown as plain "in use")                                                                                                  | Only used by stopped container `x`; see bundle                                   |
| `recentlyCreated`             | any               | `medium` | Created or last used in the last 24 hours                                                                                                                       | Created 3 hours ago                                                              |
| `noEvidence`                  | any               | `medium` | Facts missing (old agent, inspect failed)                                                                                                                       | Not enough information to rate this object                                       |

**Lowering**

| Code              | Applies to         | Condition                                                                                                                  | Reason shown                                                       |
| ----------------- | ------------------ | -------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| `staleCache`      | build cache        | Last used more than 14 days ago, or `UsageCount` 1 and older than 3 days                                                   | Not used by a build in 41 days                                     |
| `supersededBuild` | image (local)      | Same repository has at least two newer tags, one of them in use, and no raising rule fired                                 | Two newer builds of this image exist, `0.4.1` is running           |
| `experimentTag`   | image              | Tag matches `tmp`, `test`, `wip`, `dev`, `debug`, a branch-like name (`feat-*`, `fix-*`, `*-fix`) and is older than 7 days | Tag looks like a temporary build                                   |
| `oneOffContainer` | stopped container  | No compose label, no restart policy, exit code 0, finished more than 7 days ago, writable layer under 1 MiB                | Finished cleanly 3 weeks ago, nothing written                      |
| `orphanedVolume`  | volume             | Anonymous (64 hex name), no labels, no container, older than 30 days                                                       | Anonymous volume no container has used in 30 days (stays `medium`) |
| `orphanedProject` | any compose object | The compose project has no container left at all and its newest object is older than 30 days                               | Project `old-demo` was removed 2 months ago                        |
| `pullable`        | image (registry)   | Public registry digest present and the image is not a base of a local image                                                | Can be pulled again (`docker.io/library/rust`)                     |

Names are weak evidence and are labelled as such in the UI ("Tag name suggests…"), unlike hard facts ("Used by…").

### Worked examples from the current host

How the objects in the screenshot would be rated, assuming the facts shown in brackets:

| Object                                       | Facts (assumed)                                   | Level    | Main reason                                             |
| -------------------------------------------- | ------------------------------------------------- | -------- | ------------------------------------------------------- |
| `rust:1-bookworm` 1.38 GiB                   | Docker Hub digest, no container                   | `low`    | Can be pulled again (download of 1.4 GiB at next build) |
| `nodestats-7fe7ee-backend:chart-performance` | Local build, newer tags exist, one running        | `low`    | Experiment tag, newer build running                     |
| `nodestats-7fe7ee-backend:before-auth-fix`   | Local build, previous to running `auth-fix`       | `medium` | Previous version of the running build                   |
| `nodestats-rate-limit-backend:rollback`      | Local build                                       | `high`   | Tag name marks a rollback point                         |
| `cardy-backend:prior-20261130`               | Local build, `release-20261130` and `local` exist | `medium` | Older release tag; `release-20261130` is newer          |
| `postgres:16-alpine`                         | Pullable, a `postgres` volume last used with it   | `medium` | Needed to read or upgrade volume `cardy_pgdata`         |
| Stopped containers of the local prod stack   | Compose project `nodestats` with restart policy   | `high`   | Part of a compose project with a restart policy         |
| Build cache records unused for weeks         | `LastUsedAt` 41 days ago                          | `safe`   | Not used by a build in 41 days                          |

## Wire changes

### Agent (`cleanupInventory` version 2)

Each resource gets an optional `facts` object. Everything in it is optional, and the server accepts version 1 without it.

```json
{
    "id": "docker/local/_/image/cardy-backend:prior-20261130",
    "kind": "image",
    "facts": {
        "createdAt": "2026-11-30T09:12:00Z",
        "lastUsedAt": null,
        "repository": "cardy-backend",
        "tag": "prior-20261130",
        "pullable": false,
        "composeProject": null,
        "usedBy": [],
        "usedByRunning": 0,
        "restartPolicy": null,
        "exitCode": null,
        "finishedAt": null,
        "writableBytes": null,
        "usageCount": null,
        "labels": { "nodestats.cleanup": null }
    }
}
```

- `usedBy` lists the inventory ids of the containers that hold the object (at most 8), so the server can build the
  relationship graph without another call.
- The section gets one more list, `projects: [{ name, running, stopped }]`, for the compose project rules, and
  `repositories: [{ name, runningTags, newestTag }]` for the release rules. Both are bounded (at most 100 entries).
- Labels are not sent wholesale (they can hold secrets). The agent sends only the compose project and service and the
  `nodestats.cleanup` label.
- The extra `docker inspect` runs once per collection for at most 300 objects, in one call per kind, with the heavy timeout. If it
  fails the facts it would add are left out and `noEvidence` applies; the inventory itself still goes out.

### Assessment (shared)

`shared/src/cleanup-assessment.ts` exports a pure `assessCleanupInventory(inventory, context) -> Map<id, Assessment>`:

```ts
type CleanupAssessment = {
    level: 'safe' | 'low' | 'medium' | 'high' | 'protected'
    recoverability: 'regenerable' | 'repullable' | 'rebuildable' | 'irrecoverable' | 'unknown'
    stillNeeded: 'unlikely' | 'possible' | 'likely' | 'unknown'
    disruption: 'none' | 'restartCost' | 'breaksRollback' | 'breaksService' | 'unknown'
    reasons: {
        code: string
        direction: 'raise' | 'lower' | 'protect' | 'baseline'
        strength: 'fact' | 'hint'
        text: string
    }[]
    recommended: boolean
    bundleId: string | null
    ruleset: number
}
```

`context` carries what only the caller knows: the current time, protections, and (phase 6) workload history and past jobs.
The server attaches the assessment in `cleanup-inventory.ts` next to `selectable`; the local transport calls the same function.
The rules live in one table in that file, so a rule change is one diff with its tests.

The revision of the inventory does not include the assessment, so a rule update never invalidates a dry run.

## Features

### A. Risk in the inventory (phases 1 to 3)

- A level badge on every row, the main reason in one line under the name, and the other reasons and the three dimensions behind
  an expander.
- A summary bar above the list: "9.28 GiB reclaimable: 2.1 GiB safe, 3.4 GiB low, 2.9 GiB medium, 0.9 GiB high".
- A view switch: **By risk** (default, safest and biggest first) or **By kind** (today's view).
- Rows that are not selectable today keep their explanation, and gain a reason when there is one ("Only used by stopped
  container `x`").
- The list shows the recommended objects first, so "showing 27 of 70" never hides a safe win behind high risk rows.

### B. Smart selection (phase 3)

- **Select safe**: ticks every `safe` object.
- **Select recommended**: ticks `safe` and `low`.
- **Free up a target**: the user enters a size ("10 GB"); the wizard ticks the objects with the lowest level first and the most
  bytes per object within a level until the target is met, and says if it cannot be met without medium or high risk objects.
- All three only tick boxes, respect the limit of 64 items per job (and say when more remain for a second run) and never tick
  `medium`, `high` or `protected`.

### C. Confirmation by level (phase 3)

- The dry run result groups the items by level.
- The approval dialog lists `high` items separately with their reasons and needs an extra checkbox per high item ("I know
  `pgdata` holds data that cannot be recovered"). `medium` items get a summary line. A selection with only `safe` and `low`
  items keeps today's dialog.
- The desktop native confirmation gets the same split.

### D. Protection (phase 4)

- A "Keep" action on every row pins the object. Pins are stored per node and object id (`monitor_cleanup_protection` on the
  server, a table of the local history database on the desktop). A recreated object with the same id stays pinned.
- Pattern pins: "Keep every tag of `cardy-backend`", "Keep every volume of project `nodestats`".
- The label `nodestats.cleanup=keep` on an image, container or volume protects it without any UI.
- The server refuses a protected object in a dry run (`409 PROTECTED`, like `INVENTORY_CHANGED`), so a stale browser cannot
  remove it. Unpinning is one click and takes effect immediately.

### E. Bundles (phase 5)

Today an image or volume held only by a stopped container is "in use" and cannot be selected, so the user must clean up twice.
A bundle groups a stopped container with the images and volumes that only it holds:

> **Bundle: stopped container `old-demo-web-1`** frees 1.2 GiB
> container (low) · image `old-demo-web:dev` (low) · volume `old-demo_cache` (medium)

- The level of a bundle is the highest level of its members. Selecting a bundle selects its members; members can be unticked.
- The server allows an object whose `usedBy` holders are all in the same selection. The dry run simulates it in order.
- The agent sorts a job by dependency (containers, then images, then volumes, then build cache) instead of selection order, and
  still checks every item right before acting: if the container could not be removed, the image and volume are `skippedInUse`.

### F. Learning from history (phase 6)

- **Last seen running.** NodeStats keeps workload history, so it can tell "image `x` last ran here 3 days ago" even though
  Docker does not track it. A recent run raises `stillNeeded`; no run in the whole kept history lowers it (`notRunRecently`).
- **Regret signal.** When an object removed by a cleanup shows up again within 48 hours (same repository and tag pulled or built
  again, same volume name created again), the server records it. A pattern with regrets is not recommended again for that node,
  and the reason says so ("You restored `rust:1-bookworm` after the last cleanup").
- **Your choices.** An object the user unticked from "Select recommended" three times is suggested as a pin.

Both use only data already kept per account and node; nothing new is collected.

## Phases

| Phase | Scope                                                                              | Areas                                                                       | Tests                                                                                            |
| ----- | ---------------------------------------------------------------------------------- | --------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| 1     | Agent facts, section version 2, `projects`, `repositories`, batched inspect        | `client/src/cleanup/`, `shared/src/sections/workloads.ts`                   | Fixture based parser tests (extend `fixtures/docker_df.json`), Docker lab test for inspect       |
| 2     | `cleanup-assessment.ts` with ruleset 1, server and local transport attach it       | `shared/`, `backend/src/monitor/cleanup/`, `cleanup-local.ts`               | Table tests per rule, the worked examples above as fixtures, v1 inventory stays conservative     |
| 3     | UI: badges, reasons, summary, by risk view, smart selection, confirmation by level | `frontend/src/components/monitor/cleanup/`, `desktop/src/local-cleanup.cjs` | Model tests, browser tests (Chromium, WebKit) for selection and the high risk dialog             |
| 4     | Protection: pins, patterns, label, `PROTECTED` refusal                             | backend migration, local history DB, UI                                     | Integration test: a pinned object is refused, account isolation                                  |
| 5     | Bundles: selectable holders, dependency order in the agent, simulated dry run      | `client/src/cleanup/engine.rs`, backend, UI                                 | Docker lab test: container, image and volume in one job; failure of the container skips the rest |
| 6     | Last seen running, regret signal, pin suggestions                                  | backend, local history DB                                                   | Lifecycle tests with a removed and re-pulled image                                               |

Phases 1 to 3 deliver the feature the user sees. 4 to 6 make it trustworthy over time and can ship separately. Each phase updates
`docs/spec/cleanup.md` in the same change.

## Out of scope

- Removing Kubernetes objects. They stay read-only; they get an assessment so the user sees what they could clean by hand.
- System logs. Still never deleted here.
- Any prune or "remove everything recommended" without a selection, dry run and approval.
- Scheduled or automatic cleanup. A later plan can build on recommendations and pins once they have proven themselves.
- An LLM in the decision path (see decision 1).

## Risks

- **Name heuristics are wrong for someone's naming scheme.** Mitigated by labelling them as hints, capping lowering at one step,
  never lowering volumes below `medium`, and pins.
- **Shared layers make sizes misleading.** Removing two sibling images can free more than the sum of their unique sizes, and
  removing one may free almost nothing. The summary says "at least" for images and the result shows measured bytes, as today.
- **A slower collection.** The batched inspect adds one Docker call per kind every 15 minutes, bounded to 300 objects. It is
  measured in the lab test and skipped when the heavy timeout is hit.
- **Facts leaking.** Only compose project, service and the `nodestats.cleanup` label are sent, never other labels, mounts paths
  or environment.

## Decisions

1. **Rules or an LLM?** Recommended: deterministic rules. They are explainable, testable, identical offline and on the desktop,
   and send nothing off the host. An optional "explain this object" with an LLM could be a later, opt-in add-on.
2. **Where does the assessment run?** Recommended: shared TypeScript, called by the server and the local transport. The agent
   only reports facts, so rules can improve without an agent release.
3. **Lowest level for volumes.** Recommended: `medium`, never lower, because their data cannot come back.
4. **High risk confirmation.** Recommended: one checkbox per high risk item in the approval dialog. Alternative: typing the
   object name, which is safer but slow for several items.
5. **Bundles (phase 5) in the first release?** Recommended: no. Ship phases 1 to 3 first, then bundles, because they change the
   "in use is never selectable" rule and the execution order of the agent.
6. **Thresholds** (24 hours recent, 7 days for experiments and one-off containers, 14 days for cache, 30 days for orphans).
   Recommended as listed, kept as constants in the ruleset so they can be tuned with the tests.
