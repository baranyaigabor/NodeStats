import 'reflect-metadata'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { Logger, Module, UnauthorizedException } from '@nestjs/common'
import { APP_GUARD, NestFactory } from '@nestjs/core'
import { Pool } from 'pg'
import {
    AccountEnergySchema,
    EnergySourceResponseSchema,
    EnergyTariffListSchema,
    EnergyTariffSchema,
    NodeEnergySchema,
} from '@fullstack-starter/shared'
import { runMigrations } from '../../dist/database/migrations.js'
import { EnergyModule } from '../../dist/monitor/energy/energy.module.js'
import { EnergyWorkerService } from '../../dist/monitor/energy/energy-worker.service.js'
import { HOUR, SECOND, createNode, createUser, insertSamples, near, powerMetric, settle } from './energy-fixtures.mjs'

const url = new URL(process.env.TEST_DATABASE_URL || 'invalid:')
assert.ok(url.pathname.endsWith('_test'), 'TEST_DATABASE_URL must select a disposable database ending in _test')
if (!process.env.TEST_LOGS) Logger.overrideLogger(false)

const USER_HEADER = 'x-test-user'
const budapest = 'Europe/Budapest'
const suffix = randomUUID().slice(0, 8)
const owner = 'energy_http_owner_' + suffix
const stranger = 'energy_http_stranger_' + suffix

const sessionGuard = {
    canActivate(context) {
        const request = context.switchToHttp().getRequest()
        const user = request.headers[USER_HEADER]
        if (typeof user !== 'string') throw new UnauthorizedException()
        request.session = { user: { id: user } }
        return true
    },
}

class HttpTestModule {}
Module({ imports: [EnergyModule], providers: [{ provide: APP_GUARD, useValue: sessionGuard }] })(HttpTestModule)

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

const tariffBody = (effectiveFrom, pricePerKwh, overrides = {}) => ({
    effectiveFrom,
    currency: 'HUF',
    pricePerKwh,
    billingTimeZone: budapest,
    ...overrides,
})

