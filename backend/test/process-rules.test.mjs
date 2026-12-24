import assert from 'node:assert/strict'
import test from 'node:test'
import { BadRequestException, NotFoundException } from '@nestjs/common'
import { PROCESS_RULE_MAX_RULES } from '@fullstack-starter/shared'
import { formatAlertEvent } from '../dist/monitor/alerts/alert-message.js'
import { INITIAL_ALERT_STATE, advanceAlert } from '../dist/monitor/alerts/state-machine.js'
import {
    EMPTY_RESTART_STATE,
    advanceRestartState,
    evaluateProcessRule,
    parseRestartState,
    processRuleKey,
} from '../dist/monitor/processes/process-rule-targets.js'
import { ProcessRulesService } from '../dist/monitor/processes/process-rules.service.js'
import { ProcessRulesStore } from '../dist/monitor/processes/process-rules.store.js'
import { ProcessRuleWorker } from '../dist/monitor/processes/process-rule-worker.service.js'
import { MonitorService } from '../dist/monitor/monitor.service.js'

const RULE_ID = '11111111-1111-4111-8111-111111111111'
const NODE_ID = '22222222-2222-4222-8222-222222222222'
const OTHER_NODE_ID = '33333333-3333-4333-8333-333333333333'
const MINUTE = 60_000
const GIB = 1024 ** 3
const BASE = Date.parse('2026-12-24T12:00:00Z')

function makeRule(overrides = {}) {
    return {
        id: RULE_ID,
        nodeId: NODE_ID,
        processName: 'postgres',
        kind: 'notRunning',
        threshold: null,
        durationMinutes: 1,
        noData: 'keep',
        confirmed: false,
        seenAt: null,
        restartState: { ...EMPTY_RESTART_STATE },
        ...overrides,
    }
}

function makeFacts(at, processes, overrides = {}) {
    return {
        nodeId: NODE_ID,
        nodeName: 'web-1',
        platform: 'linux',
        lastSeen: new Date(at - 2_000),
        refreshIntervalMs: 2_000,
        section: {
            status: 'ok',
            tier: 'medium',
            collectedAt: new Date(at - 2_000),
            intervalMs: 10_000,
        },
        payload: {
            complete: true,
            processes,
        },
        ...overrides,
    }
}

function runSequence(rule, steps) {
    let state = INITIAL_ALERT_STATE
    let currentRule = rule
    const effects = []
    for (const { at, facts } of steps) {
        const res = evaluateProcessRule(currentRule, facts, at)
        if (res.markSeenAt) currentRule = { ...currentRule, seenAt: res.markSeenAt }
        if (res.nextRestartState) currentRule = { ...currentRule, restartState: res.nextRestartState }
        if (!res.target) continue
        const observation = res.target.observe(state.state, at)
        const advanced = advanceAlert(state, observation, res.target.params)
        state = advanced.state
        for (const eff of advanced.effects) {
            effects.push({
                ...eff,
                ruleName: res.target.ruleName,
                detail: observation.detail,
                message: formatAlertEvent({
                    rule: res.target.rule,
                    ruleName: res.target.ruleName,
                    transition: eff.transition,
                    cause: eff.cause,
                    nodeName: res.target.nodeName,
                    detail: observation.detail,
                }),
            })
        }
    }
    return { state, rule: currentRule, effects }
}

test('idle process outside top 200 stopped produces exactly 1 alert and 1 recovery', () => {
    const running = [{ name: 'postgres', instances: 1, cpu: 0.05, memory: 64 * 1024 ** 2, starts: 0 }]
    const stopped = [{ name: 'postgres', instances: 0, cpu: 0, memory: 0, starts: 0 }]
    const result = runSequence(makeRule({ durationMinutes: 1 }), [
        // Observed running first -> sets seenAt automatically
        { at: BASE, facts: makeFacts(BASE, running) },
        // Stopped at +30s -> pending
        { at: BASE + 30_000, facts: makeFacts(BASE + 30_000, stopped) },
        // Still stopped at +60s -> pending (only 30s elapsed between breached observations)
        { at: BASE + 60_000, facts: makeFacts(BASE + 60_000, stopped) },
        // Still stopped at +90s -> fires (60s >= 1m)
        { at: BASE + 90_000, facts: makeFacts(BASE + 90_000, stopped) },
        // Still stopped at +120s -> already firing, no duplicate alert
        { at: BASE + 120_000, facts: makeFacts(BASE + 120_000, stopped) },
        // Starts again at +150s -> exactly 1 recovery
        { at: BASE + 150_000, facts: makeFacts(BASE + 150_000, running) },
        // Still running at +180s -> no duplicate recovery
        { at: BASE + 180_000, facts: makeFacts(BASE + 180_000, running) },
    ])

    assert.ok(result.rule.seenAt instanceof Date)
    assert.equal(result.effects.length, 2)
    assert.equal(result.effects[0].transition, 'firing')
    assert.match(result.effects[0].message.title, /postgres/)
    assert.match(result.effects[0].message.body, /`postgres` is not running/)
    assert.match(result.effects[0].message.body, /web-1/)
    assert.equal(result.effects[1].transition, 'resolved')
    assert.match(result.effects[1].message.body, /`postgres` is running/)
})

