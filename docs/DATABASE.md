# Database lifecycle

Compose runs the `migrate` service once before starting the API. The migrator
holds a PostgreSQL advisory lock on the same connection used for migration;
concurrent deployments serialize. Errors stop startup. Application replicas do
not migrate unless `RUN_DATABASE_MIGRATIONS=true` is explicitly enabled for
host-based development.

Generate migrations after editing `backend/src/database/database.schema.ts`:

```bash
pnpm db:generate
pnpm --filter @fullstack-starter/backend build
pnpm db:migrate
```

Commit SQL and metadata together. Never use `db:push` on production. Fresh
installations use the clean `backend/drizzle` history and the `starter` migration
journal. `migrate.ts` is the one-shot Compose command; `migrations.ts` is the
shared, lock-protected runner. Both are needed.

An existing user table without this starter's migration journal is refused
without changing its data. Importing another product's database requires its
own reviewed migration. Keep `APP_ID` and any explicit `COMPOSE_PROJECT_NAME`
stable once a deployment has data: they identify cookies and Compose resources.

## Monitor history tiers

Metric history is stored in three tiers. A background worker moves data from one tier to the next;
reads combine all tiers in one statement, so a window that crosses a boundary never counts a point twice.

| Tier | Table                   | Resolution               | Default retention | Setting                           |
| ---- | ----------------------- | ------------------------ | ----------------- | --------------------------------- |
| Hot  | `monitor_sample`        | the node's sample period | 60 minutes        | `NODESTATS_RETENTION_RAW_MINUTES` |
| Warm | `monitor_rollup_minute` | 1 minute                 | 7 days            | `NODESTATS_RETENTION_MINUTE_DAYS` |
| Cold | `monitor_rollup_hour`   | 1 hour                   | 90 days           | `NODESTATS_RETENTION_HOUR_DAYS`   |

Allowed values: raw 15 to 60 minutes, minute 1 to 30 days, hour 90 to 730 days. An out of range value stops the
backend at start-up with an error that names the variable. The history API accepts windows of up to 90 days.

### Memory growth history

The memory growth detection keeps its own bounded series (`monitor_memory_subject` and `monitor_memory_point`, migration
`0013_memory_anomaly`) because per-container byte readings are not part of the rollups. It is configured by
`NODESTATS_ANOMALY_RETENTION_HOURS` (6 to 168, default 24), `NODESTATS_ANOMALY_SAMPLE_SECONDS` (30 to 600, default 60),
`NODESTATS_ANOMALY_MAX_POINTS` (100 to 20000, default 2000) and `NODESTATS_ANOMALY_SUBJECTS_PER_NODE` (8 to 256, default 64).
The rollup worker expires old points and silent series in its `expireMemoryHistory` step. See `docs/spec/anomaly.md`.

Every rollup bucket stores the sum and count of its readings (averages are always `sum / count`), the minimum,
the maximum and a compact quantile sketch. Buckets are keyed by node, metric key and a UTC aligned start
(`monitor_rollup_{minute,hour}_node_id_key_bucket_start_pk`); CHECK constraints reject a bucket that is not aligned
to a UTC minute or hour. History bins are aligned to UTC too, independent of the database session time zone.

### Rollup worker

`RetentionService` runs about once a minute (every 250 ms while there is a backlog). Each step is one short
transaction that holds the advisory lock `519250022`, so several backend replicas never move the same rows:

1. delete expired pairing requests;
2. delete `monitor_backfill_receipt` rows older than 48 hours (batches of 5,000);
3. delete `monitor_node_task_list` rows older than 60 seconds (batches of 1,000);
4. move raw samples older than the hot window into minute buckets (batches of 600 samples);
5. move minute buckets older than the warm window into hour buckets (batches of 20,000 rows);
6. move legacy `monitor_minute` documents older than the warm window into hour buckets (batches of 500);
7. delete hour buckets older than the cold window.

A transfer deletes its source rows and merges them into the destination bucket in the same transaction. That gives
the guarantees the history relies on:

