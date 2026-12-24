import { sql } from 'drizzle-orm'
import {
    bigint,
    boolean,
    char,
    check,
    customType,
    doublePrecision,
    foreignKey,
    index,
    integer,
    jsonb,
    numeric,
    pgTable,
    primaryKey,
    text,
    timestamp,
    unique,
    uniqueIndex,
    uuid,
} from 'drizzle-orm/pg-core'

const bytea = customType<{ data: Buffer }>({ dataType: () => 'bytea' })

export const session = pgTable('session', {
    id: text('id').primaryKey(),
    userId: text('user_id')
        .notNull()
        .references(() => user.id, { onDelete: 'cascade' }),
    token: text('token').notNull().unique(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    ipAddress: text('ip_address'),
    userAgent: text('user_agent'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
})

export const account = pgTable('account', {
    id: text('id').primaryKey(),
    userId: text('user_id')
        .notNull()
        .references(() => user.id, { onDelete: 'cascade' }),
    accountId: text('account_id').notNull(),
    providerId: text('provider_id').notNull(),
    accessToken: text('access_token'),
    refreshToken: text('refresh_token'),
    idToken: text('id_token'),
    accessTokenExpiresAt: timestamp('access_token_expires_at', {
        withTimezone: true,
    }),
    refreshTokenExpiresAt: timestamp('refresh_token_expires_at', {
        withTimezone: true,
    }),
    scope: text('scope'),
    password: text('password'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
})

export const verification = pgTable('verification', {
    id: text('id').primaryKey(),
    identifier: text('identifier').notNull(),
    value: text('value').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
})

export const user = pgTable('user', {
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    email: text('email').notNull().unique(),
    emailVerified: boolean('email_verified').default(false).notNull(),
    twoFactorEnabled: boolean('two_factor_enabled').default(true).notNull(),
    role: text('role').default('user').notNull(),
    profileImage: text('profile_image'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
})

export const twoFactor = pgTable(
    'two_factor',
    {
        id: text('id').primaryKey(),
        userId: text('user_id')
            .notNull()
            .references(() => user.id, { onDelete: 'cascade' }),
        secret: text('secret').notNull(),
        backupCodes: text('backup_codes').notNull(),
        verified: boolean('verified').default(true),
        failedVerificationCount: integer('failed_verification_count').default(0),
        lockedUntil: timestamp('locked_until', { withTimezone: true }),
    },
    (table) => [index('two_factor_user_idx').on(table.userId)],
)

export const billingCustomer = pgTable('billing_customer', {
    userId: text('user_id')
        .primaryKey()
        .references(() => user.id, { onDelete: 'cascade' }),
    stripeCustomerId: text('stripe_customer_id').notNull().unique(),
})

export const paymentEvent = pgTable('payment_event', {
    id: text('id').primaryKey(),
    type: text('type').notNull(),
    payload: jsonb('payload').notNull(),
    receivedAt: timestamp('received_at', { withTimezone: true }).notNull().defaultNow(),
    processedAt: timestamp('processed_at', { withTimezone: true }),
})

export const payment = pgTable('payment', {
    checkoutSessionId: text('checkout_session_id').primaryKey(),
    userId: text('user_id')
        .notNull()
        .references(() => user.id, { onDelete: 'cascade' }),
    stripeCustomerId: text('stripe_customer_id'),
    status: text('status').notNull(),
    currency: text('currency'),
    amountTotal: text('amount_total'),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
})

export const monitorFolder = pgTable(
    'monitor_folder',
    {
        id: uuid('id').primaryKey().defaultRandom(),
        userId: text('user_id')
            .notNull()
            .references(() => user.id, { onDelete: 'cascade' }),
        name: text('name').notNull(),
        position: integer('position').notNull().default(0),
    },
    (table) => [index('monitor_folder_owner_idx').on(table.userId)],
)

export const monitorNode = pgTable(
    'monitor_node',
    {
        id: uuid('id').primaryKey().defaultRandom(),
        userId: text('user_id')
            .notNull()
            .references(() => user.id, { onDelete: 'cascade' }),
        name: text('name').notNull(),
        platform: text('platform').notNull(),
        workload: text('workload'),
        hostname: text('hostname'),
        arch: text('arch'),
        osVersion: text('os_version'),
        folderId: uuid('folder_id').references(() => monitorFolder.id, { onDelete: 'set null' }),
        position: integer('position').notNull().default(0),
        refreshIntervalMs: integer('refresh_interval_ms'),
        tokenHash: text('token_hash').unique().notNull(),
        lastSeen: timestamp('last_seen', { withTimezone: true }),
        sampleAt: timestamp('sample_at', { withTimezone: true }),
        metricsReadHash: text('metrics_read_hash').unique(),
        metrics: jsonb('metrics').notNull().default([]),
        taskState: jsonb('task_state'),
        capabilities: jsonb('capabilities'),
        capabilitiesSeenAt: timestamp('capabilities_seen_at', { withTimezone: true }),
        controlSeenAt: timestamp('control_seen_at', { withTimezone: true }),
    },
    (table) => [index('monitor_node_owner_idx').on(table.userId)],
)

export const monitorNodeTaskList = pgTable(
    'monitor_node_task_list',
    {
        nodeId: uuid('node_id')
            .primaryKey()
            .references(() => monitorNode.id, { onDelete: 'cascade' }),
        collectedAt: timestamp('collected_at', { withTimezone: true }).notNull(),
        payload: jsonb('payload').notNull(),
    },
    (table) => [index('monitor_node_task_list_collected_idx').on(table.collectedAt)],
)

export const monitorProcessMinute = pgTable(
    'monitor_process_minute',
    {
        nodeId: uuid('node_id')
            .notNull()
            .references(() => monitorNode.id, { onDelete: 'cascade' }),
        bucketStart: timestamp('bucket_start', { withTimezone: true }).notNull(),
        sampleCount: integer('sample_count').notNull(),
        rows: jsonb('rows').notNull().default([]),
    },
    (table) => [
        primaryKey({ columns: [table.nodeId, table.bucketStart] }),
        index('monitor_process_minute_bucket_idx').on(table.bucketStart),
    ],
)

export const monitorProcessRule = pgTable(
    'monitor_process_rule',
    {
        id: uuid('id').primaryKey().defaultRandom(),
        userId: text('user_id')
            .notNull()
            .references(() => user.id, { onDelete: 'cascade' }),
        nodeId: uuid('node_id')
            .notNull()
            .references(() => monitorNode.id, { onDelete: 'cascade' }),
        processName: text('process_name').notNull(),
        kind: text('kind').notNull(),
        threshold: doublePrecision('threshold'),
        durationMinutes: integer('duration_minutes').notNull(),
        noData: text('no_data').notNull().default('keep'),
        enabled: boolean('enabled').notNull().default(true),
        confirmed: boolean('confirmed').notNull().default(false),
        seenAt: timestamp('seen_at', { withTimezone: true }),
        restartTimestamps: jsonb('restart_timestamps').notNull().default({ lastCollectedAt: null, events: [] }),
        createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
        updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    },
    (table) => [
        index('monitor_process_rule_owner_idx').on(table.userId),
        index('monitor_process_rule_node_idx').on(table.nodeId),
        check(
            'monitor_process_rule_kind',
            sql`${table.kind} IN ('notRunning', 'cpuAbove', 'memoryAbove', 'restarting')`,
        ),
        check('monitor_process_rule_process_name', sql`length(${table.processName}) BETWEEN 1 AND 120`),
        check('monitor_process_rule_duration', sql`${table.durationMinutes} > 0`),
        check('monitor_process_rule_no_data', sql`${table.noData} IN ('keep', 'resolve', 'fire')`),
    ],
)

export const monitorCommand = pgTable(
    'monitor_command',
    {
        id: uuid('id').primaryKey(),
        userId: text('user_id')
            .notNull()
            .references(() => user.id, { onDelete: 'cascade' }),
        nodeId: uuid('node_id')
            .notNull()
            .references(() => monitorNode.id, { onDelete: 'cascade' }),
        kind: text('kind').notNull(),
        args: jsonb('args').notNull(),
        state: text('state').notNull(),
        label: text('label').notNull().default(''),
        requestKey: text('request_key'),
        requestedBy: text('requested_by').notNull(),
        channel: text('channel'),
        attempts: integer('attempts').notNull().default(0),
        createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
        expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
        sentAt: timestamp('sent_at', { withTimezone: true }),
        ackedAt: timestamp('acked_at', { withTimezone: true }),
        startedAt: timestamp('started_at', { withTimezone: true }),
        timeoutAt: timestamp('timeout_at', { withTimezone: true }),
        finishedAt: timestamp('finished_at', { withTimezone: true }),
        result: jsonb('result'),
        failureCode: text('failure_code'),
    },
    (table) => [
        index('monitor_command_node_state_idx').on(table.nodeId, table.state),
        index('monitor_command_node_created_idx').on(table.nodeId, table.createdAt),
        index('monitor_command_finished_idx').on(table.finishedAt),
        index('monitor_command_queued_expiry_idx')
            .on(table.expiresAt)
            .where(sql`${table.state} = 'queued'`),
        index('monitor_command_inflight_timeout_idx')
            .on(table.timeoutAt)
            .where(sql`${table.state} IN ('sent','acked','running')`),
        uniqueIndex('monitor_command_request_key_idx')
            .on(table.nodeId, table.requestKey)
            .where(sql`${table.requestKey} IS NOT NULL`),
        check(
            'monitor_command_state_check',
            sql`${table.state} IN ('queued','sent','acked','running','succeeded','failed','expired','cancelled')`,
        ),
    ],
)

export const monitorNodeSection = pgTable(
    'monitor_node_section',
    {
        nodeId: uuid('node_id')
            .notNull()
            .references(() => monitorNode.id, { onDelete: 'cascade' }),
        name: text('name').notNull(),
        userId: text('user_id')
            .notNull()
            .references(() => user.id, { onDelete: 'cascade' }),
        payload: jsonb('payload'),
        payloadKind: text('payload_kind').notNull(),
        sizeBytes: integer('size_bytes').notNull().default(0),
        status: text('status').notNull(),
        tier: text('tier'),
        collectedAt: timestamp('collected_at', { withTimezone: true }),
        intervalMs: integer('interval_ms'),
        partial: boolean('partial').notNull().default(false),
        receivedAt: timestamp('received_at', { withTimezone: true }).notNull(),
        sectionVersion: integer('section_version').notNull().default(1),
    },
    (table) => [
        primaryKey({ columns: [table.nodeId, table.name] }),
        index('monitor_node_section_received_idx').on(table.receivedAt),
        check('monitor_node_section_kind_check', sql`${table.payloadKind} IN ('typed','unvalidated')`),
        check(
            'monitor_node_section_status_check',
            sql`${table.status} IN ('ok','stale','unknown','denied','unsupported')`,
        ),
    ],
)

export const monitorPair = pgTable(
    'monitor_pair',
    {
        code: text('code').primaryKey(),
        secretHash: text('secret_hash').notNull().unique(),
        tokenHash: text('token_hash').notNull(),
        identity: jsonb('identity').notNull(),
        expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
        nodeId: uuid('node_id').references(() => monitorNode.id, { onDelete: 'cascade' }),
    },
    (table) => [index('monitor_pair_expiry_idx').on(table.expiresAt)],
)

export const monitorEnrollment = pgTable(
    'monitor_enrollment',
    {
        id: uuid('id').primaryKey(),
        userId: text('user_id')
            .notNull()
            .references(() => user.id, { onDelete: 'cascade' }),
        tokenHash: text('token_hash').notNull().unique(),
        label: text('label'),
        platform: text('platform'),
        createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
        expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
        revokedAt: timestamp('revoked_at', { withTimezone: true }),
        redeemedAt: timestamp('redeemed_at', { withTimezone: true }),
        nodeId: uuid('node_id').references(() => monitorNode.id, { onDelete: 'set null' }),
    },
    (table) => [
        index('monitor_enrollment_owner_idx').on(table.userId, table.expiresAt),
        check(
            'monitor_enrollment_platform_check',
            sql`${table.platform} IS NULL OR ${table.platform} IN ('macos','linux','windows','container')`,
        ),
        check(
            'monitor_enrollment_closed_once_check',
            sql`NOT (${table.revokedAt} IS NOT NULL AND ${table.redeemedAt} IS NOT NULL)`,
        ),
    ],
)

export const monitorSample = pgTable(
    'monitor_sample',
    {
        nodeId: uuid('node_id')
            .notNull()
            .references(() => monitorNode.id, { onDelete: 'cascade' }),
        at: timestamp('at', { withTimezone: true }).notNull(),
        readings: jsonb('readings').notNull(),
    },
    (table) => [primaryKey({ columns: [table.nodeId, table.at] }), index('monitor_sample_time_idx').on(table.at)],
)

export const monitorBackfillReceipt = pgTable(
    'monitor_backfill_receipt',
    {
        nodeId: uuid('node_id')
            .notNull()
            .references(() => monitorNode.id, { onDelete: 'cascade' }),
        segmentId: text('segment_id').notNull(),
        receivedAt: timestamp('received_at', { withTimezone: true }).notNull().defaultNow(),
        earliestAt: timestamp('earliest_at', { withTimezone: true }),
        latestAt: timestamp('latest_at', { withTimezone: true }),
        storedCount: integer('stored_count'),
    },
    (table) => [
        primaryKey({ columns: [table.nodeId, table.segmentId] }),
        index('monitor_backfill_receipt_received_idx').on(table.receivedAt),
    ],
)

export const monitorMinute = pgTable(
    'monitor_minute',
    {
        nodeId: uuid('node_id')
            .notNull()
            .references(() => monitorNode.id, { onDelete: 'cascade' }),
        at: timestamp('at', { withTimezone: true }).notNull(),
        statistics: jsonb('statistics').notNull(),
    },
    (table) => [primaryKey({ columns: [table.nodeId, table.at] }), index('monitor_minute_time_idx').on(table.at)],
)

const rollupColumns = {
    nodeId: uuid('node_id')
        .notNull()
        .references(() => monitorNode.id, { onDelete: 'cascade' }),
    key: text('key').notNull(),
    bucketStart: timestamp('bucket_start', { withTimezone: true }).notNull(),
    total: doublePrecision('total').notNull(),
    samples: integer('samples').notNull(),
    low: doublePrecision('low').notNull(),
    high: doublePrecision('high').notNull(),
    sketch: bytea('sketch'),
}

export const monitorRollupMinute = pgTable('monitor_rollup_minute', rollupColumns, (table) => [
    primaryKey({ columns: [table.nodeId, table.key, table.bucketStart] }),
    index('monitor_rollup_minute_time_idx').on(table.bucketStart, table.nodeId),
    check(
        'monitor_rollup_minute_valid',
        sql`${table.samples} > 0 AND ${table.low} <= ${table.high} AND date_trunc('minute', ${table.bucketStart} AT TIME ZONE 'UTC') = ${table.bucketStart} AT TIME ZONE 'UTC'`,
    ),
])

export const monitorRollupHour = pgTable('monitor_rollup_hour', rollupColumns, (table) => [
    primaryKey({ columns: [table.nodeId, table.key, table.bucketStart] }),
    index('monitor_rollup_hour_time_idx').on(table.bucketStart, table.nodeId),
    check(
        'monitor_rollup_hour_valid',
        sql`${table.samples} > 0 AND ${table.low} <= ${table.high} AND date_trunc('hour', ${table.bucketStart} AT TIME ZONE 'UTC') = ${table.bucketStart} AT TIME ZONE 'UTC'`,
    ),
])

export const monitorEnergySource = pgTable('monitor_energy_source', {
    nodeId: uuid('node_id')
        .primaryKey()
        .references(() => monitorNode.id, { onDelete: 'cascade' }),
    powerKey: text('power_key').notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
})

export const monitorEnergyCursor = pgTable(
    'monitor_energy_cursor',
    {
        nodeId: uuid('node_id')
            .primaryKey()
            .references(() => monitorNode.id, { onDelete: 'cascade' }),
        sourceKey: text('source_key').notNull(),
        kind: text('kind').notNull(),
        at: timestamp('at', { withTimezone: true }).notNull(),
        value: doublePrecision('value'),
        expectedUntil: timestamp('expected_until', { withTimezone: true }).notNull(),
        trackedFrom: timestamp('tracked_from', { withTimezone: true }).notNull(),
    },
    (table) => [check('monitor_energy_cursor_kind', sql`${table.kind} IN ('power', 'counter')`)],
)

export const monitorEnergyHour = pgTable(
    'monitor_energy_hour',
    {
        nodeId: uuid('node_id')
            .notNull()
            .references(() => monitorNode.id, { onDelete: 'cascade' }),
        bucketStart: timestamp('bucket_start', { withTimezone: true }).notNull(),
        energyWh: doublePrecision('energy_wh').notNull(),
        coveredSeconds: doublePrecision('covered_seconds').notNull(),
        expectedSeconds: doublePrecision('expected_seconds').notNull(),
    },
    (table) => [
        primaryKey({ columns: [table.nodeId, table.bucketStart] }),
        index('monitor_energy_hour_time_idx').on(table.bucketStart),
        check(
            'monitor_energy_hour_valid',
            sql`${table.energyWh} >= 0 AND ${table.coveredSeconds} >= 0 AND ${table.expectedSeconds} >= 0 AND date_trunc('hour', ${table.bucketStart} AT TIME ZONE 'UTC') = ${table.bucketStart} AT TIME ZONE 'UTC'`,
        ),
    ],
)

export const monitorEnergyTariff = pgTable(
    'monitor_energy_tariff',
    {
        id: uuid('id').primaryKey(),
        userId: text('user_id')
            .notNull()
            .references(() => user.id, { onDelete: 'cascade' }),
        effectiveFrom: timestamp('effective_from', { withTimezone: true }).notNull(),
        currency: char('currency', { length: 3 }).notNull(),
        pricePerKwh: numeric('price_per_kwh', { precision: 14, scale: 6 }).notNull(),
        billingTimeZone: text('billing_time_zone').notNull(),
        createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    },
    (table) => [
        unique('monitor_energy_tariff_effective_unique').on(table.userId, table.effectiveFrom),
        check('monitor_energy_tariff_price', sql`${table.pricePerKwh} > 0`),
    ],
)

export const monitorPrometheusAlert = pgTable(
    'monitor_prometheus_alert',
    {
        id: uuid('id').primaryKey(),
        userId: text('user_id')
            .notNull()
            .references(() => user.id, { onDelete: 'cascade' }),
        rule: jsonb('rule').notNull(),
        status: jsonb('status').notNull(),
        nextAt: timestamp('next_at', { withTimezone: true }).notNull().defaultNow(),
        attemptId: uuid('attempt_id'),
    },
    (table) => [index('monitor_prometheus_alert_schedule_idx').on(table.userId, table.nextAt)],
)

export const monitorNotificationChannel = pgTable(
    'monitor_notification_channel',
    {
        userId: text('user_id')
            .notNull()
            .references(() => user.id, { onDelete: 'cascade' }),
        channel: text('channel').notNull(),
        enabled: boolean('enabled').notNull(),
        destination: text('destination').notNull(),
        excludedNodeIds: uuid('excluded_node_ids').array().notNull(),
        includeLikelyCause: boolean('include_likely_cause').notNull().default(false),
    },
    (table) => [primaryKey({ columns: [table.userId, table.channel] })],
)

export const monitorAlertSettings = pgTable(
    'monitor_alert_settings',
    {
        userId: text('user_id')
            .primaryKey()
            .references(() => user.id, { onDelete: 'cascade' }),
        serverEvaluation: boolean('server_evaluation').notNull().default(false),
        timeZone: text('time_zone').notNull().default('UTC'),
        preferences: jsonb('preferences').notNull().default({}),
        noData: jsonb('no_data').notNull().default({}),
        revision: integer('revision').notNull().default(0),
        nextEvaluationAt: timestamp('next_evaluation_at', { withTimezone: true }).notNull().defaultNow(),
        updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    },
    (table) => [index('monitor_alert_settings_schedule_idx').on(table.serverEvaluation, table.nextEvaluationAt)],
)

export const monitorAlertState = pgTable(
    'monitor_alert_state',
    {
        userId: text('user_id')
            .notNull()
            .references(() => user.id, { onDelete: 'cascade' }),
        ruleKey: text('rule_key').notNull(),
        nodeKey: text('node_key').notNull(),
        nodeId: uuid('node_id').references(() => monitorNode.id, { onDelete: 'cascade' }),
        state: text('state').notNull().default('ok'),
        episode: integer('episode').notNull().default(0),
        pendingMs: integer('pending_ms').notNull().default(0),
        lastObservedAt: timestamp('last_observed_at', { withTimezone: true }),
        lastKind: text('last_kind'),
        lastKnownAt: timestamp('last_known_at', { withTimezone: true }),
        since: timestamp('since', { withTimezone: true }),
        lastValue: doublePrecision('last_value'),
        detail: text('detail'),
        announcedEpisode: integer('announced_episode').notNull().default(0),
        lastNotifiedAt: timestamp('last_notified_at', { withTimezone: true }),
        snoozedUntil: timestamp('snoozed_until', { withTimezone: true }),
        updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    },
    (table) => [
        primaryKey({ columns: [table.userId, table.ruleKey, table.nodeKey] }),
        index('monitor_alert_state_snooze_idx').on(table.snoozedUntil),
        index('monitor_alert_state_node_idx').on(table.nodeId),
    ],
)

export const monitorAlertEvent = pgTable(
    'monitor_alert_event',
    {
        id: uuid('id').primaryKey().defaultRandom(),
        userId: text('user_id')
            .notNull()
            .references(() => user.id, { onDelete: 'cascade' }),
        nodeId: uuid('node_id').references(() => monitorNode.id, { onDelete: 'set null' }),
        nodeName: text('node_name').notNull(),
        ruleKey: text('rule_key').notNull(),
        episode: integer('episode').notNull(),
        transition: text('transition').notNull(),
        reason: text('reason').notNull(),
        idempotencyKey: text('idempotency_key').notNull(),
        occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull(),
        title: text('title').notNull(),
        body: text('body').notNull(),
        suppressedReason: text('suppressed_reason'),
        data: jsonb('data'),
        createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    },
    (table) => [
        unique('monitor_alert_event_idempotency_unique').on(table.userId, table.idempotencyKey),
        index('monitor_alert_event_account_time_idx').on(table.userId, table.occurredAt),
        index('monitor_alert_event_time_idx').on(table.occurredAt),
    ],
)

export const monitorAlertDelivery = pgTable(
    'monitor_alert_delivery',
    {
        id: uuid('id').primaryKey().defaultRandom(),
        eventId: uuid('event_id')
            .notNull()
            .references(() => monitorAlertEvent.id, { onDelete: 'cascade' }),
        userId: text('user_id')
            .notNull()
            .references(() => user.id, { onDelete: 'cascade' }),
        channel: text('channel').notNull(),
        destinationFingerprint: text('destination_fingerprint').notNull(),
        status: text('status').notNull().default('pending'),
        attempts: integer('attempts').notNull().default(0),
        nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }).notNull().defaultNow(),
        leaseUntil: timestamp('lease_until', { withTimezone: true }),
        deliveredAt: timestamp('delivered_at', { withTimezone: true }),
        lastError: text('last_error'),
    },
    (table) => [
        unique('monitor_alert_delivery_event_channel_unique').on(table.eventId, table.channel),
        index('monitor_alert_delivery_queue_idx').on(table.status, table.nextAttemptAt),
    ],
)

export const monitorAlertMute = pgTable(
    'monitor_alert_mute',
    {
        id: uuid('id').primaryKey().defaultRandom(),
        userId: text('user_id')
            .notNull()
            .references(() => user.id, { onDelete: 'cascade' }),
        scopeKey: text('scope_key').notNull(),
        scope: jsonb('scope').notNull(),
        mutedUntil: timestamp('muted_until', { withTimezone: true }).notNull(),
        createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    },
    (table) => [
        unique('monitor_alert_mute_scope_unique').on(table.userId, table.scopeKey),
        index('monitor_alert_mute_expiry_idx').on(table.mutedUntil),
    ],
)

export const monitorMemorySubject = pgTable(
    'monitor_memory_subject',
    {
        nodeId: uuid('node_id')
            .notNull()
            .references(() => monitorNode.id, { onDelete: 'cascade' }),
        subject: text('subject').notNull(),
        kind: text('kind').notNull(),
        name: text('name').notNull(),
        updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    },
    (table) => [
        primaryKey({ columns: [table.nodeId, table.subject] }),
        index('monitor_memory_subject_updated_idx').on(table.updatedAt),
    ],
)

export const monitorMemoryPoint = pgTable(
    'monitor_memory_point',
    {
        nodeId: uuid('node_id').notNull(),
        subject: text('subject').notNull(),
        bucketAt: timestamp('bucket_at', { withTimezone: true }).notNull(),
        epoch: text('epoch').notNull().default(''),
        bytes: doublePrecision('bytes').notNull(),
        limitBytes: doublePrecision('limit_bytes'),
        replicas: integer('replicas'),
    },
    (table) => [
        primaryKey({ columns: [table.nodeId, table.subject, table.bucketAt] }),
        foreignKey({
            name: 'monitor_memory_point_subject_fk',
            columns: [table.nodeId, table.subject],
            foreignColumns: [monitorMemorySubject.nodeId, monitorMemorySubject.subject],
        }).onDelete('cascade'),
        index('monitor_memory_point_time_idx').on(table.bucketAt),
        check(
            'monitor_memory_point_valid',
            sql`${table.bytes} >= 0 AND (${table.limitBytes} IS NULL OR ${table.limitBytes} > 0) AND (${table.replicas} IS NULL OR ${table.replicas} >= 0)`,
        ),
    ],
)

export const monitorAnomalyRule = pgTable(
    'monitor_anomaly_rule',
    {
        userId: text('user_id')
            .primaryKey()
            .references(() => user.id, { onDelete: 'cascade' }),
        enabled: boolean('enabled').notNull(),
        windowHours: integer('window_hours').notNull(),
        minRSquared: doublePrecision('min_r_squared').notNull(),
        minGrowthBytesPerHour: doublePrecision('min_growth_bytes_per_hour').notNull(),
        minSamples: integer('min_samples').notNull(),
        minCoverage: doublePrecision('min_coverage').notNull(),
        confirmMinutes: integer('confirm_minutes').notNull(),
        noData: text('no_data').notNull(),
        nextEvaluationAt: timestamp('next_evaluation_at', { withTimezone: true }).notNull().defaultNow(),
        updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    },
    (table) => [index('monitor_anomaly_rule_schedule_idx').on(table.enabled, table.nextEvaluationAt)],
)

export const monitorAnomalyWatch = pgTable(
    'monitor_anomaly_watch',
    {
        id: uuid('id').primaryKey().defaultRandom(),
        userId: text('user_id')
            .notNull()
            .references(() => user.id, { onDelete: 'cascade' }),
        nodeId: uuid('node_id')
            .notNull()
            .references(() => monitorNode.id, { onDelete: 'cascade' }),
        processName: text('process_name').notNull(),
        createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    },
    (table) => [
        unique('monitor_anomaly_watch_node_process_unique').on(table.nodeId, table.processName),
        index('monitor_anomaly_watch_user_idx').on(table.userId),
    ],
)

export const monitorBenchmarkRun = pgTable(
    'monitor_benchmark_run',
    {
        id: uuid('id').notNull(),
        userId: text('user_id')
            .notNull()
            .references(() => user.id, { onDelete: 'cascade' }),
        nodeId: uuid('node_id')
            .notNull()
            .references(() => monitorNode.id, { onDelete: 'cascade' }),
        status: text('status').notNull(),
        testVersion: text('test_version'),
        requestedSettings: jsonb('requested_settings').notNull().default({}),
        maxDurationMs: integer('max_duration_ms').notNull(),
        report: jsonb('report'),
        failureCode: text('failure_code'),
        failureMessage: text('failure_message'),
        cancelRequestedAt: timestamp('cancel_requested_at', { withTimezone: true }),
        createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
        startedAt: timestamp('started_at', { withTimezone: true }),
        finishedAt: timestamp('finished_at', { withTimezone: true }),
        leaseUntil: timestamp('lease_until', { withTimezone: true }),
        updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
    },
    (table) => [
        primaryKey({ columns: [table.nodeId, table.id] }),
        index('monitor_benchmark_run_node_created_idx').on(table.nodeId, table.createdAt),
        index('monitor_benchmark_run_user_active_idx')
            .on(table.userId)
            .where(sql`${table.status} IN ('queued','running')`),
        index('monitor_benchmark_run_active_idx')
            .on(table.status, table.leaseUntil)
            .where(sql`${table.status} IN ('queued','running')`),
        check(
            'monitor_benchmark_run_status_valid',
            sql`${table.status} IN ('queued','running','succeeded','failed','cancelled','expired')`,
        ),
        check('monitor_benchmark_run_budget_valid', sql`${table.maxDurationMs} > 0`),
    ],
)

export const monitorCleanupInventory = pgTable('monitor_cleanup_inventory', {
    nodeId: uuid('node_id')
        .primaryKey()
        .references(() => monitorNode.id, { onDelete: 'cascade' }),
    revision: text('revision').notNull(),
    collectedAt: timestamp('collected_at', { withTimezone: true }),
    receivedAt: timestamp('received_at', { withTimezone: true }).notNull(),
    complete: boolean('complete').notNull(),
    engines: jsonb('engines').notNull(),
    systemLog: text('system_log').notNull(),
    summary: jsonb('summary').notNull(),
    resources: jsonb('resources').notNull(),
    /** Compose projects of the host; null for an inventory of an agent that reports version 1. */
    projects: jsonb('projects'),
    /** Image repositories of the host; null for an inventory of an agent that reports version 1. */
    repositories: jsonb('repositories'),
})

export const monitorCleanupJob = pgTable(
    'monitor_cleanup_job',
    {
        id: uuid('id').notNull(),
        userId: text('user_id')
            .notNull()
            .references(() => user.id, { onDelete: 'cascade' }),
        nodeId: uuid('node_id')
            .notNull()
            .references(() => monitorNode.id, { onDelete: 'cascade' }),
        mode: text('mode').notNull(),
        status: text('status').notNull(),
        retryOf: uuid('retry_of'),
        dryRunId: uuid('dry_run_id'),
        inventoryRevision: text('inventory_revision').notNull(),
        failureCode: text('failure_code'),
        failureMessage: text('failure_message'),
        createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
        startedAt: timestamp('started_at', { withTimezone: true }),
        finishedAt: timestamp('finished_at', { withTimezone: true }),
        updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
    },
    (table) => [
        primaryKey({ columns: [table.nodeId, table.id] }),
        index('monitor_cleanup_job_node_created_idx').on(table.nodeId, table.createdAt),
        index('monitor_cleanup_job_active_idx')
            .on(table.status)
            .where(sql`${table.status} IN ('queued','running')`),
        uniqueIndex('monitor_cleanup_job_approval_idx')
            .on(table.nodeId, table.dryRunId)
            .where(sql`${table.dryRunId} IS NOT NULL`),
        check('monitor_cleanup_job_mode_valid', sql`${table.mode} IN ('dryRun','execute')`),
        check(
            'monitor_cleanup_job_status_valid',
            sql`${table.status} IN ('queued','running','succeeded','partial','failed','expired','cancelled')`,
        ),
    ],
)

export const monitorCleanupItem = pgTable(
    'monitor_cleanup_item',
    {
        nodeId: uuid('node_id').notNull(),
        jobId: uuid('job_id').notNull(),
        itemId: text('item_id').notNull(),
        position: integer('position').notNull(),
        kind: text('kind').notNull(),
        name: text('name').notNull(),
        instance: text('instance').notNull(),
        status: text('status').notNull().default('pending'),
        attempts: integer('attempts').notNull().default(0),
        retryable: boolean('retryable').notNull().default(false),
        estimatedBytes: doublePrecision('estimated_bytes'),
        reclaimedBytes: doublePrecision('reclaimed_bytes'),
        reclaimedExact: boolean('reclaimed_exact').notNull().default(false),
        /** Compose project of the object at selection time; used for the 5-minute compose restart grace window. */
        composeProject: text('compose_project'),
        message: text('message'),
        updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
    },
    (table) => [
        primaryKey({ columns: [table.nodeId, table.jobId, table.itemId] }),
        foreignKey({
            name: 'monitor_cleanup_item_job_fk',
            columns: [table.nodeId, table.jobId],
            foreignColumns: [monitorCleanupJob.nodeId, monitorCleanupJob.id],
        }).onDelete('cascade'),
        check(
            'monitor_cleanup_item_status_valid',
            sql`${table.status} IN ('pending','removed','wouldRemove','skippedInUse','skippedMissing','unsupported','failed','cancelled')`,
        ),
        check('monitor_cleanup_item_attempts_valid', sql`${table.attempts} >= 0`),
    ],
)

export const monitorCleanupProtection = pgTable(
    'monitor_cleanup_protection',
    {
        id: uuid('id').primaryKey().defaultRandom(),
        userId: text('user_id')
            .notNull()
            .references(() => user.id, { onDelete: 'cascade' }),
        nodeId: uuid('node_id')
            .notNull()
            .references(() => monitorNode.id, { onDelete: 'cascade' }),
        kind: text('kind').notNull(),
        value: text('value').notNull(),
        label: text('label'),
        createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    },
    (table) => [
        unique('monitor_cleanup_protection_node_kind_value_unique').on(table.nodeId, table.kind, table.value),
        index('monitor_cleanup_protection_node_idx').on(table.nodeId, table.createdAt),
        check(
            'monitor_cleanup_protection_kind_valid',
            sql`${table.kind} IN ('item','imageRepository','composeProjectVolume')`,
        ),
        check('monitor_cleanup_protection_value_valid', sql`length(${table.value}) BETWEEN 1 AND 300`),
    ],
)

export const monitorCleanupObservation = pgTable(
    'monitor_cleanup_observation',
    {
        nodeId: uuid('node_id')
            .notNull()
            .references(() => monitorNode.id, { onDelete: 'cascade' }),
        key: text('key').notNull(),
        kind: text('kind').notNull(),
        displayName: text('display_name').notNull(),
        firstSeenAt: timestamp('first_seen_at', { withTimezone: true }).notNull(),
        lastSeenAt: timestamp('last_seen_at', { withTimezone: true }).notNull(),
    },
    (table) => [
        primaryKey({ columns: [table.nodeId, table.key] }),
        index('monitor_cleanup_observation_node_last_seen_idx').on(table.nodeId, table.lastSeenAt),
        check('monitor_cleanup_observation_kind_valid', sql`${table.kind} IN ('image','volume','container')`),
        check('monitor_cleanup_observation_key_valid', sql`length(${table.key}) BETWEEN 1 AND 840`),
    ],
)

export const monitorCleanupRegret = pgTable(
    'monitor_cleanup_regret',
    {
        id: uuid('id').primaryKey().defaultRandom(),
        nodeId: uuid('node_id')
            .notNull()
            .references(() => monitorNode.id, { onDelete: 'cascade' }),
        kind: text('kind').notNull(),
        pattern: text('pattern').notNull(),
        displayName: text('display_name'),
        count: integer('count').notNull().default(1),
        removedJobId: uuid('removed_job_id'),
        composeProject: text('compose_project'),
        lastRemovedAt: timestamp('last_removed_at', { withTimezone: true }).notNull(),
        lastReappearedAt: timestamp('last_reappeared_at', { withTimezone: true }).notNull(),
    },
    (table) => [
        unique('monitor_cleanup_regret_node_kind_pattern_unique').on(table.nodeId, table.kind, table.pattern),
        index('monitor_cleanup_regret_node_reappeared_idx').on(table.nodeId, table.lastReappearedAt),
        check('monitor_cleanup_regret_kind_valid', sql`${table.kind} IN ('image','volume')`),
        check('monitor_cleanup_regret_pattern_valid', sql`length(${table.pattern}) BETWEEN 1 AND 300`),
        check('monitor_cleanup_regret_count_valid', sql`${table.count} >= 1`),
    ],
)

export const monitorCleanupChoice = pgTable(
    'monitor_cleanup_choice',
    {
        id: uuid('id').primaryKey().defaultRandom(),
        userId: text('user_id')
            .notNull()
            .references(() => user.id, { onDelete: 'cascade' }),
        nodeId: uuid('node_id')
            .notNull()
            .references(() => monitorNode.id, { onDelete: 'cascade' }),
        kind: text('kind').notNull(),
        value: text('value').notNull(),
        label: text('label'),
        untickCount: integer('untick_count').notNull().default(1),
        dismissed: boolean('dismissed').notNull().default(false),
        lastUntickedAt: timestamp('last_unticked_at', { withTimezone: true }).notNull(),
        createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    },
    (table) => [
        unique('monitor_cleanup_choice_user_node_kind_value_unique').on(
            table.userId,
            table.nodeId,
            table.kind,
            table.value,
        ),
        index('monitor_cleanup_choice_user_node_idx').on(table.userId, table.nodeId, table.untickCount),
        check(
            'monitor_cleanup_choice_kind_valid',
            sql`${table.kind} IN ('item','imageRepository','composeProjectVolume')`,
        ),
        check('monitor_cleanup_choice_value_valid', sql`length(${table.value}) BETWEEN 1 AND 300`),
        check('monitor_cleanup_choice_untick_count_valid', sql`${table.untickCount} >= 0`),
    ],
)

const nodeReference = () =>
    uuid('node_id')
        .notNull()
        .references(() => monitorNode.id, { onDelete: 'cascade' })

export const monitorDriftState = pgTable(
    'monitor_drift_state',
    {
        nodeId: nodeReference(),
        scope: text('scope').notNull(),
        facts: jsonb('facts').notNull().default({}),
        baselineComplete: boolean('baseline_complete').notNull().default(false),
        completeAt: timestamp('complete_at', { withTimezone: true }),
        updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    },
    (table) => [
        primaryKey({ columns: [table.nodeId, table.scope] }),
        check('monitor_drift_state_scope', sql`${table.scope} IN ('host', 'workloads')`),
    ],
)

export const monitorDriftEvent = pgTable(
    'monitor_drift_event',
    {
        id: bigint('id', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
        nodeId: nodeReference(),
        scope: text('scope').notNull(),
        category: text('category').notNull(),
        subject: text('subject'),
        attribute: text('attribute').notNull(),
        change: text('change').notNull(),
        oldValue: text('old_value'),
        newValue: text('new_value'),
        detectedAt: timestamp('detected_at', { withTimezone: true }).notNull(),
    },
    (table) => [
        index('monitor_drift_event_node_idx').on(table.nodeId, table.detectedAt),
        check('monitor_drift_event_change', sql`${table.change} IN ('changed', 'added', 'removed')`),
    ],
)

export const monitorAuditBucket = pgTable(
    'monitor_audit_bucket',
    {
        nodeId: nodeReference(),
        bucketStart: timestamp('bucket_start', { withTimezone: true }).notNull(),
        kind: text('kind').notNull(),
        service: text('service').notNull().default(''),
        bucketSeconds: integer('bucket_seconds').notNull(),
        count: integer('count').notNull(),
    },
    (table) => [
        primaryKey({ columns: [table.nodeId, table.bucketStart, table.kind, table.service] }),
        check('monitor_audit_bucket_count', sql`${table.count} >= 0`),
    ],
)

export const monitorAuditState = pgTable('monitor_audit_state', {
    nodeId: uuid('node_id')
        .primaryKey()
        .references(() => monitorNode.id, { onDelete: 'cascade' }),
    coverage: text('coverage'),
    eventsStatus: text('events_status').notNull(),
    journalStatus: text('journal_status'),
    authlogStatus: text('authlog_status'),
    eventlogStatus: text('eventlog_status'),
    unifiedlogStatus: text('unifiedlog_status'),
    eventsReason: text('events_reason'),
    lastOkAt: timestamp('last_ok_at', { withTimezone: true }),
    bucketSeconds: integer('bucket_seconds'),
    eventsDropped: integer('events_dropped').notNull().default(0),
    sessionsStatus: text('sessions_status'),
    sessionsSource: text('sessions_source'),
    sessionsTotal: integer('sessions_total'),
    sessionsRemote: integer('sessions_remote'),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
})

export const monitorAuditRule = pgTable(
    'monitor_audit_rule',
    {
        id: uuid('id').primaryKey().defaultRandom(),
        userId: text('user_id')
            .notNull()
            .references(() => user.id, { onDelete: 'cascade' }),
        kinds: text('kinds').array().notNull(),
        services: text('services').array().notNull().default([]),
        threshold: integer('threshold').notNull(),
        windowMinutes: integer('window_minutes').notNull(),
        nodeId: uuid('node_id').references(() => monitorNode.id, { onDelete: 'cascade' }),
        noData: text('no_data').notNull().default('keep'),
        enabled: boolean('enabled').notNull().default(true),
        createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
        updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    },
    (table) => [
        index('monitor_audit_rule_owner_idx').on(table.userId),
        check('monitor_audit_rule_threshold', sql`${table.threshold} > 0`),
        check('monitor_audit_rule_window', sql`${table.windowMinutes} > 0`),
        check('monitor_audit_rule_kinds', sql`cardinality(${table.kinds}) > 0`),
    ],
)

export const monitorUptimeCheck = pgTable(
    'monitor_uptime_check',
    {
        id: uuid('id').primaryKey().defaultRandom(),
        nodeId: nodeReference(),
        name: text('name').notNull(),
        kind: text('kind'),
        target: text('target'),
        state: text('state').notNull(),
        stateSince: timestamp('state_since', { withTimezone: true }),
        checkedAt: timestamp('checked_at', { withTimezone: true }).notNull(),
        sourceAt: timestamp('source_at', { withTimezone: true }).notNull(),
        receivedAt: timestamp('received_at', { withTimezone: true }).notNull(),
        latencyMs: integer('latency_ms'),
        httpStatus: integer('http_status'),
        tlsError: text('tls_error'),
        certNotAfter: timestamp('cert_not_after', { withTimezone: true }),
        consecutiveFailures: integer('consecutive_failures').notNull().default(0),
        staleAfterSeconds: integer('stale_after_seconds').notNull(),
    },
    (table) => [
        unique('monitor_uptime_check_name_unique').on(table.nodeId, table.name),
        check('monitor_uptime_check_state', sql`${table.state} IN ('up', 'down')`),
    ],
)

export const monitorUptimeResult = pgTable(
    'monitor_uptime_result',
    {
        checkId: uuid('check_id')
            .notNull()
            .references(() => monitorUptimeCheck.id, { onDelete: 'cascade' }),
        sourceAt: timestamp('source_at', { withTimezone: true }).notNull(),
        checkedAt: timestamp('checked_at', { withTimezone: true }).notNull(),
        state: text('state').notNull(),
        latencyMs: integer('latency_ms'),
        httpStatus: integer('http_status'),
        tlsError: text('tls_error'),
    },
    (table) => [
        primaryKey({ columns: [table.checkId, table.sourceAt] }),
        index('monitor_uptime_result_time_idx').on(table.checkId, table.checkedAt),
    ],
)

export const monitorUptimeEvent = pgTable(
    'monitor_uptime_event',
    {
        id: bigint('id', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
        checkId: uuid('check_id')
            .notNull()
            .references(() => monitorUptimeCheck.id, { onDelete: 'cascade' }),
        nodeId: nodeReference(),
        kind: text('kind').notNull(),
        at: timestamp('at', { withTimezone: true }).notNull(),
        detail: text('detail'),
    },
    (table) => [
        index('monitor_uptime_event_node_idx').on(table.nodeId, table.at),
        index('monitor_uptime_event_check_idx').on(table.checkId, table.at),
    ],
)

export const monitorUptimeRule = pgTable(
    'monitor_uptime_rule',
    {
        id: uuid('id').primaryKey().defaultRandom(),
        userId: text('user_id')
            .notNull()
            .references(() => user.id, { onDelete: 'cascade' }),
        kind: text('kind').notNull(),
        threshold: integer('threshold').notNull(),
        nodeId: uuid('node_id').references(() => monitorNode.id, { onDelete: 'cascade' }),
        checkName: text('check_name'),
        noData: text('no_data').notNull().default('keep'),
        enabled: boolean('enabled').notNull().default(true),
        createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
        updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    },
    (table) => [
        index('monitor_uptime_rule_owner_idx').on(table.userId),
        check('monitor_uptime_rule_kind', sql`${table.kind} IN ('tls-expiry', 'check-down')`),
        check('monitor_uptime_rule_threshold', sql`${table.threshold} > 0`),
    ],
)

export const monitorServiceMap = pgTable('monitor_service_map', {
    nodeId: uuid('node_id')
        .primaryKey()
        .references(() => monitorNode.id, { onDelete: 'cascade' }),
    state: text('state').notNull(),
    partial: boolean('partial').notNull().default(false),
    graph: jsonb('graph'),
    graphHash: text('graph_hash'),
    snapshotId: bigint('snapshot_id', { mode: 'number' }),
    engines: jsonb('engines').notNull().default([]),
    collectedAt: timestamp('collected_at', { withTimezone: true }),
    receivedAt: timestamp('received_at', { withTimezone: true }).notNull(),
})

export const monitorServiceMapSnapshot = pgTable(
    'monitor_service_map_snapshot',
    {
        id: bigint('id', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
        nodeId: nodeReference(),
        collectedAt: timestamp('collected_at', { withTimezone: true }),
        receivedAt: timestamp('received_at', { withTimezone: true }).notNull(),
        graphHash: text('graph_hash').notNull(),
        nodeCount: integer('node_count').notNull(),
        edgeCount: integer('edge_count').notNull(),
        partial: boolean('partial').notNull().default(false),
        graph: jsonb('graph').notNull(),
        engines: jsonb('engines').notNull().default([]),
    },
    (table) => [index('monitor_service_map_snapshot_node_idx').on(table.nodeId, table.id)],
)