test('offline, stale, revoked, missing, incomplete, or unwatched sections emit noData and never fire notRunning', () => {
    const rule = makeRule({ seenAt: new Date(BASE - 10 * MINUTE), durationMinutes: 1, noData: 'keep' })
    const stopped = [{ name: 'postgres', instances: 0, cpu: 0, memory: 0, starts: 0 }]

    const scenarios = [
        // Node offline
        makeFacts(BASE, stopped, { lastSeen: new Date(BASE - 5 * MINUTE) }),
        // Node never seen
        makeFacts(BASE, stopped, { lastSeen: null }),
        // Section missing
        makeFacts(BASE, stopped, { section: null, payload: null }),
        // Section stale (> 3 * 10s = 30s)
        makeFacts(BASE, stopped, {
            section: { status: 'ok', tier: 'medium', collectedAt: new Date(BASE - 60_000), intervalMs: 10_000 },
        }),
        // Section denied (revoked allow_task_management)
        makeFacts(BASE, stopped, {
            section: { status: 'denied', tier: 'medium', collectedAt: new Date(BASE - 2_000), intervalMs: 10_000 },
        }),
        // Section incomplete (complete: false)
        makeFacts(BASE, stopped, { payload: { complete: false, processes: stopped } }),
        // Watched process absent from snapshot (agent has not received updated watch list yet)
        makeFacts(BASE, [{ name: 'other', instances: 1, cpu: 1, memory: 1024, starts: 0 }]),
    ]

    for (const facts of scenarios) {
        const evaluation = evaluateProcessRule(rule, facts, BASE)
        assert.ok(evaluation.target, 'target should be emitted so engine applies noData policy')
        const obs = evaluation.target.observe('ok', BASE)
        assert.equal(obs.kind, 'unknown')
    }

    // Even across many consecutive no-data ticks, keep policy never fires notRunning.
    const result = runSequence(
        rule,
        [0, 30_000, 60_000, 90_000, 120_000].map((offset) => ({
            at: BASE + offset,
            facts: makeFacts(BASE + offset, stopped, { payload: { complete: false, processes: stopped } }),
        })),
    )
    assert.equal(result.effects.length, 0)
    assert.equal(result.state.state, 'ok')
})

test('typo guard prevents notRunning from firing until seen running or confirmed', () => {
    const stoppedTypo = [{ name: 'postgrs', instances: 0, cpu: 0, memory: 0, starts: 0 }]
    // Even with noData: 'fire', typo guard suppresses evaluation when !seenAt && !confirmed.
    const unconfirmed = makeRule({ processName: 'postgrs', seenAt: null, confirmed: false, noData: 'fire' })
    const res1 = evaluateProcessRule(unconfirmed, makeFacts(BASE, stoppedTypo), BASE)
    assert.equal(res1.target, null)
    assert.equal(res1.markSeenAt, null)

    // Confirmed rule fires immediately once sustained even with seenAt === null.
    const confirmed = makeRule({ processName: 'postgrs', seenAt: null, confirmed: true, durationMinutes: 1 })
    const confirmedResult = runSequence(confirmed, [
        { at: BASE, facts: makeFacts(BASE, stoppedTypo) },
        { at: BASE + 60_000, facts: makeFacts(BASE + 60_000, stoppedTypo) },
    ])
    assert.equal(confirmedResult.effects.length, 1)
    assert.equal(confirmedResult.effects[0].transition, 'firing')
})

