import { sql } from 'drizzle-orm'
import {
    boolean,
    char,
    check,
    customType,
    doublePrecision,
    index,
    integer,
    jsonb,
    numeric,
    pgTable,
    primaryKey,
    text,
    timestamp,
    unique,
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
    },
    (table) => [index('monitor_node_owner_idx').on(table.userId)],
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
    },
    (table) => [primaryKey({ columns: [table.userId, table.channel] })],
)
