import assert from 'node:assert/strict'
import { BadRequestException, Logger, NotFoundException } from '@nestjs/common'
import { SECTION_MAX_BYTES } from '@fullstack-starter/shared'
import { z } from 'zod'
import { MonitorService } from '../../dist/monitor/monitor.service.js'
import { NodeQuota } from '../../dist/monitor/node-quota.js'
import { SectionMaintenance } from '../../dist/monitor/sections/section-maintenance.js'
import { SectionsController } from '../../dist/monitor/sections/sections.controller.js'
import { capabilityReport } from '../support/control-client.mjs'
import { createControlStack } from '../support/control-stack.mjs'

const NOT_CURRENT = ['stale', 'unknown', 'denied', 'unsupported', 'bogus']
const LOG_LEVELS = ['log', 'error', 'warn', 'debug', 'verbose', 'fatal']
const MINUTE_MS = 60_000
const HOUR_MS = 3_600_000

const worker = { pid: 77, started: '1700000001', name: 'Example worker', cpu: 12.5, memory: 2048, canQuit: false }

/**
 * Builds the metadata the agent registry writes into a section.
 *
 * @param {object} [overrides] Fields to replace.
 * @returns {object} The metadata fields.
 */
function metadata(overrides = {}) {
    return { tier: 'fast', status: 'ok', collectedAt: new Date().toISOString(), intervalMs: 2000, ...overrides }
}

/**
 * Runs work with the application logger silenced, so expected section drops do not clutter the output.
 *
 * @template T
 * @param {() => Promise<T>} work The work to run.
 * @returns {Promise<T>} The result of the work.
 */
async function quietly(work) {
    Logger.overrideLogger(false)
    try {
        return await work()
    } finally {
        Logger.overrideLogger(LOG_LEVELS)
    }
}

/**
 * Reads the capability report stored for the node.
 *
 * @param {import('./control-harness.mjs').ControlHarness} h The harness.
 * @param {{ nodeId: string }} node The node.
 * @returns {Promise<object | null>} The stored report.
 */
async function storedReport(h, node) {
    const { rows } = await h.pool.query('SELECT capabilities FROM monitor_node WHERE id = $1', [node.nodeId])
    return rows[0].capabilities
}

/**
 * Reads one section of a node the way the read API does.
 *
 * @param {import('./control-harness.mjs').ControlHarness} h The harness.
 * @param {{ nodeId: string }} node The node.
 * @param {string} name The section name.
 * @param {string} [owner] The account that reads.
 * @returns {Promise<object>} The section view.
 */
const section = (h, node, name, owner = h.user) => h.stack.sectionReader.read(owner, node.nodeId, name)

/**
 * Reads the names of the sections the read API lists for a node.
 *
 * @param {import('./control-harness.mjs').ControlHarness} h The harness.
 * @param {{ nodeId: string }} node The node.
 * @param {string} [owner] The account that reads.
 * @returns {Promise<string[]>} The section names.
 */
async function sectionNames(h, node, owner = h.user) {
    const { sections } = await h.stack.sectionReader.list(owner, node.nodeId)
    return sections.map(({ name }) => name)
}

/**
 * Reads the raw payload column of a stored section.
 *
 * @param {import('./control-harness.mjs').ControlHarness} h The harness.
 * @param {{ nodeId: string }} node The node.
 * @param {string} name The section name.
 * @returns {Promise<object | null | undefined>} The stored payload, or `undefined` without a row.
 */
async function storedPayload(h, node, name) {
    const { rows } = await h.pool.query('SELECT payload FROM monitor_node_section WHERE node_id = $1 AND name = $2', [
        node.nodeId,
        name,
    ])
    return rows[0]?.payload
}

/**
 * Checks that the capabilities section is stored without its metadata and only while it is current.
 *
 * @param {import('./control-harness.mjs').ControlHarness} h The harness.
 * @returns {Promise<void>} Resolves when all assertions held.
 */