test('platform matching is case-sensitive on linux and case-insensitive on macOS and Windows', () => {
    const rule = makeRule({ processName: 'Postgres', seenAt: new Date(BASE - MINUTE) })
    const lower = [{ name: 'postgres', instances: 1, cpu: 1, memory: 1024, starts: 0 }]

    const linuxEval = evaluateProcessRule(rule, makeFacts(BASE, lower, { platform: 'linux' }), BASE)
    assert.equal(linuxEval.target.observe('ok', BASE).kind, 'unknown')

    const macEval = evaluateProcessRule(rule, makeFacts(BASE, lower, { platform: 'macos' }), BASE)
    assert.equal(macEval.target.observe('ok', BASE).kind, 'healthy')

    const winEval = evaluateProcessRule(rule, makeFacts(BASE, lower, { platform: 'windows' }), BASE)
    assert.equal(winEval.target.observe('ok', BASE).kind, 'healthy')
})

test('cpuAbove ignores short peaks below durationMinutes and fires when sustained', () => {
    const rule = makeRule({
        processName: 'node',
        kind: 'cpuAbove',
        threshold: 90,
        durationMinutes: 10,
    })
    const hot = [{ name: 'node', instances: 1, cpu: 150, memory: 200 * 1024 ** 2, starts: 0 }]
    const cool = [{ name: 'node', instances: 1, cpu: 20, memory: 200 * 1024 ** 2, starts: 0 }]

    // 4-minute spike drops back down -> zero alerts.
    const spike = runSequence(rule, [
        { at: BASE, facts: makeFacts(BASE, hot) },
        { at: BASE + 2 * MINUTE, facts: makeFacts(BASE + 2 * MINUTE, hot) },
        { at: BASE + 4 * MINUTE, facts: makeFacts(BASE + 4 * MINUTE, hot) },
        { at: BASE + 6 * MINUTE, facts: makeFacts(BASE + 6 * MINUTE, cool) },
    ])
    assert.equal(spike.effects.length, 0)
    assert.equal(spike.state.state, 'ok')

    // Sustained 10 minutes (3-min spacing <= 5-min maxGapMs) -> 1 alert then 1 recovery.
    const sustained = runSequence(rule, [
        { at: BASE, facts: makeFacts(BASE, hot) },
        { at: BASE + 3 * MINUTE, facts: makeFacts(BASE + 3 * MINUTE, hot) },
        { at: BASE + 6 * MINUTE, facts: makeFacts(BASE + 6 * MINUTE, hot) },
        { at: BASE + 9 * MINUTE, facts: makeFacts(BASE + 9 * MINUTE, hot) },
        { at: BASE + 12 * MINUTE, facts: makeFacts(BASE + 12 * MINUTE, hot) },
        { at: BASE + 15 * MINUTE, facts: makeFacts(BASE + 15 * MINUTE, cool) },
    ])
    assert.equal(sustained.effects.length, 2)
    assert.equal(sustained.effects[0].transition, 'firing')
    assert.match(sustained.effects[0].message.body, /`node` CPU above 90%/)
    assert.equal(sustained.effects[1].transition, 'resolved')
})

test('memoryAbove fires after sustained breach and recovers when below threshold', () => {
    const rule = makeRule({
        processName: 'java',
        kind: 'memoryAbove',
        threshold: 4 * GIB,
        durationMinutes: 5,
    })
    const over = [{ name: 'java', instances: 1, cpu: 10, memory: Math.round(4.5 * GIB), starts: 0 }]
    const under = [{ name: 'java', instances: 1, cpu: 10, memory: Math.round(2.0 * GIB), starts: 0 }]

    const result = runSequence(rule, [
        { at: BASE, facts: makeFacts(BASE, over) },
        { at: BASE + 3 * MINUTE, facts: makeFacts(BASE + 3 * MINUTE, over) },
        { at: BASE + 6 * MINUTE, facts: makeFacts(BASE + 6 * MINUTE, over) },
        { at: BASE + 9 * MINUTE, facts: makeFacts(BASE + 9 * MINUTE, under) },
    ])
    assert.equal(result.effects.length, 2)
    assert.equal(result.effects[0].transition, 'firing')
    assert.match(result.effects[0].message.body, /`java` memory above 4\.0 GiB \(4\.5 GiB\)/)
    assert.equal(result.effects[1].transition, 'resolved')
})