- re-running the worker never duplicates data, because consumed rows no longer exist;
- a failed transfer rolls back completely, source rows included, and the next run repeats it;
- a late sample whose minute or hour was already transferred is merged into the existing bucket (sum, count,
  minimum, maximum and distribution), never rejected and never counted twice;
- a window across a tier boundary returns each reading exactly once.

### Remote task list snapshots

Migration `0025_node_task_list` adds `monitor_node_task_list(node_id, collected_at, payload)` with primary key `node_id`,
foreign key `node_id -> monitor_node(id) ON DELETE CASCADE`, and index `monitor_node_task_list_collected_idx` on
`collected_at`. While a viewer holds the 15-second Redis lease `monitor:tasks:lease:<nodeId>` (renewed by
`GET /api/monitor/nodes/:id/tasks`), sample ingest negotiates `taskList: "full"` and replaces the node's single row with the
latest lean process list (capped at 1 MB serialized before compression, omitting `exe`, `command`, and `virtualMemory`). Keeping
it in its own table avoids bloating `monitor_node`. Rows older than 60 seconds are treated as unavailable and pruned by
`expireTaskLists`.

### Stored process history

Migration `0027_process_history` adds `monitor_process_minute(node_id, bucket_start, sample_count, rows)` with primary key
`(node_id, bucket_start)`, foreign key `node_id -> monitor_node(id) ON DELETE CASCADE`, and index
`monitor_process_minute_bucket_idx` on `bucket_start`. `ProcessSampleSink` merges each fresh `processSample` section (union of
top 25 CPU, top 15 memory, top 10 disk, top 10 network) into the node's UTC minute bucket using the shared pure aggregator in
`shared/src/process-history-core.cts`. Each bucket keeps at most 40 entries with `{ name, cpuAvg, cpuPeak, memoryPeak, diskBytes, networkBytes, maxProcesses, seenSamples }` (no command lines, paths, PIDs, or user names).

Retention is controlled by `NODESTATS_PROCESS_HISTORY_DAYS` (integer 1..30, default `7`) and enforced by
`expireProcessHistory` in `backend/src/monitor/rollup/rollup-steps.ts` in batches of 5,000 rows. Desktop local history keeps the
same schema in `local-history.sqlite` (`process_minutes(bucket_start PRIMARY KEY, sample_count, rows)`) with 7-day retention.

**7-day storage estimate (1 node):**

| Metric                                | Estimate                           | Notes                                                              |
| ------------------------------------- | ---------------------------------- | ------------------------------------------------------------------ |
| Buckets per 7 days                    | `10,080` rows                      | `7 × 24 × 60` UTC minutes                                          |
| Average JSON entry (8 aggregate keys) | `~155 bytes` (max `~265 bytes`)    | Typical 12–20 char app name (worst case: 120 char name)            |
| Uncompressed payload per bucket (40)  | `~6.2 KB` (max `~10.6 KB`)         | Plus `~56 B` heap tuple header and `~140 B` across PK + time index |
| PostgreSQL on-disk (7 days, 1 node)   | **`~18–26 MB`**                    | JSONB TOAST compresses repeated keys (`~1.5–2.2 KB`/row) + indexes |
| PostgreSQL worst-case uncompressed    | `~65 MB` (`~109 MB` w/ 120ch name) | Upper bound without compression                                    |
| Desktop SQLite (7 days, 1 node)       | **`~15–40 MB`** (cap `~63 MB`)     | Uncompressed JSON TEXT; typically 10–25 busy apps/min on a desktop |

### Backfill receipts

Migration `0023_backfill_receipts` adds `monitor_backfill_receipt(node_id, segment_id, received_at)` with primary key
`(node_id, segment_id)`, foreign key `node_id -> monitor_node(id) ON DELETE CASCADE`, and index
`monitor_backfill_receipt_received_idx` on `received_at`. Each accepted `POST /api/monitor/samples/backfill` segment
inserts its receipt in the same transaction as its `monitor_sample` inserts, preventing post-rollup double counting
when a segment is replayed within the 48-hour retention window.

