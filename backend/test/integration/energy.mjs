import 'reflect-metadata'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { Logger } from '@nestjs/common'
import { Pool } from 'pg'
import { EnergyQuerySchema } from '@fullstack-starter/shared'
import { runMigrations } from '../../dist/database/migrations.js'
import { integrateEnergy } from '../../dist/monitor/energy/energy-integrator.js'
import { ENERGY_LOCK_NAMESPACE } from '../../dist/monitor/energy/energy-store.js'
import { EnergyController } from '../../dist/monitor/energy/energy.controller.js'
import { EnergyService } from '../../dist/monitor/energy/energy.service.js'
import { EnergyWorkerService } from '../../dist/monitor/energy/energy-worker.service.js'
import { TariffService } from '../../dist/monitor/energy/tariff.service.js'
import { RetentionService } from '../../dist/monitor/retention.service.js'
import { retentionPolicyFromEnvironment } from '../../dist/monitor/rollup/retention-policy.js'
import {
    DAY,
    HOUR,
    MINUTE,
    SECOND,
    createNode,
    createUser,
    hourTotal,
    insertReadings,
    insertSamples,
    near,
    powerMetric,
    settle,
    storedCursor,
    storedHours,
} from './energy-fixtures.mjs'

const url = new URL(process.env.TEST_DATABASE_URL || 'invalid:')
assert.ok(url.pathname.endsWith('_test'), 'TEST_DATABASE_URL must select a disposable database ending in _test')
if (!process.env.TEST_LOGS) Logger.overrideLogger(false)

const pool = new Pool({ connectionString: url.toString(), options: '-c search_path=public' })
const database = { pool }
const tariffs = new TariffService(database)
const energy = new EnergyService(database, tariffs)
const controller = new EnergyController(energy, tariffs)
const worker = new EnergyWorkerService(database)
const suffix = randomUUID().slice(0, 8)
const owner = 'energy_owner_' + suffix
const stranger = 'energy_stranger_' + suffix
const as = (id) => ({ user: { id } })
const budapest = 'Europe/Budapest'
const system = powerMetric('power.system.load', 'W', 'host', 'System load', 100)
const hostChip = powerMetric('power.soc.cpu', 'W', 'host chip', 'CPU power', 30)
const batteryFlow = powerMetric('power.battery.flow', 'W', 'battery', 'Battery flow', 5)

const tariff = (effectiveFrom, pricePerKwh) => ({
    effectiveFrom,
    currency: 'HUF',
    pricePerKwh,
    billingTimeZone: budapest,
})
const window = (from, to, granularity = 'day') => ({ from, to, granularity })
const nodeReport = (user, nodeId, query, nowMs) =>
    energy.nodeEnergy(user, nodeId, EnergyQuerySchema.parse(query), nowMs)