test('restarting accumulates starts deltas without double-counting and recovers after window expires', () => {
    const rule = makeRule({
        processName: 'worker',
        kind: 'restarting',
        threshold: 3,
        durationMinutes: 10,
    })
    const snap = (starts) => [{ name: 'worker', instances: 1, cpu: 5, memory: 10 * 1024 ** 2, starts }]

    // Same collectedAt evaluated twice must not double-count starts.
    const sameFacts = makeFacts(BASE, snap(2))
    const once = advanceRestartState(EMPTY_RESTART_STATE, snap(2)[0], sameFacts.section.collectedAt, 10, BASE)
    const twice = advanceRestartState(once.state, snap(2)[0], sameFacts.section.collectedAt, 10, BASE + 10_000)
    assert.equal(once.state.events.length, 2)
    assert.equal(twice.state.events.length, 2)
    assert.equal(twice.changed, false)
    assert.deepEqual(parseRestartState([BASE - 1000, BASE]).events, [BASE - 1000, BASE])

    const result = runSequence(rule, [
        // 2 restarts at t=0 -> below threshold (3)
        { at: BASE, facts: makeFacts(BASE, snap(2)) },
        // Same snapshot at t=5s -> still 2 restarts, must NOT fire!
        { at: BASE + 5_000, facts: sameFacts },
        // 1 more restart at t=2m -> total 3 restarts in 10m window -> FIRES!
        { at: BASE + 2 * MINUTE, facts: makeFacts(BASE + 2 * MINUTE, snap(1)) },
        // At t=11m, the 2 restarts from t=0 expired -> 1 remaining (< 3) -> RECOVERS!
        { at: BASE + 11 * MINUTE, facts: makeFacts(BASE + 11 * MINUTE, snap(0)) },
    ])
    assert.equal(result.effects.length, 2)
    assert.equal(result.effects[0].transition, 'firing')
    assert.match(result.effects[0].message.body, /`worker` restarted 3 times in 10 min/)
    assert.equal(result.effects[1].transition, 'resolved')
})

test('alert messages sanitize untrusted process names and include the process name on no-data', () => {
    const key = processRuleKey(RULE_ID, NODE_ID)
    const msg = formatAlertEvent({
        rule: key,
        ruleName: 'Process · pg\u202e\nctrl',
        transition: 'firing',
        cause: 'no-data',
        nodeName: 'web-1',
    })
    assert.equal(msg.title, 'Process · pg  ctrl alert')
    assert.match(msg.body, /No data received for Process · pg {2}ctrl/)
    assert.doesNotMatch(msg.title, /[\u202e\n]/)
    assert.doesNotMatch(msg.body, /[\u202e\n]/)
})

test('ProcessRuleWorker registers watch provider with MonitorService using (nodeId, client) order', async () => {
    const calls = []
    const db = {
        pool: {
            query: async (sql, params) => {
                calls.push({ sql, params })
                return { rows: [{ process_name: 'postgres' }, { process_name: 'redis' }] }
            },
        },
    }
    const store = new ProcessRulesStore(db)
    const monitor = new MonitorService(db, { remember() {}, forget() {}, setInterval() {} }, {}, {})
    const moduleRef = {
        get: (token) => (token === MonitorService ? monitor : undefined),
    }
    const worker = new ProcessRuleWorker(db, store, { apply: async () => ({ events: 0, delivered: 0 }) }, moduleRef)
    // Register watch provider without starting the background interval timer.
    worker.onModuleInit()
    worker.onModuleDestroy()

    const mockClient = {
        query: async (sql, params) => {
            calls.push({ sql, params })
            if (sql.includes('monitor_anomaly_watch')) return { rows: [{ process_name: 'nginx' }] }
            return { rows: [{ process_name: 'postgres' }, { process_name: 'redis' }] }
        },
    }
    const names = await monitor.processWatchesForNode(mockClient, NODE_ID)
    assert.deepEqual(names, ['nginx', 'postgres', 'redis'])
    const ruleQuery = calls.find((c) => c.sql.includes('SELECT DISTINCT process_name FROM monitor_process_rule'))
    assert.ok(ruleQuery)
    assert.equal(ruleQuery.params[0], NODE_ID)
})