async function checkCapabilitiesSection(h) {
    const node = await h.pair(h.user)
    const base = Date.now()
    const at = (step) => new Date(base + step * 1000).toISOString()
    const response = await h.ingest(node, {
        capabilities: {
            ...capabilityReport({ readOnly: true, reportedAt: at(1) }),
            ...metadata(),
            futureField: { nested: true },
        },
    })
    assert.equal(response.ok, true)
    const stored = await storedReport(h, node)
    assert.equal(stored.readOnly, true)
    for (const key of ['tier', 'status', 'collectedAt', 'intervalMs', 'futureField'])
        assert.equal(key in stored, false, `${key} must not be stored`)

    for (const [index, status] of NOT_CURRENT.entries()) {
        const attempt = {
            ...capabilityReport({ readOnly: false, reportedAt: at(10 + index) }),
            ...metadata({ status }),
        }
        assert.equal((await h.ingest(node, { capabilities: attempt })).ok, true)
        assert.equal((await storedReport(h, node)).readOnly, true, `a ${status} report must not replace the stored one`)
    }

    for (const broken of [{ version: 2 }, { tier: 'slow', status: 'unknown' }, 'text', [], null]) {
        assert.equal((await h.ingest(node, { capabilities: broken })).ok, true)
        assert.equal((await storedReport(h, node)).readOnly, true)
    }

    await h.ingest(node, { capabilities: { ...capabilityReport({ readOnly: false, reportedAt: at(30) }) } })
    assert.equal((await storedReport(h, node)).readOnly, false)
    assert.deepEqual(await sectionNames(h, node), [], 'the capabilities live in the node row, not in the section store')
    console.log('PASS capabilities section: stored without metadata, only while current, malformed never rejects')
}

/**
 * Checks the generic section store through the read API: typed and unvalidated sections, absence as no change,
 * the monotonic collection time, and the states of sections that carry no fresh value.
 *
 * @param {import('./control-harness.mjs').ControlHarness} h The harness.
 * @returns {Promise<void>} Resolves when all assertions held.
 */
async function checkGenericStore(h) {
    const node = await h.pair(h.user)
    assert.deepEqual((await h.stack.sectionReader.list(h.user, node.nodeId)).sections, [])
    const never = await section(h, node, 'smart')
    assert.deepEqual(
        [never.state, never.reportedStatus, never.validation, 'payload' in never, never.partial],
        ['unknown', 'unknown', 'unvalidated', false, false],
    )
    assert.equal((await section(h, node, 'processSample')).validation, 'typed')

    const collected = Date.now() - 1000
    const iso = (offset = 0) => new Date(collected + offset).toISOString()
    await h.ingest(node, {
        processSample: {
            ...metadata({ tier: 'medium', partial: true, collectedAt: iso(), intervalMs: 10_000 }),
            limit: 25,
            processes: [worker],
        },
        smart: {
            ...metadata({ tier: 'slow', collectedAt: iso(), intervalMs: 300_000 }),
            version: 2,
            disks: [{ ok: true }],
        },
    })
    assert.deepEqual(await sectionNames(h, node), ['processSample', 'smart'])
    const typed = await section(h, node, 'processSample')
    assert.deepEqual(
        [typed.state, typed.validation, typed.tier, typed.partial, typed.collectedAt, typed.intervalMs],
        ['current', 'typed', 'medium', true, iso(), 10_000],
    )
    assert.deepEqual(typed.payload, { limit: 25, processes: [worker] })
    const loose = await section(h, node, 'smart')
    assert.deepEqual([loose.validation, loose.sectionVersion, loose.state], ['unvalidated', 2, 'current'])
    assert.deepEqual(loose.payload, { version: 2, disks: [{ ok: true }] })

    await h.ingest(node)
    assert.equal((await section(h, node, 'processSample')).payload.processes.length, 1, 'absence is no change')

    const processAt = (offset, extra) => ({
        processSample: { ...metadata({ tier: 'medium', collectedAt: iso(offset) }), ...extra },
    })
    await h.ingest(node, processAt(-5000, { limit: 10, processes: [] }))
    assert.equal((await section(h, node, 'processSample')).payload.limit, 25, 'an older collection never replaces')
    await h.ingest(node, processAt(500, { limit: 30, processes: [] }))
    const replaced = await section(h, node, 'processSample')
    assert.deepEqual([replaced.payload.limit, replaced.collectedAt, replaced.partial], [30, iso(500), false])
    await h.ingest(node, processAt(-9000, { processes: [] }))
    assert.equal((await section(h, node, 'processSample')).collectedAt, iso(500), 'collectedAt never moves backward')

    await h.ingest(node, processAt(600, { limit: 40, processes: [worker, worker] }))
    for (const status of NOT_CURRENT) {
        await h.ingest(node, {
            processSample: { ...metadata({ status, collectedAt: iso(900) }), limit: 1, processes: [] },
        })
        const view = await section(h, node, 'processSample')
        const expected = status === 'bogus' ? 'unknown' : status
        assert.deepEqual([view.state, view.reportedStatus], [expected, expected])
        assert.equal(
            'payload' in view,
            status === 'stale',
            `only a stale section keeps showing its last value (${status})`,
        )
        assert.equal((await storedPayload(h, node, 'processSample')).limit, 40, `${status} must not replace the value`)
        assert.equal((await section(h, node, 'processSample')).collectedAt, iso(600), `${status} keeps the value time`)
    }
    await h.ingest(node, { processSample: { status: 'denied', tier: 'medium', partial: true } })
    assert.equal((await section(h, node, 'processSample')).state, 'denied')
    await h.ingest(node, processAt(1000, { limit: 50, processes: [] }))
    const recovered = await section(h, node, 'processSample')
    assert.deepEqual([recovered.state, recovered.payload.limit], ['current', 50])

    for (const broken of [{ processes: 'none' }, { status: 'ok' }, { processes: [{ pid: 'x' }] }, 5, [], null]) {
        assert.equal((await h.ingest(node, { processSample: broken })).ok, true)
        assert.equal((await storedPayload(h, node, 'processSample')).limit, 50)
    }
    console.log(
        'PASS generic section store: typed and unvalidated, absence is no change, monotonic, non current states',
    )
}