Migration `0028_backfill_receipt_window` adds nullable columns `earliest_at` (`timestamptz`), `latest_at`
(`timestamptz`), and `stored_count` (`integer`) to `monitor_backfill_receipt`. `MonitorService.backfill()` records the
earliest/latest stored sample timestamps and stored count for the segment (leaving `earliest_at`/`latest_at` `NULL`
when `stored_count = 0`). The history endpoints query overlapping rows with `stored_count > 0` and merge
contiguous/nearby windows into `backfilled` for the timeline note. Old rows with `NULL` columns remain valid and are
simply omitted from timeline notes.

### Percentiles

`percentiles=true` on the history endpoints adds `p95` to every point. The hot tier computes it from the raw
values. Minute and hour buckets store a DDSketch style log-bucket distribution with relative accuracy 1 %: the
returned value differs from the true sample at that rank by at most 1 % of that sample (range 1e-6 to 1e15,
about 2.4 thousand buckets per sign, stored as a varint encoded `bytea`). Sketches merge by adding bucket counts,
so the error bound is the same for minute and hour buckets and for merged late samples. Averages are exact.
A point that cannot report a true distribution, such as an hour that includes migrated legacy minutes, sets
`p95Missing` instead of guessing.

### Legacy minute table

`monitor_minute` (one JSON document per node and minute, peaks only) is still read as an extra source and is
migrated into hour buckets as soon as its rows pass the warm window. Migrated hours keep exact averages, minimum
and maximum but have no percentile. The table is not dropped in this release so an older application image stays
compatible; remove it in a later contract release.

### Operating notes

- The first deployment after the migration moves existing minute documents and raw samples in bounded batches;
  expect the backlog to drain within minutes on a busy database.
- Lowering a retention window deletes data on the next run; raising it does not restore data that was already deleted.
- A window shorter than the bucket width of the tier that serves its start, for example 30 minutes that ended
  eight days ago, returns no points and reports the whole window as a gap, because a rollup bucket is only used when it ends
  inside the window.
- Back up the database as usual; all tiers live in the same database and are included.

## Energy and cost

Migration `0012_energy_cost` adds four tables. Energy is accounted on the server from the node's history tiers, so
it does not depend on any client being open.

| Table                   | Holds                                                                                            |
| ----------------------- | ------------------------------------------------------------------------------------------------ |
| `monitor_energy_hour`   | One row per node and UTC hour: `energy_wh`, `covered_seconds`, `expected_seconds`.               |
| `monitor_energy_cursor` | One row per tracked node: the accounted source, the last consumed instant and the baseline.      |
| `monitor_energy_source` | The optional per node override of the power source (`power_key`).                                |
| `monitor_energy_tariff` | Price periods of an account: `effective_from`, `currency`, `price_per_kwh`, `billing_time_zone`. |

Hour rows are keyed `(node_id, bucket_start)`; a CHECK rejects a bucket that is not aligned to a UTC hour and a
negative amount. Deleting a node or an account deletes its energy rows.

### Energy worker

`EnergyWorkerService` runs every 30 seconds (every 100 ms while a node still has a backlog). It scans the nodes
that have an override, a cursor or a power metric, in id order and in batches of 50. Each node is accounted in its
own transaction under the advisory lock `519250023` (key `hashtext(node_id)`), taken with `pg_try_advisory_xact_lock`,
so several backend replicas never account the same node at the same time and a node that is locked is skipped.

A pass reads the readings after the cursor in one statement over the hour tier, the minute tier and the raw samples
(at most 2,000 rows per tier), up to 15 seconds before now. Integrating that stream and adding the result to the hour
rows happens in the same transaction that advances the cursor. This gives the guarantees the cost figures rely on:

- re-running the worker never adds an interval twice, because the cursor only moves together with the hour rows;
- a failed pass rolls back completely and is repeated;
- a node that was not accounted before is backfilled from the tiers that still exist, so history older than the
  cold tier retention can never be reconstructed;
- several workers produce the same hour rows as one worker.

Integration rules:

- Power (`W`): trapezoid rule between consecutive readings. An interval longer than `max(8 s, 2 x refresh interval + 4 s)`
  is a gap: it adds no energy and no covered time. Warm and cold buckets contribute their mean power for the part of
  the bucket the node reported.
