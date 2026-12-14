import 'reflect-metadata'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { Logger, Module, UnauthorizedException } from '@nestjs/common'
import { APP_GUARD, DiscoveryModule, NestFactory } from '@nestjs/core'
import { Pool } from 'pg'
import {
    AccountDriftSchema,
    AccountUptimeSchema,
    AuditRuleListSchema,
    AuditRuleSchema,
    NodeAuditEventsSchema,
    NodeAuditSummarySchema,
    NodeDriftSchema,
    NodeServiceMapSchema,
    NodeUptimeSchema,
    ServiceMapComparisonSchema,
    ServiceMapSnapshotListSchema,
    UptimeEventListSchema,
    UptimeHistorySchema,
    UptimeRuleListSchema,
    UptimeRuleSchema,
} from '@fullstack-starter/shared'
import { DatabaseModule } from '../../dist/database/database.module.js'
import { runMigrations } from '../../dist/database/migrations.js'
import { AuditModule } from '../../dist/monitor/audit-events/audit.module.js'
import { DriftModule } from '../../dist/monitor/drift/drift.module.js'
import { NodeControlStore } from '../../dist/monitor/control/node-control-store.js'
import { MonitorModule } from '../../dist/monitor/monitor.module.js'
import { OptInGate } from '../../dist/monitor/sections/opt-in-gate.js'
import { SectionDrops } from '../../dist/monitor/sections/section-drops.js'
import { SECTION_POLICY, sectionPolicyFromEnvironment } from '../../dist/monitor/sections/section-policy.js'
import { SampleSectionDiscovery, SampleSectionRegistry } from '../../dist/monitor/sections/section-sink.js'
import { SectionStore } from '../../dist/monitor/sections/section-store.js'
import { ServiceMapModule } from '../../dist/monitor/service-map/service-map.module.js'
import { UptimeModule } from '../../dist/monitor/uptime/uptime.module.js'
import { wireCheck } from '../support/uptime-wire.mjs'
import { HOUR, MINUTE, createNode, createUser, ingest } from './events-harness.mjs'

const url = new URL(process.env.TEST_DATABASE_URL || 'invalid:')
assert.ok(url.pathname.endsWith('_test'), 'TEST_DATABASE_URL must select a disposable database ending in _test')
if (!process.env.TEST_LOGS) Logger.overrideLogger(false)

const USER_HEADER = 'x-test-user'
const suffix = randomUUID().slice(0, 8)
const owner = 'events_http_owner_' + suffix
const stranger = 'events_http_stranger_' + suffix
const SECTIONS = ['inventory', 'workloadInventory', 'authEvents', 'uptimeChecks', 'serviceMap']

const sessionGuard = {
    canActivate(context) {
        const request = context.switchToHttp().getRequest()
        const user = request.headers[USER_HEADER]
        if (typeof user !== 'string') throw new UnauthorizedException()
        request.session = { user: { id: user } }
        return true
    },
}

class SectionRegistryModule {}
Module({
    imports: [DiscoveryModule, DatabaseModule],
    providers: [
        { provide: SECTION_POLICY, useValue: sectionPolicyFromEnvironment({}) },
        SectionDrops,
        SectionStore,
        NodeControlStore,
        OptInGate,
        SampleSectionRegistry,
        SampleSectionDiscovery,
    ],
})(SectionRegistryModule)

class HttpTestModule {}
Module({
    imports: [SectionRegistryModule, DriftModule, AuditModule, UptimeModule, ServiceMapModule],
    providers: [{ provide: APP_GUARD, useValue: sessionGuard }],
})(HttpTestModule)

const pool = new Pool({ connectionString: url.toString(), options: '-c search_path=public' })
process.env.DATABASE_URL = url.toString()
let app
let port

