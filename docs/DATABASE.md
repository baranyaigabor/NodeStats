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
`0010_memory_anomaly`) because per-container byte readings are not part of the rollups. It is configured by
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
2. move raw samples older than the hot window into minute buckets (batches of 600 samples);
3. move minute buckets older than the warm window into hour buckets (batches of 20,000 rows);
4. move legacy `monitor_minute` documents older than the warm window into hour buckets (batches of 500);
5. delete hour buckets older than the cold window.

A transfer deletes its source rows and merges them into the destination bucket in the same transaction. That gives
the guarantees the history relies on:

- re-running the worker never duplicates data, because consumed rows no longer exist;
- a failed transfer rolls back completely, source rows included, and the next run repeats it;
- a late sample whose minute or hour was already transferred is merged into the existing bucket (sum, count,
  minimum, maximum and distribution), never rejected and never counted twice;
- a window across a tier boundary returns each reading exactly once.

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