- Energy counters (`Wh`): the difference between consecutive readings. A decrease is a counter reset: it adds nothing
  and the new value becomes the baseline. Counters are only used when selected by hand and only from raw samples.
- A reading above 100,000 W is implausible and is skipped.
- `expected_seconds` is the time the node should have reported since it was first tracked, `covered_seconds` the time
  the accounted intervals actually span. Coverage is the ratio of the two.

### Power source rule

One designated source per node, chosen once and kept while it keeps reporting:

1. the override set with `PUT /api/monitor/nodes/{id}/energy/source`, honoured strictly (no fallback);
2. `power.system.load`;
3. the first host scoped `W` meter, in key order, that names no component (never `power.rapl.*`, `power.soc.*` or a
   label for a GPU, CPU, package, core, DRAM, SoC, ANE or battery);
4. the first non-battery `W` reading flagged `partial`, reported with `completeness: "partial"`.

Changing or clearing the override changes the effective source key. The node's accounted hours and cursor are
deleted in one transaction and the worker rebuilds them from the tiers that still exist.

### Cost

Cost is priced per piece: every hour is cut at the boundaries of tariff periods and billing periods, and each piece is
priced with the tariff valid at its start. Billing days and months are local calendar periods in the tariff's
`billing_time_zone`, including 23 and 25 hour days at DST changes and half hour offsets. Without a tariff the report
zone is UTC.

All tariff periods of an account share one currency and one time zone (`409` otherwise; a single remaining period may
be changed freely). An account keeps at most 50 periods, enforced under the advisory lock `519250024`. Prices are
stored as `numeric(14,6)` and must be positive.

### Limitations

- A reading that arrives after the cursor already passed its time (a backdated upload) is not added to the energy.
- Coverage is measured from the first reading the worker tracked, not from the start of the period.
- A node that stays silent keeps accumulating expected time, in steps of at least 5 minutes, until it reports again.
- Tier buckets assume the node's current refresh interval when estimating how much of a bucket it reported.
- Switching the source discards hours older than the tier retention, because they cannot be rebuilt.

## Drift, audit events, uptime and service map

Migration `0014_drift_audit_uptime_map` adds ten tables. All of them reference `monitor_node` and are deleted with the node. They
are written by section sinks inside the locked ingest transaction of the node, so a replayed or reordered delivery never
double counts.

| Table                          | Holds                                                                                    | Retention                                   |
| ------------------------------ | ---------------------------------------------------------------------------------------- | ------------------------------------------- |
| `monitor_drift_state`          | Baseline facts per node and scope and whether the baseline is complete.                  | Kept as long as the node.                   |
| `monitor_drift_event`          | Recorded configuration changes (old and new value).                                      | 400 days and 5000 rows per node.            |
| `monitor_audit_state`          | Coverage and source status of the authentication events of a node.                       | Kept as long as the node.                   |
| `monitor_audit_bucket`         | Aggregated authentication counters per bucket, kind and service (`GREATEST` upsert).     | 30 days.                                    |
| `monitor_audit_rule`           | Failed authentication burst alert rule templates of an account.                          | 50 rules per account.                       |
| `monitor_uptime_check`         | Latest state, certificate expiry and sanitized target of every check.                    | Kept until the check disappears.            |
| `monitor_uptime_result`        | Recent results of a check.                                                               | 14 days and 2000 rows per check.            |
| `monitor_uptime_event`         | Down, recovered and certificate events of a check.                                       | 90 days and 500 rows per check.             |
| `monitor_uptime_rule`          | TLS expiry and check down alert rule templates of an account.                            | 50 rules per account.                       |
| `monitor_process_rule`         | Per-node process alert rules (`0029_process_rules`), watch-list names and restart state. | 50 rules per account (`ON DELETE CASCADE`). |
| `monitor_service_map`          | The latest service map graph of a node with its access state and engines.                | Overwritten by every graph delivery.        |
| `monitor_service_map_snapshot` | Earlier topologies, added only when the topology changes.                                | 30 days and 20 per node, newest two kept.   |