const call = async (user, method, path, body) => {
    const response = await fetch(`http://127.0.0.1:${port}/api/monitor${path}`, {
        method,
        headers: { 'content-type': 'application/json', ...(user ? { [USER_HEADER]: user } : {}) },
        body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await response.text()
    return { status: response.status, headers: response.headers, body: text ? JSON.parse(text) : undefined }
}
const read = async (user, path, status = 200) => {
    const response = await call(user, 'GET', path)
    assert.equal(response.status, status, `${path}: ${JSON.stringify(response.body)}`)
    if (status === 200) assert.equal(response.headers.get('cache-control'), 'no-store')
    return response.body
}

const iso = (ms) => new Date(ms).toISOString()
const inventory = (kernel) => ({
    status: 'ok',
    complete: true,
    os: { name: 'Debian', version: '12', kernel, architecture: 'x86_64' },
    cpu: { model: 'AMD EPYC 7302', logicalCount: 32 },
    memory: { totalBytes: 68_719_476_736 },
    disks: [{ id: 'S1', model: 'Samsung SSD 980', sizeBytes: 500_107_862_016 }],
    containerEngines: [{ name: 'docker', version: '26.1.0', source: 'server' }],
})
const authEvents = (now) => ({
    status: 'ok',
    version: 1,
    coverage: 'journal',
    eventsStatus: 'ok',
    sourceStatus: { journal: 'ok' },
    lastOkAt: iso(now),
    bucketSeconds: 300,
    eventsDropped: 0,
    events: [
        {
            kind: 'loginFailure',
            service: 'sshd',
            bucketStart: iso(Math.floor((now - HOUR) / (5 * MINUTE)) * 5 * MINUTE),
            count: 7,
        },
    ],
    sessions: { status: 'ok', source: 'loginctl', total: 1, items: [{ id: '1', remote: true }] },
})
const uptimeChecks = (now, certDays) => ({
    status: 'ok',
    checks: [
        wireCheck({
            name: 'api',
            kind: 'http',
            target: 'https://api.example.com/health',
            up: true,
            checkedAt: iso(now),
            latencyMs: 31,
            httpStatus: 200,
            certNotAfter: iso(now + certDays * 24 * HOUR),
            intervalSeconds: 60,
        }),
    ],
})
const serviceMap = (names, now) => ({
    status: 'ok',
    collectedAt: iso(now),
    nodes: names.map((name) => ({ id: `docker/-/shop/${name}`, kind: 'container', name, engine: 'docker' })),
    edges: [],
})

try {
    await runMigrations(pool)
    await createUser(pool, owner)
    await createUser(pool, stranger)
    const node = await createNode(pool, owner, 'http-node')

    app = await NestFactory.create(HttpTestModule, { logger: false })
    app.setGlobalPrefix('api')
    await app.listen(0, '127.0.0.1')
    port = app.getHttpServer().address().port

    const wired = Reflect.getMetadata('imports', MonitorModule)
    for (const module of [DriftModule, AuditModule, UptimeModule, ServiceMapModule])
        assert.ok(wired.includes(module), `${module.name} is not imported by the MonitorModule`)
    const registered = app.get(SampleSectionRegistry).sections()
    for (const section of SECTIONS) assert.ok(registered.includes(section), `the ${section} section has no sink`)
    console.log('PASS the monitor module imports the four modules and the registry finds all five sinks')

    const registry = app.get(SampleSectionRegistry)
    const now = Date.now()
    await ingest(pool, registry, node, { inventory: inventory('6.1.0-18') }, new Date(now - 3 * HOUR))
    await ingest(pool, registry, node, { inventory: inventory('6.1.0-21') }, new Date(now - 2 * HOUR))
    await ingest(pool, registry, node, { authEvents: authEvents(now) }, new Date(now - MINUTE))
    await ingest(pool, registry, node, { uptimeChecks: uptimeChecks(now - MINUTE, 90) }, new Date(now - MINUTE))
    await ingest(pool, registry, node, { serviceMap: serviceMap(['web', 'api'], now - MINUTE) }, new Date(now - MINUTE))

    assert.equal((await call(undefined, 'GET', '/drift')).status, 401)
    assert.equal((await call(undefined, 'GET', `/nodes/${node}/service-map`)).status, 401)
    assert.equal((await call(owner, 'GET', '/nodes/not-a-uuid/drift')).status, 400)
    console.log('PASS the routes sit behind the session guard and reject a malformed node id')

    const drift = NodeDriftSchema.parse(await read(owner, `/nodes/${node}/drift`))
    assert.deepEqual(
        drift.events.map((event) => [event.category, event.attribute, event.oldValue, event.newValue]),
        [['kernel', 'version', '6.1.0-18', '6.1.0-21']],
    )
    assert.equal(drift.baselines.length, 1)
    assert.equal(AccountDriftSchema.parse(await read(owner, '/drift')).events.length, 1)
    assert.equal((await call(owner, 'GET', `/nodes/${node}/drift?limit=0`)).status, 400)
    assert.equal((await call(owner, 'GET', `/nodes/${node}/drift?scope=nope`)).status, 400)
    await read(stranger, `/nodes/${node}/drift`, 404)
    assert.deepEqual(AccountDriftSchema.parse(await read(stranger, '/drift')).events, [])
    console.log('PASS the drift log is served per node and per account with typed responses')

    const audit = NodeAuditEventsSchema.parse(await read(owner, `/nodes/${node}/audit-events`))
    assert.deepEqual(
        audit.buckets.map((bucket) => [bucket.kind, bucket.count]),
        [['loginFailure', 7]],
    )
    assert.equal(audit.state.coverage, 'journal')
    const summary = NodeAuditSummarySchema.parse(await read(owner, `/nodes/${node}/audit-events/summary`))
    assert.deepEqual(
        summary.totals.map((total) => [total.kind, total.count]),
        [['loginFailure', 7]],
    )
    assert.equal((await call(owner, 'GET', `/nodes/${node}/audit-events?granularity=week`)).status, 400)
    await read(stranger, `/nodes/${node}/audit-events`, 404)
    await read(stranger, `/nodes/${node}/audit-events/summary`, 404)
    console.log('PASS the audit events and their summary are served with typed responses')

    const uptime = NodeUptimeSchema.parse(await read(owner, `/nodes/${node}/uptime`))
    assert.equal(uptime.checks.length, 1)
    const [check] = uptime.checks
    assert.deepEqual([check.state, check.stale, check.certDaysLeft], ['up', false, 89])
    assert.equal(AccountUptimeSchema.parse(await read(owner, '/uptime')).checks.length, 1)
    assert.equal(
        UptimeHistorySchema.parse(await read(owner, `/nodes/${node}/uptime/${check.id}/history`)).results.length,
        1,
    )
    UptimeEventListSchema.parse(await read(owner, `/nodes/${node}/uptime/events`))
    await read(stranger, `/nodes/${node}/uptime`, 404)
    await read(stranger, `/nodes/${node}/uptime/${check.id}/history`, 404)
    assert.deepEqual(AccountUptimeSchema.parse(await read(stranger, '/uptime')).checks, [])
    console.log('PASS the uptime state, history and events are served with typed responses')

    const created = await call(owner, 'POST', '/uptime/rules', { kind: 'tls-expiry', daysBefore: 21, nodeId: node })
    assert.equal(created.status, 201)
    const rule = UptimeRuleSchema.parse(created.body)
    assert.deepEqual([rule.kind, rule.daysBefore, rule.nodeId], ['tls-expiry', 21, node])
    const changed = await call(owner, 'PUT', `/uptime/rules/${rule.id}`, {
        kind: 'check-down',
        downMinutes: 10,
        noData: 'resolve',
    })
    assert.equal(changed.status, 200)
    assert.deepEqual(
        [UptimeRuleSchema.parse(changed.body).kind, UptimeRuleSchema.parse(changed.body).downMinutes],
        ['check-down', 10],
    )
    assert.equal(UptimeRuleListSchema.parse(await read(owner, '/uptime/rules')).rules.length, 1)
    assert.equal((await call(owner, 'POST', '/uptime/rules', { kind: 'tls-expiry', daysBefore: 0 })).status, 400)
    assert.equal((await call(owner, 'POST', '/uptime/rules', { kind: 'unknown' })).status, 400)
    assert.equal((await call(stranger, 'POST', '/uptime/rules', { kind: 'tls-expiry', nodeId: node })).status, 404)
    assert.equal((await call(stranger, 'PUT', `/uptime/rules/${rule.id}`, { kind: 'tls-expiry' })).status, 404)
    assert.equal((await call(stranger, 'DELETE', `/uptime/rules/${rule.id}`)).status, 404)
    assert.deepEqual(UptimeRuleListSchema.parse(await read(stranger, '/uptime/rules')).rules, [])
    const removed = await call(owner, 'DELETE', `/uptime/rules/${rule.id}`)
    assert.deepEqual([removed.status, removed.body], [200, { ok: true }])
    assert.deepEqual(UptimeRuleListSchema.parse(await read(owner, '/uptime/rules')).rules, [])
    console.log('PASS the uptime rules are created, changed and deleted over HTTP and stay private to the account')

    const burst = await call(owner, 'POST', '/audit/rules', { threshold: 8, windowMinutes: 15, nodeId: node })
    assert.equal(burst.status, 201)
    const burstRule = AuditRuleSchema.parse(burst.body)
    assert.deepEqual(
        [burstRule.threshold, burstRule.windowMinutes, burstRule.kinds, burstRule.nodeId, burstRule.noData],
        [8, 15, ['loginFailure'], node, 'keep'],
    )
    const burstChanged = await call(owner, 'PUT', `/audit/rules/${burstRule.id}`, {
        kinds: ['loginFailure', 'invalidUser'],
        noData: 'resolve',
        enabled: false,
    })
    assert.equal(burstChanged.status, 200)
    assert.deepEqual(
        [AuditRuleSchema.parse(burstChanged.body).kinds, AuditRuleSchema.parse(burstChanged.body).enabled],
        [['loginFailure', 'invalidUser'], false],
    )
    assert.equal(AuditRuleListSchema.parse(await read(owner, '/audit/rules')).rules.length, 1)
    for (const bad of [{ threshold: 0 }, { windowMinutes: 1 }, { kinds: [] }, { kinds: ['loginSuccess'] }])
        assert.equal((await call(owner, 'POST', '/audit/rules', bad)).status, 400, JSON.stringify(bad))
    assert.equal((await call(stranger, 'POST', '/audit/rules', { nodeId: node })).status, 404)
    assert.equal((await call(stranger, 'PUT', `/audit/rules/${burstRule.id}`, {})).status, 404)
    assert.equal((await call(stranger, 'DELETE', `/audit/rules/${burstRule.id}`)).status, 404)
    assert.deepEqual(AuditRuleListSchema.parse(await read(stranger, '/audit/rules')).rules, [])
    const burstRemoved = await call(owner, 'DELETE', `/audit/rules/${burstRule.id}`)
    assert.deepEqual([burstRemoved.status, burstRemoved.body], [200, { ok: true }])
    assert.deepEqual(AuditRuleListSchema.parse(await read(owner, '/audit/rules')).rules, [])
    console.log('PASS the authentication burst rules are created, changed and deleted over HTTP and stay private')

    const latest = NodeServiceMapSchema.parse(await read(owner, `/nodes/${node}/service-map`))
    assert.deepEqual([latest.state, latest.graph.nodes.length], ['ok', 2])
    await read(owner, `/nodes/${node}/service-map/compare`, 404)
    await ingest(pool, registry, node, { serviceMap: serviceMap(['web', 'api', 'db'], now) }, new Date(now))
    assert.equal(
        ServiceMapSnapshotListSchema.parse(await read(owner, `/nodes/${node}/service-map/snapshots`)).snapshots.length,
        2,
    )
    const comparison = ServiceMapComparisonSchema.parse(await read(owner, `/nodes/${node}/service-map/compare`))
    assert.deepEqual(
        comparison.nodes.added.map((entry) => entry.name),
        ['db'],
    )
    assert.equal((await call(owner, 'GET', `/nodes/${node}/service-map/compare?base=latest`)).status, 400)
    for (const path of ['', '/snapshots', '/compare']) await read(stranger, `/nodes/${node}/service-map${path}`, 404)
    console.log('PASS the service map, its snapshots and the comparison are served with typed responses')
} finally {
    await app?.close()
    await pool.end()
}