try {
    await runMigrations(pool)
    await createUser(pool, owner)
    await createUser(pool, stranger)

    const now = Date.now()
    const system = powerMetric('power.system.load', 'W', 'host', 'System load', 100)
    const chip = powerMetric('power.soc.cpu', 'W', 'host chip', 'CPU power', 30)
    const node = await createNode(pool, owner, 'http-node', [system, chip], 2000)
    const start = now - 2 * HOUR - 60 * SECOND
    await insertSamples(pool, node, 'power.system.load', start, 3601, 2 * SECOND, () => 100)

    app = await NestFactory.create(HttpTestModule, { logger: false })
    app.setGlobalPrefix('api')
    await app.listen(0, '127.0.0.1')
    port = app.getHttpServer().address().port
    await settle(app.get(EnergyWorkerService), pool, node, Date.now())

    const anonymous = await call(undefined, 'GET', '/energy/tariffs')
    assert.equal(anonymous.status, 401)
    console.log('PASS the energy routes sit behind the session guard')

    const created = await call(owner, 'POST', '/energy/tariffs', tariffBody('2026-01-01T00:00:00Z', 50))
    assert.equal(created.status, 201)
    const tariff = EnergyTariffSchema.parse(created.body)
    assert.equal(created.headers.get('cache-control'), 'no-store')
    const listed = EnergyTariffListSchema.parse((await call(owner, 'GET', '/energy/tariffs')).body)
    assert.deepEqual(
        listed.tariffs.map(({ id }) => id),
        [tariff.id],
    )
    const changed = await call(owner, 'PUT', `/energy/tariffs/${tariff.id}`, tariffBody('2026-01-01T00:00:00Z', 60))
    assert.equal(changed.status, 200)
    assert.equal(EnergyTariffSchema.parse(changed.body).pricePerKwh, 60)
    console.log('PASS tariff periods are created, listed and changed over HTTP with typed responses')

    const report = await call(owner, 'GET', `/nodes/${node}/energy`)
    assert.equal(report.status, 200)
    assert.equal(report.headers.get('cache-control'), 'no-store')
    const nodeReport = NodeEnergySchema.parse(report.body)
    near(nodeReport.total.energyWh, 200, 1e-6, 'two hours at 100 W')
    near(nodeReport.total.cost, 0.2 * 60, 1e-6, 'cost of 0.2 kWh at 60 per kWh')
    assert.ok(nodeReport.total.coverage > 0.98)
    assert.equal(nodeReport.total.partial, false)
    assert.equal(nodeReport.source.key, 'power.system.load')
    assert.equal(nodeReport.tariffSet, true)
    assert.equal(nodeReport.currency, 'HUF')
    assert.equal(nodeReport.timeZone, budapest)
    assert.equal(nodeReport.granularity, 'day')
    const monthly = NodeEnergySchema.parse((await call(owner, 'GET', `/nodes/${node}/energy?granularity=month`)).body)
    near(monthly.total.energyWh, 200, 1e-6, 'monthly total')
    const account = AccountEnergySchema.parse((await call(owner, 'GET', '/energy')).body)
    assert.equal(account.trackedNodes, 1)
    near(account.total.energyWh, 200, 1e-6, 'account total')
    near(account.total.cost, 12, 1e-6, 'account cost')
    console.log('PASS node and account energy report exact kWh and cost with typed responses')

    const strangerReport = await call(stranger, 'GET', `/nodes/${node}/energy`)
    assert.equal(strangerReport.status, 404)
    const strangerSource = await call(stranger, 'PUT', `/nodes/${node}/energy/source`, { key: 'power.system.load' })
    assert.equal(strangerSource.status, 404)
    const strangerAccount = AccountEnergySchema.parse((await call(stranger, 'GET', '/energy')).body)
    assert.equal(strangerAccount.trackedNodes, 0)
    assert.equal(strangerAccount.total.energyWh, 0)
    assert.equal(strangerAccount.tariffSet, false)
    assert.deepEqual(EnergyTariffListSchema.parse((await call(stranger, 'GET', '/energy/tariffs')).body).tariffs, [])
    assert.equal(
        (await call(stranger, 'PUT', `/energy/tariffs/${tariff.id}`, tariffBody('2026-01-01T00:00:00Z', 1))).status,
        404,
    )
    assert.equal((await call(stranger, 'DELETE', `/energy/tariffs/${tariff.id}`)).status, 404)
    assert.equal(EnergyTariffListSchema.parse((await call(owner, 'GET', '/energy/tariffs')).body).tariffs.length, 1)
    console.log('PASS a second account sees and changes nothing of the first account over HTTP')

    const manual = await call(owner, 'PUT', `/nodes/${node}/energy/source`, { key: 'power.soc.cpu' })
    assert.equal(manual.status, 200)
    const manualSource = EnergySourceResponseSchema.parse(manual.body).source
    assert.equal(manualSource.key, 'power.soc.cpu')
    assert.equal(manualSource.selection, 'manual')
    const cleared = await call(owner, 'PUT', `/nodes/${node}/energy/source`, { key: null })
    const clearedSource = EnergySourceResponseSchema.parse(cleared.body).source
    assert.equal(clearedSource.key, 'power.system.load')
    assert.equal(clearedSource.selection, 'automatic')
    assert.equal((await call(owner, 'PUT', `/nodes/${node}/energy/source`, { key: 'power.missing' })).status, 400)
    assert.equal((await call(owner, 'PUT', `/nodes/${node}/energy/source`, { key: 5 })).status, 400)
    assert.equal((await call(owner, 'PUT', `/nodes/${node}/energy/source`, {})).status, 400)
    console.log('PASS the source override is set, cleared and validated over HTTP')

    const rejected = [
        ['POST', '/energy/tariffs', tariffBody('2026-02-01T00:00:00Z', 0)],
        ['POST', '/energy/tariffs', tariffBody('2026-02-01T00:00:00Z', 5, { currency: 'ZZZ' })],
        ['POST', '/energy/tariffs', tariffBody('2026-02-01T00:00:00Z', 5, { billingTimeZone: 'Nowhere/City' })],
        ['POST', '/energy/tariffs', tariffBody('yesterday', 5)],
        ['POST', '/energy/tariffs', {}],
        ['PUT', '/energy/tariffs/not-a-uuid', tariffBody('2026-02-01T00:00:00Z', 5)],
        ['GET', `/nodes/not-a-uuid/energy`],
        ['GET', `/nodes/${node}/energy?granularity=year`],
        ['GET', `/nodes/${node}/energy?from=2026-01-01T00:00:00Z`],
        ['GET', `/nodes/${node}/energy?from=2024-01-01T00:00:00Z&to=2026-01-01T00:00:00Z`],
        ['GET', `/nodes/${node}/energy?from=2026-02-01T00:00:00Z&to=2026-01-01T00:00:00Z`],
        ['GET', '/energy?from=nonsense&to=nonsense'],
    ]
    for (const [method, path, body] of rejected) {
        const response = await call(owner, method, path, body)
        assert.equal(response.status, 400, `${method} ${path} answered ${response.status}`)
        assert.equal(typeof response.body.message, 'string')
    }
    assert.equal(
        (await call(owner, 'PUT', `/energy/tariffs/${randomUUID()}`, tariffBody('2026-02-01T00:00:00Z', 5))).status,
        404,
    )
    console.log('PASS malformed tariffs, windows, identifiers and sources answer 400 or 404 with a message')

    const duplicate = await call(owner, 'POST', '/energy/tariffs', tariffBody('2026-01-01T00:00:00Z', 70))
    assert.equal(duplicate.status, 409)
    const second = await call(owner, 'POST', '/energy/tariffs', tariffBody('2026-03-01T00:00:00Z', 70))
    assert.equal(second.status, 201)
    const otherCurrency = await call(
        owner,
        'POST',
        '/energy/tariffs',
        tariffBody('2026-04-01T00:00:00Z', 1, { currency: 'EUR' }),
    )
    assert.equal(otherCurrency.status, 409)
    const otherZone = await call(
        owner,
        'POST',
        '/energy/tariffs',
        tariffBody('2026-04-01T00:00:00Z', 1, { billingTimeZone: 'UTC' }),
    )
    assert.equal(otherZone.status, 409)
    const removed = await call(owner, 'DELETE', `/energy/tariffs/${EnergyTariffSchema.parse(second.body).id}`)
    assert.deepEqual(removed.body, { ok: true })
    console.log('PASS duplicate starts and mixed currencies or zones answer 409 and removal answers ok')
} finally {
    await app?.close()
    await pool.query('DELETE FROM "user" WHERE id = ANY($1)', [[owner, stranger]])
    await pool.end()
}
