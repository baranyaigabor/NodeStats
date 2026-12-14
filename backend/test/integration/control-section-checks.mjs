import assert from 'node:assert/strict'
import { Logger } from '@nestjs/common'
import { SECTION_MAX_BYTES } from '@fullstack-starter/shared'
import { z } from 'zod'
import { PROCESS_SAMPLE_MAX_AGE_MS } from '../../dist/monitor/sections/process-sample-store.js'
import { capabilityReport } from '../support/control-client.mjs'

const NOT_CURRENT = ['stale', 'unknown', 'denied', 'unsupported', 'bogus']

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
    console.log('PASS capabilities section: stored without metadata, only while current, malformed never rejects')
}

/**
 * Checks the process sample sink: latest value wins, absence changes nothing, other statuses are ignored.
 *
 * @param {import('./control-harness.mjs').ControlHarness} h The harness.
 * @returns {Promise<void>} Resolves when all assertions held.
 */
async function checkProcessSection(h) {
    const node = await h.pair(h.user)
    const { processSamples } = h.stack
    const latest = (owner = h.user, now = new Date()) => processSamples.latest(owner, node.nodeId, now)
    assert.equal(await latest(), undefined)

    await h.ingest(node, {
        processSample: { ...metadata({ tier: 'medium', partial: true }), limit: 25, processes: [worker] },
    })
    const first = await latest()
    assert.deepEqual(
        [first.partial, first.limit, first.processes.map(({ name }) => name)],
        [true, 25, ['Example worker']],
    )
    assert.equal('tier' in first, false)
    assert.equal(await latest(h.otherUser), undefined)

    await h.ingest(node)
    assert.equal((await latest()).processes.length, 1)

    for (const status of NOT_CURRENT) {
        await h.ingest(node, { processSample: { ...metadata({ status }), processes: [] } })
        assert.equal((await latest()).processes.length, 1, `a ${status} sample must not replace the stored one`)
    }
    for (const broken of [{ processes: 'none' }, { processes: [{ pid: 'x' }] }, {}, 5]) {
        assert.equal((await h.ingest(node, { processSample: broken })).ok, true)
        assert.equal((await latest()).processes.length, 1)
    }

    await h.ingest(node, { processSample: { ...metadata({ tier: 'medium' }), processes: [] } })
    assert.deepEqual((await latest()).processes, [])
    const later = new Date(Date.now() + PROCESS_SAMPLE_MAX_AGE_MS + 1000)
    assert.equal(await latest(h.user, later), undefined)
    console.log('PASS processSample section: latest partial snapshot, absence is no change, ages out, account scoped')
}

/**
 * Checks that unknown sections are tolerated and that a faulty or oversized section never harms the sample.
 *
 * @param {import('./control-harness.mjs').ControlHarness} h The harness.
 * @returns {Promise<void>} Resolves when all assertions held.
 */
async function checkExtensionPoint(h) {
    const node = await h.pair(h.user)
    const seen = []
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
        ingest: async ({ payload, meta, node: owner, receivedAt }) => {
            seen.push({ payload, status: meta.status, nodeId: owner.id, receivedAt })
        },
    })

    const logLevels = ['log', 'error', 'warn', 'debug', 'verbose', 'fatal']
    Logger.overrideLogger(false)
    try {
        const response = await h.ingest(node, {
            unknownSection: { anything: [1, 2, 3] },
            faulty: { count: 1 },
            extra: { ...metadata({ tier: 'slow' }), value: 'kept', surplus: true },
            sections: { workloads: { tier: 'medium', status: 'ok', collectedAt: new Date().toISOString() } },
            processSample: { ...metadata({ tier: 'medium' }), processes: [worker] },
        })
        assert.equal(response.ok, true)
    } finally {
        Logger.overrideLogger(logLevels)
    }
    assert.deepEqual(
        seen.map(({ payload, status, nodeId }) => [payload, status, nodeId]),
        [[{ value: 'kept' }, 'ok', node.nodeId]],
    )
    assert.equal((await h.stack.processSamples.latest(h.user, node.nodeId, new Date())).processes.length, 1)
    const { rows } = await h.pool.query('SELECT sample_at FROM monitor_node WHERE id = $1', [node.nodeId])
    assert.notEqual(rows[0].sample_at, null)

    await h.ingest(node, { extra: { value: 1 } })
    await h.ingest(node, { extra: { value: 'x'.repeat(SECTION_MAX_BYTES) } })
    await h.ingest(node, { extra: [] })
    await h.ingest(node)
    assert.equal(seen.length, 1)
    assert.deepEqual(h.stack.sections.sections(), ['capabilities', 'processSample', 'faulty', 'extra'])
    console.log(
        'PASS sample section extension point: unknown sections tolerated, faulty sink isolated, bounds enforced',
    )
}

/**
 * Runs the checks of the sample section extension point against real Postgres.
 *
 * @param {import('./control-harness.mjs').ControlHarness} h The harness.
 * @returns {Promise<void>} Resolves when every check passed.
 */
export async function checkSections(h) {
    await checkCapabilitiesSection(h)
    await checkProcessSection(h)
    await checkExtensionPoint(h)
}