Migration `0030_channel_likely_cause` adds `include_likely_cause boolean NOT NULL DEFAULT false` to
`monitor_notification_channel`, the per-channel "Include likely cause" switch. Every channel that exists at the migration
stays off. The service sets the default when a channel is first saved (`defaultIncludeLikelyCause` in
`shared/src/alerts.ts`: on for `email`, off for every other channel). A save without the field keeps the stored value.

The specifications are `docs/spec/drift.md`, `docs/spec/audit-events.md`, `docs/spec/uptime.md` and `docs/spec/service-map.md`.

## Benchmark runs and cleanup jobs

Migration `0019_benchmark_cleanup` adds four tables. All of them reference `monitor_node` and are deleted with the node (and with the
account). They are written by the benchmark and cleanup services in short transactions that lock the row they settle, so any
backend instance may settle any run or job with the same outcome.

| Table                         | Holds                                                                                             | Retention                                          |
| ----------------------------- | ------------------------------------------------------------------------------------------------- | -------------------------------------------------- |
| `monitor_benchmark_run`       | One row per run: status, test version, settings, report, failure, lease.                          | 100 runs per node, active runs are never trimmed.  |
| `monitor_cleanup_inventory`   | The newest cleanup inventory of a node: revision, engine access, summary, objects.                | Overwritten by every current delivery.             |
| `monitor_cleanup_job`         | Dry runs and cleanup jobs (`retry_of`, `dry_run_id`, inventory revision, failure).                | 50 jobs per node, active jobs are never trimmed.   |
| `monitor_cleanup_item`        | One row per object of a job with status, attempts, bytes, `compose_project` and message.          | Deleted with its job.                              |
| `monitor_cleanup_protection`  | Explicit item pins and pattern rules per node and account.                                        | 200 rules per node, deleted with its node/account. |
| `monitor_cleanup_observation` | Compact last-seen-running timestamps per node and object key (`image:`, `volume:`, `container:`). | 1000 keys per node, oldest dropped first.          |
| `monitor_cleanup_regret`      | Regrets recorded when removed images/volumes reappear within 48 h (5 min compose grace excluded). | 200 rows per node, oldest dropped first.           |
| `monitor_cleanup_choice`      | Per-account untick counts and dismissed flags for "Your choices" pin suggestions.                 | 200 rows per account/node, deleted with node/user. |

A partial unique index on `monitor_cleanup_job (node_id, dry_run_id)` makes an approval create exactly one job. Migration
`0021_cleanup_reclaimed_exact` adds `monitor_cleanup_item.reclaimed_exact` (default `false`): it is `true` only when the agent
measured the `reclaimed_bytes` of a removed item, and `false` for a share of a text report, so the UI can show an estimate with
`~` and a measured figure without it. Migration `0024_cleanup_protection` adds `monitor_cleanup_protection` (exact item pins
and pattern rules per node and account, unique on `(node_id, kind, value)`), enforced on dry run, approval and retry. Migration
`0026_cleanup_history` adds `monitor_cleanup_item.compose_project` and the `monitor_cleanup_observation`,
`monitor_cleanup_regret` and `monitor_cleanup_choice` tables for last-seen-running history, the 48-hour regret signal and
per-account pin suggestions. The specifications are `docs/spec/benchmark.md` and `docs/spec/cleanup.md`.

## Backups and recovery

```bash
pnpm db:backup production
RESTORE_DATABASE=restore_check pnpm db:restore production backups/example.dump
```

Backups use PostgreSQL custom format, include all schemas, are mode 0600, and
are excluded from Git and Docker contexts. Restore always creates a NEW database;
it rejects the active database name and fails if the destination already exists.
A failed restore may leave an empty destination database for inspection.

Schedule backups using your platform scheduler, copy them to encrypted external
storage, define retention, and regularly restore-test them. Local backups alone
do not protect against losing the host. Object-storage contents need their own
backup/versioning policy; the database stores references, not image bytes.

For recovery, validate the restored database (schema, row counts, login and
product invariants), stop writes, update the connection, and restart a compatible
application image. A previous image is safe only with a compatible schema.
Destructive schema changes require an expand/migrate/contract release plan;
there is no automatic destructive down migration.