try {
    await runMigrations(pool)
    await createUser(pool, owner)
    await createUser(pool, stranger)
    await controller.createTariff(as(owner), tariff('2026-06-01T00:00:00Z', 50))
    await controller.createTariff(as(owner), tariff('2026-06-10T10:30:00Z', 70))

    const nodeA = await createNode(pool, owner, 'constant-load', [system, hostChip, batteryFlow], 2000)
    const startA = Date.UTC(2026, 5, 9, 22)
    const nowA = startA + 48 * HOUR + MINUTE
    await insertSamples(pool, nodeA, 'power.system.load', startA, 48 * 1800 + 1, 2 * SECOND, () => 100)
    await settle(worker, pool, nodeA, nowA)
    const dayWindow = window('2026-06-09T22:00:00Z', '2026-06-11T22:00:00Z')
    const reportA = await nodeReport(owner, nodeA, dayWindow, nowA)
    assert.equal(reportA.periods.length, 2)
    assert.equal(reportA.periods[0].start, '2026-06-09T22:00:00.000Z')
    near(reportA.periods[0].energyWh, 2400, 1e-6, 'first day energy')
    near(reportA.periods[1].energyWh, 2400, 1e-6, 'second day energy')
    near(reportA.periods[0].cost, 1.25 * 50 + 1.15 * 70, 1e-6, 'cost of the day that changes tariff mid hour')
    near(reportA.periods[1].cost, 2.4 * 70, 1e-6, 'cost of the day on the new tariff')
    near(reportA.total.cost, 311, 1e-6, 'total cost')
    near(reportA.total.coverage, 1, 1e-9, 'coverage')
    assert.equal(reportA.total.partial, false)
    assert.equal(reportA.total.estimatedFullCost, null)
    assert.equal(reportA.currency, 'HUF')
    assert.equal(reportA.timeZone, budapest)
    assert.equal(reportA.source.key, 'power.system.load')
    assert.equal(reportA.source.completeness, 'host')
    assert.equal(reportA.source.selection, 'automatic')
    const monthA = await nodeReport(owner, nodeA, window('2026-05-31T22:00:00Z', '2026-06-30T22:00:00Z', 'month'), nowA)
    assert.equal(monthA.periods.length, 1)
    near(monthA.periods[0].energyWh, 4800, 1e-6, 'month energy')
    near(monthA.periods[0].cost, 311, 1e-6, 'month cost')
    console.log('PASS a known constant power gives the exact kWh and cost across a tariff change and a day change')

    const hoursBefore = JSON.stringify(await storedHours(pool, nodeA))
    const cursorBefore = JSON.stringify(await storedCursor(pool, nodeA))
    await worker.runRound(nowA)
    await worker.runRound(nowA)
    assert.equal(JSON.stringify(await storedHours(pool, nodeA)), hoursBefore)
    assert.equal(JSON.stringify(await storedCursor(pool, nodeA)), cursorBefore)
    console.log('PASS running the accounting again never counts a reading twice')

    const crowded = await createNode(pool, owner, 'crowded', [system], 2000)
    const startCrowd = Date.UTC(2026, 5, 20, 6)
    const nowCrowd = startCrowd + 3 * HOUR
    const wave = (index) => 80 + (index % 40)
    await insertSamples(pool, crowded, 'power.system.load', startCrowd, 3601, 2 * SECOND, wave)
    await Promise.all([1, 2, 3, 4].map(() => new EnergyWorkerService(database).runRound(nowCrowd)))
    const alone = await createNode(pool, owner, 'alone', [system], 2000)
    await insertSamples(pool, alone, 'power.system.load', startCrowd, 3601, 2 * SECOND, wave)
    await settle(new EnergyWorkerService(database), pool, alone, nowCrowd)
    assert.deepEqual(await storedHours(pool, crowded), await storedHours(pool, alone))
    const expectedWave = integrateEnergy(
        'power',
        null,
        Array.from({ length: 3601 }, (_, index) => ({ atMs: startCrowd + index * 2 * SECOND, value: wave(index) })),
        8000,
    )
    near(
        (await hourTotal(pool, crowded)).energyWh,
        expectedWave.slices.reduce((sum, slice) => sum + slice.energyWh, 0),
        1e-9,
        'energy of overlapping workers',
    )
    console.log('PASS several workers running at once account every reading exactly once')

    const metered = await createNode(
        pool,
        owner,
        'energy-meter',
        [powerMetric('power.meter.energy', 'Wh', 'host', 'Energy meter', 100)],
        2000,
    )
    await energy.setSource(owner, metered, 'power.meter.energy')
    const startB = Date.UTC(2026, 5, 12, 8)
    const legs = [
        { from: 0, count: 901, counter: (i) => 100 + 0.05 * i },
        { from: 1802, count: 900, counter: (i) => 0.05 * (i + 1) },
        { from: 4202, count: 600, counter: (i) => 45 + 0.05 * (i + 1) },
    ]
    for (const leg of legs)
        await insertSamples(
            pool,
            metered,
            'power.meter.energy',
            startB + leg.from * SECOND,
            leg.count,
            2 * SECOND,
            leg.counter,
        )
    const nowB = startB + 5400 * SECOND + 3 * MINUTE
    await settle(worker, pool, metered, nowB)
    const intervals = legs.reduce((sum, leg) => sum + leg.count - 1, 0)
    const reportB = await nodeReport(owner, metered, window('2026-06-11T22:00:00Z', '2026-06-12T22:00:00Z'), nowB)
    near(reportB.total.energyWh, intervals * 0.05, 1e-9, 'counter energy without the reset and the silence')
    near(reportB.total.coveredSeconds, intervals * 2, 1e-9, 'covered seconds')
    near(reportB.total.expectedSeconds, 5400, 1e-9, 'expected seconds')
    assert.equal(reportB.total.partial, true)
    near(reportB.total.coverage, (intervals * 2) / 5400, 1e-9, 'coverage')
    near(reportB.total.cost, (intervals * 0.05 * 70) / 1000, 1e-9, 'cost of the covered part only')
    near(reportB.total.estimatedFullCost, reportB.total.cost / reportB.total.coverage, 1e-9, 'labelled estimate')
    assert.equal(reportB.source.selection, 'manual')
    assert.equal(reportB.source.unit, 'Wh')
    assert.ok((await storedHours(pool, metered)).every((hour) => hour.energyWh >= 0))
    console.log('PASS an agent restart and a silent stretch never add or remove energy and lower the visible coverage')

    const offline = await createNode(pool, owner, 'goes-offline', [system], 2000)
    const startOffline = Date.UTC(2026, 5, 22, 6)
    await insertSamples(pool, offline, 'power.system.load', startOffline, 301, 2 * SECOND, () => 100)
    const lastOffline = startOffline + 600 * SECOND
    await settle(worker, pool, offline, lastOffline + 3 * MINUTE)
    near((await hourTotal(pool, offline)).expectedSeconds, 600, 1e-9, 'a short pause is not counted as missing')
    await settle(worker, pool, offline, lastOffline + 2 * HOUR)
    const afterOutage = await hourTotal(pool, offline)
    near(afterOutage.energyWh, (100 * 600) / 3600, 1e-9, 'an outage adds no energy')
    near(afterOutage.coveredSeconds, 600, 1e-9, 'an outage adds no coverage')
    near(afterOutage.expectedSeconds, 600 + 2 * 3600 - 15, 1, 'a long outage is counted as missing time')
    console.log('PASS an offline node keeps its energy and loses coverage')

    const guarded = await createNode(pool, owner, 'rolls-back', [system], 2000)
    const startGuard = Date.UTC(2026, 5, 23, 6)
    const nowGuard = startGuard + 20 * MINUTE
    await insertSamples(pool, guarded, 'power.system.load', startGuard, 301, 2 * SECOND, () => 100)
    const crashing = new EnergyWorkerService({
        pool: {
            connect: async () => {
                const client = await pool.connect()
                const run = client.query.bind(client)
                const release = client.release.bind(client)
                client.release = () => {
                    client.query = run
                    release()
                }
                client.query = (text, params) => {
                    const failing = typeof text === 'string' && text.includes('INSERT INTO monitor_energy_cursor')
                    if (failing && params[0] === guarded)
                        throw new Error('simulated crash after the hours were written')
                    return run(text, params)
                }
                return client
            },
        },
    })
    await crashing.runRound(nowGuard)
    assert.deepEqual(await storedHours(pool, guarded), [])
    assert.equal(await storedCursor(pool, guarded), null)
    await settle(worker, pool, guarded, nowGuard)
    near((await hourTotal(pool, guarded)).energyWh, (100 * 600) / 3600, 1e-9, 'energy after the failed attempt')
    console.log('PASS a failure rolls the hours and the cursor back together')

    const locked = await createNode(pool, owner, 'locked', [system], 2000)
    const startLock = Date.UTC(2026, 5, 24, 6)
    await insertSamples(pool, locked, 'power.system.load', startLock, 31, 2 * SECOND, () => 100)
    const holder = await pool.connect()
    try {
        await holder.query('BEGIN')
        await holder.query('SELECT pg_advisory_xact_lock($1, hashtext($2))', [ENERGY_LOCK_NAMESPACE, locked])
        const blocked = worker.runRound(startLock + HOUR)
        const outcome = await Promise.race([
            blocked.then(() => 'finished'),
            new Promise((r) => setTimeout(r, 8000, 'hung')),
        ])
        assert.equal(outcome, 'finished')
        assert.equal(await storedCursor(pool, locked), null)
    } finally {
        await holder.query('COMMIT')
        holder.release()
    }
    await settle(worker, pool, locked, startLock + HOUR)
    near((await hourTotal(pool, locked)).energyWh, (100 * 60) / 3600, 1e-9, 'energy once the lock is free')
    console.log('PASS a node that another worker holds is skipped without waiting')

    const daylight = await createNode(pool, owner, 'daylight-saving', [system], 10_000)
    const startFall = Date.UTC(2026, 9, 24, 22)
    const fallSamples = 49 * 360 + 1
    await insertSamples(pool, daylight, 'power.system.load', startFall, fallSamples, 10 * SECOND, () => 100)
    const nowFall = startFall + 49 * HOUR + MINUTE
    await settle(worker, pool, daylight, nowFall)
    const fall = await nodeReport(owner, daylight, window('2026-10-24T22:00:00Z', '2026-10-26T23:00:00Z'), nowFall)
    assert.deepEqual(
        fall.periods.map((period) => [period.start, period.end]),
        [
            ['2026-10-24T22:00:00.000Z', '2026-10-25T23:00:00.000Z'],
            ['2026-10-25T23:00:00.000Z', '2026-10-26T23:00:00.000Z'],
        ],
    )
    near(fall.periods[0].energyWh, 2500, 1e-6, '25 hour day')
    near(fall.periods[1].energyWh, 2400, 1e-6, '24 hour day')
    near(fall.periods[0].cost, 2.5 * 70, 1e-6, 'cost of the 25 hour day')
    const spring = await createNode(pool, owner, 'daylight-spring', [system], 10_000)
    const startSpring = Date.UTC(2026, 2, 27, 23)
    await insertSamples(pool, spring, 'power.system.load', startSpring, 47 * 360 + 1, 10 * SECOND, () => 100)
    const nowSpring = startSpring + 47 * HOUR + MINUTE
    await settle(worker, pool, spring, nowSpring)
    const springReport = await nodeReport(
        owner,
        spring,
        window('2026-03-27T23:00:00Z', '2026-03-29T22:00:00Z'),
        nowSpring,
    )
    near(springReport.periods[0].energyWh, 2400, 1e-6, '24 hour day before the change')
    near(springReport.periods[1].energyWh, 2300, 1e-6, '23 hour day')
    assert.equal(springReport.periods[1].cost, null, 'energy before the first tariff is not priced')
    near(springReport.periods[1].unpricedEnergyWh, 2300, 1e-6, 'unpriced energy')
    console.log('PASS daylight saving days of 25 and 23 hours hold exactly their own energy')

    const history = await createNode(pool, owner, 'history', [system], 5000)
    const retention = new RetentionService(database)
    const policy = retentionPolicyFromEnvironment({})
    const realNow = Date.now()
    const startHistory = Math.floor((realNow - 9 * DAY) / 5000) * 5000
    const historyCount = Math.floor((9 * DAY - 30 * SECOND) / (5 * SECOND))
    await insertSamples(pool, history, 'power.system.load', startHistory, historyCount, 5 * SECOND, () => 200)
    for (let pass = 0; pass < 5000; pass++) if (!(await retention.compact(new Date(realNow), policy))) break
    const tiers = {}
    for (const [name, table] of [
        ['raw', 'monitor_sample'],
        ['minute', 'monitor_rollup_minute'],
        ['hour', 'monitor_rollup_hour'],
    ])
        tiers[name] = (
            await pool.query(`SELECT count(*)::int AS n FROM ${table} WHERE node_id=$1`, [history])
        ).rows[0].n
    assert.ok(tiers.raw > 0 && tiers.minute > 0 && tiers.hour > 0, 'the history spans all three tiers')
    await settle(worker, pool, history, realNow)
    const lastHistory = startHistory + (historyCount - 1) * 5 * SECOND
    const exact = (200 * (lastHistory - startHistory)) / HOUR
    const backfilled = await hourTotal(pool, history)
    near(backfilled.energyWh, exact, exact * 0.001, 'energy backfilled from all tiers')
    const direct = integrateEnergy(
        'power',
        null,
        Array.from({ length: historyCount }, (_, index) => ({ atMs: startHistory + index * 5 * SECOND, value: 200 })),
        14_000,
    )
    near(
        backfilled.energyWh,
        direct.slices.reduce((sum, slice) => sum + slice.energyWh, 0),
        exact * 0.001,
        'energy compared with integrating every sample',
    )
    assert.ok(backfilled.coveredSeconds / backfilled.expectedSeconds > 0.999, 'coverage of the backfilled history')
    const extra = 120
    await insertSamples(pool, history, 'power.system.load', lastHistory + 5 * SECOND, extra, 5 * SECOND, () => 200)
    await settle(worker, pool, history, realNow + 11 * MINUTE)
    near(
        (await hourTotal(pool, history)).energyWh - backfilled.energyWh,
        (200 * extra * 5) / 3600,
        1e-6,
        'energy added by new samples after the backfill',
    )
    console.log(
        'PASS history is backfilled from the raw, minute and hour tiers and then continues without double counting',
    )

    const sourced = await createNode(pool, owner, 'sources', [system, hostChip, batteryFlow], 2000)
    const startSource = Date.UTC(2026, 5, 25, 6)
    const nowSource = startSource + HOUR
    await insertReadings(pool, sourced, startSource, 151, 2 * SECOND, () => ({
        'power.system.load': 100,
        'power.soc.cpu': 30,
    }))
    const preview = await nodeReport(owner, sourced, window('2026-06-24T22:00:00Z', '2026-06-25T22:00:00Z'), nowSource)
    assert.equal(preview.source.key, 'power.system.load')
    await settle(worker, pool, sourced, nowSource)
    near((await hourTotal(pool, sourced)).energyWh, (100 * 300) / 3600, 1e-9, 'energy of the automatic source')
    const manual = await energy.setSource(owner, sourced, 'power.soc.cpu')
    assert.equal(manual.source.selection, 'manual')
    assert.equal(manual.source.completeness, 'partial')
    assert.deepEqual(await storedHours(pool, sourced), [])
    assert.equal(await storedCursor(pool, sourced), null)
    await settle(worker, pool, sourced, nowSource)
    near((await hourTotal(pool, sourced)).energyWh, (30 * 300) / 3600, 1e-9, 'energy rebuilt with the chosen source')
    const swapped = await nodeReport(owner, sourced, window('2026-06-24T22:00:00Z', '2026-06-25T22:00:00Z'), nowSource)
    assert.equal(swapped.source.key, 'power.soc.cpu')
    const sameChoice = await energy.setSource(owner, sourced, 'power.soc.cpu')
    assert.equal(sameChoice.source.key, 'power.soc.cpu')
    near((await hourTotal(pool, sourced)).energyWh, (30 * 300) / 3600, 1e-9, 'repeating a choice keeps the energy')
    const automatic = await energy.setSource(owner, sourced, null)
    assert.equal(automatic.source.key, 'power.system.load')
    assert.equal(automatic.source.selection, 'automatic')
    await settle(worker, pool, sourced, nowSource)
    near(
        (await hourTotal(pool, sourced)).energyWh,
        (100 * 300) / 3600,
        1e-9,
        'energy rebuilt with the automatic source',
    )
    await assert.rejects(energy.setSource(owner, sourced, 'cpu.usage'), /does not report that power reading/)
    await assert.rejects(energy.setSource(owner, sourced, 'power.battery.voltage'), /does not report/)
    console.log('PASS the source rule picks one reading and an override rebuilds the history without mixing sources')

    const ownerOnly = await createNode(pool, owner, 'owner-only', [system], 2000)
    await insertSamples(pool, ownerOnly, 'power.system.load', Date.UTC(2026, 5, 26, 6), 151, 2 * SECOND, () => 100)
    const strangerNode = await createNode(pool, stranger, 'stranger-node', [system], 2000)
    await insertSamples(pool, strangerNode, 'power.system.load', Date.UTC(2026, 5, 26, 6), 1801, 2 * SECOND, () => 999)
    const nowIsolation = Date.UTC(2026, 5, 26, 8)
    await settle(worker, pool, ownerOnly, nowIsolation)
    await settle(worker, pool, strangerNode, nowIsolation)
    const day26 = { from: '2026-06-25T22:00:00Z', to: '2026-06-26T22:00:00Z', granularity: 'day' }
    const ownerView = await nodeReport(owner, ownerOnly, day26, nowIsolation)
    near(ownerView.total.energyWh, (100 * 300) / 3600, 1e-9, 'owner node energy')
    await assert.rejects(nodeReport(stranger, ownerOnly, day26, nowIsolation), /Node not found/)
    await assert.rejects(nodeReport(owner, strangerNode, day26, nowIsolation), /Node not found/)
    await assert.rejects(energy.setSource(stranger, ownerOnly, 'power.system.load'), /Node not found/)
    assert.equal((await pool.query('SELECT 1 FROM monitor_energy_source WHERE node_id=$1', [ownerOnly])).rowCount, 0)
    const strangerAccount = await energy.accountEnergy(stranger, EnergyQuerySchema.parse(day26), nowIsolation)
    near(strangerAccount.total.energyWh, (999 * 3600) / 3600, 1e-6, 'account total holds only the account own nodes')
    assert.equal(strangerAccount.trackedNodes, 1)
    assert.equal(strangerAccount.tariffSet, false)
    assert.equal(strangerAccount.total.cost, null)
    const ownerAccount = await energy.accountEnergy(owner, EnergyQuerySchema.parse(day26), nowIsolation)
    near(ownerAccount.total.energyWh, (100 * 300) / 3600, 1e-9, 'owner account total')
    assert.equal(ownerAccount.tariffSet, true)
    assert.equal(ownerAccount.currency, 'HUF')
    const ownerTariffs = await controller.listTariffs(as(owner))
    assert.equal(ownerTariffs.tariffs.length, 2)
    assert.deepEqual((await controller.listTariffs(as(stranger))).tariffs, [])
    await assert.rejects(
        controller.updateTariff(as(stranger), ownerTariffs.tariffs[0].id, tariff('2026-01-01T00:00:00Z', 1)),
        /Tariff not found/,
    )
    await assert.rejects(controller.deleteTariff(as(stranger), ownerTariffs.tariffs[0].id), /Tariff not found/)
    assert.equal((await controller.listTariffs(as(owner))).tariffs.length, 2)
    console.log('PASS two accounts never see or change each other energy, source or tariff')

    const malformed = [
        () => controller.createTariff(as(stranger), { ...tariff('2026-01-01T00:00:00Z', 5), currency: 'HU' }),
        () => controller.createTariff(as(stranger), { ...tariff('2026-01-01T00:00:00Z', 5), currency: 'ZZZ' }),
        () => controller.createTariff(as(stranger), { ...tariff('2026-01-01T00:00:00Z', 0) }),
        () => controller.createTariff(as(stranger), { ...tariff('2026-01-01T00:00:00Z', -3) }),
        () =>
            controller.createTariff(as(stranger), {
                ...tariff('2026-01-01T00:00:00Z', 5),
                billingTimeZone: 'Mars/Base',
            }),
        () => controller.createTariff(as(stranger), { ...tariff('yesterday', 5) }),
        () => controller.accountEnergy(as(stranger), { from: '2026-01-01T00:00:00Z', granularity: 'day' }),
        () => controller.accountEnergy(as(stranger), { from: '2026-01-02T00:00:00Z', to: '2026-01-01T00:00:00Z' }),
        () => controller.accountEnergy(as(stranger), { from: '2020-01-01T00:00:00Z', to: '2026-01-01T00:00:00Z' }),
        () => controller.setSource(as(stranger), strangerNode, { key: 7 }),
    ]
    for (const call of malformed) await assert.rejects(Promise.resolve().then(call), { status: 400 })
    assert.equal((await controller.listTariffs(as(stranger))).tariffs.length, 0)
    console.log('PASS malformed tariffs, windows and sources are rejected')

    const first = await controller.createTariff(as(stranger), tariff('2026-01-01T00:00:00Z', 40))
    await assert.rejects(controller.createTariff(as(stranger), tariff('2026-01-01T00:00:00Z', 41)), { status: 409 })
    await assert.rejects(
        controller.createTariff(as(stranger), { ...tariff('2026-02-01T00:00:00Z', 41), currency: 'EUR' }),
        /share one currency/,
    )
    await assert.rejects(
        controller.createTariff(as(stranger), {
            ...tariff('2026-02-01T00:00:00Z', 41),
            billingTimeZone: 'Asia/Kolkata',
        }),
        /share one billing time zone/,
    )
    const converted = await controller.updateTariff(as(stranger), first.id, {
        effectiveFrom: '2026-01-01T00:00:00Z',
        currency: 'EUR',
        pricePerKwh: 0.25,
        billingTimeZone: 'Asia/Kolkata',
    })
    assert.equal(converted.currency, 'EUR')
    assert.equal(converted.pricePerKwh, 0.25)
    const kolkata = await nodeReport(
        stranger,
        strangerNode,
        { from: '2026-06-25T18:30:00Z', to: '2026-06-26T18:30:00Z', granularity: 'day' },
        nowIsolation,
    )
    assert.equal(kolkata.timeZone, 'Asia/Kolkata')
    assert.equal(kolkata.currency, 'EUR')
    near(kolkata.total.cost, 0.999 * 0.25 * 1, 1e-9, 'cost in the account currency and zone')
    await controller.deleteTariff(as(stranger), first.id)
    assert.equal((await controller.listTariffs(as(stranger))).tariffs.length, 0)
    console.log('PASS tariff periods keep one currency and zone per account and reject a duplicate start')

    const bulk = await Promise.allSettled(
        Array.from({ length: 56 }, (_, index) =>
            tariffs.create(stranger, {
                ...tariff(new Date(Date.UTC(2025, 0, 1) + index * DAY).toISOString(), 10 + index),
            }),
        ),
    )
    assert.equal(bulk.filter((result) => result.status === 'fulfilled').length, 50)
    assert.ok(bulk.filter((result) => result.status === 'rejected').every((result) => result.reason.status === 409))
    assert.equal((await tariffs.list(stranger)).length, 50)
    console.log('PASS concurrent requests never exceed the tariff limit')

    await pool.query('DELETE FROM monitor_node WHERE id=$1', [ownerOnly])
    for (const table of ['monitor_energy_hour', 'monitor_energy_cursor', 'monitor_energy_source'])
        assert.equal((await pool.query(`SELECT 1 FROM ${table} WHERE node_id=$1`, [ownerOnly])).rowCount, 0)
    await pool.query('DELETE FROM "user" WHERE id=$1', [stranger])
    assert.equal((await pool.query('SELECT 1 FROM monitor_energy_tariff WHERE user_id=$1', [stranger])).rowCount, 0)
    console.log('PASS deleting a node or an account removes its energy and tariffs')
} finally {
    await pool.query('DELETE FROM "user" WHERE id = ANY($1)', [[owner, stranger]])
    await pool.end()
}