test('ProcessRulesService enforces cross-account node ownership, rule cap, and incident cleanup', async () => {
    const ownedNodes = new Map([
        [`user-a:${NODE_ID}`, { id: NODE_ID, name: 'web-1' }],
        [`user-b:${OTHER_NODE_ID}`, { id: OTHER_NODE_ID, name: 'other-1' }],
    ])
    const rows = new Map()
    const retired = []
    const discarded = []

    const pool = {
        query: async (sql, params = []) => {
            if (sql.startsWith('SELECT id, name FROM monitor_node')) {
                const key = `${params[1]}:${params[0]}`
                const node = ownedNodes.get(key)
                return { rows: node ? [node] : [], rowCount: node ? 1 : 0 }
            }
            if (sql.includes('FROM monitor_alert_state')) {
                return { rows: [{ rule_key: processRuleKey(RULE_ID, NODE_ID) }] }
            }
            return { rows: [], rowCount: 0 }
        },
        connect: async () => ({
            query: async () => ({ rows: [], rowCount: 0 }),
            release() {},
        }),
    }
    const store = {
        list: async (userId) => [...rows.values()].filter((r) => r.user_id === userId),
        find: async (userId, id) => {
            const row = rows.get(id)
            return row && row.user_id === userId ? row : null
        },
        countForUser: async (_client, userId) => [...rows.values()].filter((r) => r.user_id === userId).length,
        insert: async (_client, userId, values) => {
            const now = new Date(BASE)
            const rec = {
                id: RULE_ID,
                user_id: userId,
                node_id: values.nodeId,
                process_name: values.processName,
                kind: values.kind,
                threshold: values.threshold,
                duration_minutes: values.durationMinutes,
                no_data: values.noData,
                enabled: values.enabled,
                confirmed: values.confirmed,
                seen_at: null,
                restart_timestamps: { lastCollectedAt: null, events: [] },
                created_at: now,
                updated_at: now,
            }
            rows.set(rec.id, rec)
            return rec
        },
        update: async (userId, id, values) => {
            const existing = rows.get(id)
            if (!existing || existing.user_id !== userId) return null
            const updated = {
                ...existing,
                node_id: values.nodeId,
                process_name: values.processName,
                kind: values.kind,
                threshold: values.threshold,
                duration_minutes: values.durationMinutes,
                no_data: values.noData,
                enabled: values.enabled,
                confirmed: values.confirmed,
                seen_at: values.resetSeen ? null : existing.seen_at,
                restart_timestamps: values.resetRestarts
                    ? { lastCollectedAt: null, events: [] }
                    : existing.restart_timestamps,
                updated_at: new Date(BASE + 1_000),
            }
            rows.set(id, updated)
            return updated
        },
        remove: async (userId, id) => {
            const existing = rows.get(id)
            if (existing && existing.user_id === userId) rows.delete(id)
        },
    }
    const engine = {
        retire: async (_userId, keys) => {
            retired.push(...keys)
            return { events: 0, delivered: 0 }
        },
        discard: async (_userId, key) => {
            discarded.push(key)
        },
    }

    const service = new ProcessRulesService({ pool }, store, engine)

    // Cross-account create and list must be rejected with 404.
    await assert.rejects(
        () =>
            service.create('user-a', {
                kind: 'notRunning',
                nodeId: OTHER_NODE_ID,
                processName: 'postgres',
                threshold: null,
                durationMinutes: 1,
                noData: 'keep',
                enabled: true,
                confirmed: false,
            }),
        NotFoundException,
    )
    await assert.rejects(() => service.list('user-a', OTHER_NODE_ID), NotFoundException)

    // Creating on owned node succeeds.
    const created = await service.create('user-a', {
        kind: 'notRunning',
        nodeId: NODE_ID,
        processName: 'postgres',
        threshold: null,
        durationMinutes: 1,
        noData: 'keep',
        enabled: true,
        confirmed: false,
    })
    assert.equal(created.nodeId, NODE_ID)
    assert.equal(created.processName, 'postgres')

    // User B cannot update or delete User A's rule.
    await assert.rejects(() => service.update('user-b', RULE_ID, { enabled: false }), NotFoundException)
    await assert.rejects(() => service.remove('user-b', RULE_ID), NotFoundException)

    // User A cannot move rule onto User B's node.
    await assert.rejects(() => service.update('user-a', RULE_ID, { nodeId: OTHER_NODE_ID }), NotFoundException)

    // Disabling closes incidents; renaming process resets seenAt and closes incidents.
    rows.get(RULE_ID).seen_at = new Date(BASE)
    const renamed = await service.update('user-a', RULE_ID, { processName: 'redis' })
    assert.equal(renamed.seenAt, null)
    assert.equal(retired.length, 1)

    // Deleting closes and forgets incidents.
    await service.remove('user-a', RULE_ID)
    assert.equal(discarded.length, 1)
    assert.equal(rows.size, 0)

    // Account cap enforced at PROCESS_RULE_MAX_RULES.
    for (let i = 0; i < PROCESS_RULE_MAX_RULES; i += 1) {
        rows.set(`cap-${i}`, { user_id: 'user-a' })
    }
    await assert.rejects(
        () =>
            service.create('user-a', {
                kind: 'notRunning',
                nodeId: NODE_ID,
                processName: 'postgres',
                threshold: null,
                durationMinutes: 1,
                noData: 'keep',
                enabled: true,
                confirmed: false,
            }),
        BadRequestException,
    )
})