/**
 * Checks freshness at read time, the account isolation of every read and the reassignment of a node.
 *
 * @param {import('./control-harness.mjs').ControlHarness} h The harness.
 * @returns {Promise<void>} Resolves when all assertions held.
 */
async function checkFreshnessAndAccounts(h) {
    const node = await h.pair(h.user)
    const reader = h.stack.sectionReader
    const collected = Date.now()
    await h.ingest(node, {
        smart: {
            ...metadata({ tier: 'slow', collectedAt: new Date(collected).toISOString(), intervalMs: 10_000 }),
            disks: [],
        },
        sensors: { status: 'ok', readings: [] },
        fans: { ...metadata({ tier: 'medium', collectedAt: undefined }), rpm: 900 },
    })
    const at = (offsetMs) => collected + offsetMs
    assert.equal((await reader.read(h.user, node.nodeId, 'smart', at(30_000))).state, 'current')
    assert.equal((await reader.read(h.user, node.nodeId, 'smart', at(30_001))).state, 'stale')
    assert.equal((await section(h, node, 'sensors')).state, 'unknown', 'ok without a collection time')
    assert.equal((await section(h, node, 'fans')).state, 'unknown')

    await assert.rejects(reader.list(h.otherUser, node.nodeId), NotFoundException)
    await assert.rejects(reader.read(h.otherUser, node.nodeId, 'smart'), NotFoundException)
    const controller = new SectionsController(reader)
    const session = (id) => ({ user: { id } })
    assert.equal((await controller.list(session(h.user), node.nodeId)).sections.length, 3)
    await assert.rejects(controller.list(session(h.otherUser), node.nodeId), NotFoundException)
    await assert.rejects(async () => controller.read(session(h.user), node.nodeId, 'Bad-Name'), BadRequestException)
    await assert.rejects(async () => controller.read(session(h.user), node.nodeId, 'a'.repeat(40)), BadRequestException)
    assert.equal((await controller.read(session(h.user), node.nodeId, 'other')).state, 'unknown')

    const second = await h.pair(h.otherUser)
    await h.ingest(second, { smart: { ...metadata({ tier: 'slow' }), disks: ['other account'] } })
    assert.deepEqual((await section(h, node, 'smart')).payload, { disks: [] })
    assert.deepEqual((await section(h, second, 'smart', h.otherUser)).payload, { disks: ['other account'] })

    await h.pool.query('UPDATE monitor_node SET user_id = $2 WHERE id = $1', [node.nodeId, h.otherUser])
    assert.deepEqual(await sectionNames(h, node, h.otherUser), [], 'a moved node never shows the old sections')
    await assert.rejects(reader.list(h.user, node.nodeId), NotFoundException)
    await h.ingest(node, { fans: { ...metadata({ tier: 'medium' }), rpm: 1200 } })
    assert.deepEqual(await sectionNames(h, node, h.otherUser), ['fans'])
    assert.deepEqual((await section(h, node, 'fans', h.otherUser)).payload, { rpm: 1200 })
    await new SectionMaintenance(h.stack.sectionStore).run()
    await h.pool.query('UPDATE monitor_node SET user_id = $2 WHERE id = $1', [node.nodeId, h.user])
    assert.deepEqual(await sectionNames(h, node), [], 'the retention removed what the previous owner left behind')
    console.log('PASS section reads: freshness at read time, account isolated, moved node starts empty')
}

/**
 * Checks that an unknown section, a faulty sink and oversized or malformed sections never harm the sample, and
 * that the status events of a sink fire exactly on a change.
 *
 * @param {import('./control-harness.mjs').ControlHarness} h The harness.
 * @returns {Promise<void>} Resolves when all assertions held.
 */
async function checkExtensionPoint(h) {
    const node = await h.pair(h.user)
    const seen = []
    const changes = []
    h.stack.sections.register({
        section: 'faulty',
        schema: z.object({ count: z.number() }),
        ingest: async ({ client }) => {
            await client.query('SELECT 1 / 0')
        },
    })
    h.stack.sections.register({
        section: 'extra',
        schema: z.object({ value: z.string() }),
        ingest: async ({ payload, meta, node: owner, receivedAt, previousStatus }) => {
            seen.push({ payload, status: meta.status, nodeId: owner.id, receivedAt, previousStatus })
        },
        stateChanged: async ({ from, to, section: name, nodeId, userId }) => {
            changes.push([name, from, to, nodeId === node.nodeId, userId === h.user])
        },
    })

    await quietly(async () => {
        const response = await h.ingest(node, {
            unknownSection: { status: 'ok', anything: [1, 2, 3] },
            faulty: { ...metadata(), count: 1 },
            extra: { ...metadata({ tier: 'slow' }), value: 'kept', surplus: true },
            sections: { workloads: { tier: 'medium', status: 'ok', collectedAt: new Date().toISOString() } },
            processSample: { ...metadata({ tier: 'medium' }), processes: [worker] },
        })
        assert.equal(response.ok, true)
    })
    assert.deepEqual(
        seen.map(({ payload, status, nodeId, previousStatus }) => [payload, status, nodeId, previousStatus]),
        [[{ value: 'kept' }, 'ok', node.nodeId, undefined]],
    )
    assert.deepEqual(changes, [['extra', undefined, 'ok', true, true]])
    assert.equal(await storedPayload(h, node, 'faulty'), undefined, 'a failing hook rolls its own write back')
    assert.equal(h.stack.sectionDrops.snapshot()['faulty:failed'] > 0, true)
    assert.deepEqual(await sectionNames(h, node), ['extra', 'processSample', 'unknownSection'])
    const { rows } = await h.pool.query('SELECT sample_at FROM monitor_node WHERE id = $1', [node.nodeId])
    assert.notEqual(rows[0].sample_at, null, 'the metrics of the sample still commit')

    const extra = (overrides, value) => ({ extra: { ...metadata({ tier: 'slow', ...overrides }), value } })
    await h.ingest(node, extra({}, 'again'))
    assert.deepEqual([seen.length, changes.length, seen[1].previousStatus], [2, 1, 'ok'])
    await h.ingest(node, extra({ status: 'denied' }, 'x'))
    assert.deepEqual(changes.at(-1).slice(0, 3), ['extra', 'ok', 'denied'])
    assert.equal(seen.at(-1).status, 'denied', 'a non current delivery still reaches the hook with its status')
    await h.ingest(node, extra({}, 'back'))
    assert.deepEqual(changes.at(-1).slice(0, 3), ['extra', 'denied', 'ok'])
    assert.equal(seen.length, 4)

    await quietly(async () => {
        await h.ingest(node, { extra: { status: 'ok', value: 1 } })
        await h.ingest(node, { extra: { status: 'ok', value: 'x'.repeat(SECTION_MAX_BYTES) } })
        await h.ingest(node, { extra: [] })
        await h.ingest(node, { 'Not a name': { status: 'ok' }, noStatus: { value: 1 } })
    })
    assert.equal(seen.length, 4)
    assert.equal((await section(h, node, 'extra')).payload.value, 'back')
    assert.deepEqual(await sectionNames(h, node), ['extra', 'processSample', 'unknownSection'])
    const drops = h.stack.sectionDrops.snapshot()
    assert.equal(drops['extra:invalid'] > 0 && drops['extra:size'] > 0 && drops['noStatus:status'] > 0, true)
    assert.deepEqual(h.stack.sections.sections(), ['capabilities', 'faulty', 'extra'])
    console.log(
        'PASS sample section extension point: unknown sections tolerated, faulty sink isolated, events on change',
    )
}

/**
 * Checks the size budget and the section count limit of one node, with a stack that has tiny limits.
 *
 * @param {import('./control-harness.mjs').ControlHarness} h The harness.
 * @returns {Promise<void>} Resolves when all assertions held.
 */
async function checkBudget(h) {
    const sectionPolicy = { ...h.stack.sectionPolicy, nodeBudgetBytes: 2000, maxSectionsPerNode: 3 }
    const stack = createControlStack(h.pool, { sectionPolicy })
    const original = h.monitor
    h.monitor = new MonitorService({ pool: h.pool }, new NodeQuota({ pool: h.pool }), stack.commands, stack.sections)
    const node = await h.pair(h.user)
    const blob = (size) => ({ ...metadata({ tier: 'slow' }), blob: 'x'.repeat(size) })
    const stored = async (name) =>
        (await stack.sectionReader.list(h.user, node.nodeId)).sections.find((s) => s.name === name)
    try {
        await quietly(async () => {
            await h.ingest(node, { alpha: blob(1000), beta: blob(800), gamma: { ...metadata(), v: 1 } })
            const names = (await stack.sectionReader.list(h.user, node.nodeId)).sections.map(({ name }) => name)
            assert.deepEqual(names, ['alpha', 'beta', 'gamma'])

            assert.equal((await h.ingest(node, { delta: { ...metadata(), v: 1 } })).ok, true)
            assert.equal(await stored('delta'), undefined, 'a fourth section is refused')
            assert.equal(stack.sectionDrops.snapshot()['delta:budget'], 1)

            await h.ingest(node, { gamma: blob(300) })
            assert.equal((await stored('gamma')).payload.v, 1, 'over budget keeps the old value')
            assert.equal(stack.sectionDrops.snapshot()['gamma:budget'], 1)

            await h.ingest(node, { alpha: blob(2500) })
            assert.equal((await stored('alpha')).payload.blob.length, 1000)

            await h.ingest(node, { alpha: blob(500) })
            assert.equal((await stored('alpha')).payload.blob.length, 500)
            await h.ingest(node, { gamma: blob(600) })
            assert.equal((await stored('gamma')).payload.blob.length, 600)
        })
    } finally {
        h.monitor = original
    }
    console.log('PASS section budget: per node byte and count limits refuse writes, old values stay')
}

/**
 * Checks the retention of stored sections, including the shorter window of the process list.
 *
 * @param {import('./control-harness.mjs').ControlHarness} h The harness.
 * @returns {Promise<void>} Resolves when all assertions held.
 */
async function checkRetention(h) {
    const node = await h.pair(h.user)
    await h.ingest(node, {
        processSample: { ...metadata({ tier: 'medium' }), processes: [worker] },
        smart: { ...metadata({ tier: 'slow' }), disks: [] },
    })
    const maintenance = new SectionMaintenance(h.stack.sectionStore)
    const now = Date.now()
    await maintenance.run(new Date(now + 10 * MINUTE_MS))
    assert.deepEqual(await sectionNames(h, node), ['processSample', 'smart'])
    await maintenance.run(new Date(now + 16 * MINUTE_MS))
    assert.deepEqual(await sectionNames(h, node), ['smart'], 'the process list expires after 15 minutes')
    await maintenance.run(new Date(now + 167 * HOUR_MS))
    assert.deepEqual(await sectionNames(h, node), ['smart'])
    await maintenance.run(new Date(now + 169 * HOUR_MS))
    assert.deepEqual(await sectionNames(h, node), [], 'any other section expires after seven days')
    console.log('PASS section retention: per name override and default window')
}

/**
 * Runs the checks of the generic section store and its sample section extension point against real Postgres.
 *
 * @param {import('./control-harness.mjs').ControlHarness} h The harness.
 * @returns {Promise<void>} Resolves when every check passed.
 */
export async function checkSections(h) {
    await checkCapabilitiesSection(h)
    await checkGenericStore(h)
    await checkFreshnessAndAccounts(h)
    await checkExtensionPoint(h)
    await checkBudget(h)
    await checkRetention(h)
}
