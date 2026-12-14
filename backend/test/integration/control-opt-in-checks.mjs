import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { NotFoundException } from '@nestjs/common'
import { capabilityReport } from '../support/control-client.mjs'

const EXAMPLES = new URL('../../../docs/spec/sections/examples/', import.meta.url)
const OPT_IN_SECTIONS = ['authEvents', 'listeners', 'meshVpn']
const SECONDS_BETWEEN_REPORTS = 5

const example = (name) => JSON.parse(readFileSync(new URL(`${name}.json`, EXAMPLES), 'utf8'))
const fresh = (name) => ({ ...example(name), status: 'ok', collectedAt: new Date().toISOString() })

/**
 * Builds a capability report that is newer than the previous ones of the same run.
 *
 * @param {object} policy The policy flags to set.
 * @param {number} step The position of the report in the run.
 * @returns {object} The report.
 */
const report = (policy, step) =>
    capabilityReport({
        policy,
        reportedAt: new Date(Date.now() + step * SECONDS_BETWEEN_REPORTS * 1000).toISOString(),
    })

const ALL_ON = { networkInventory: true, vpnInventory: true, auditEvents: true }

/**
 * Reads the sections of a node the way the read API lists them, by name.
 *
 * @param {import('./control-harness.mjs').ControlHarness} h The harness.
 * @param {{ nodeId: string }} node The node.
 * @returns {Promise<Record<string, object>>} The views by name.
 */
async function viewsOf(h, node) {
    const { sections } = await h.stack.sectionReader.list(h.user, node.nodeId)
    return Object.fromEntries(sections.map((section) => [section.name, section]))
}

/**
 * Reads the stored rows of the opt-in sections, to prove that nothing is kept beneath the withheld view.
 *
 * @param {import('./control-harness.mjs').ControlHarness} h The harness.
 * @param {{ nodeId: string }} node The node.
 * @returns {Promise<Record<string, { status: string, payload: object | null, size_bytes: number }>>} The rows by name.
 */
async function rowsOf(h, node) {
    const { rows } = await h.pool.query(
        'SELECT name, status, payload, size_bytes FROM monitor_node_section WHERE node_id = $1 AND name = ANY($2)',
        [node.nodeId, OPT_IN_SECTIONS],
    )
    return Object.fromEntries(rows.map((row) => [row.name, row]))
}

const withheld = (view, capability) =>
    assert.deepEqual(
        [view.state, view.reportedStatus, view.reason, view.capability, 'payload' in view],
        ['denied', 'denied', 'capabilityMissing', capability, false],
    )

/**
 * Checks that switching an opt-in capability off withdraws the stored value, hides the section and refuses a late
 * delivery, that an agent that reports `denied` itself keeps working, and that switching it on again restores the data.
 *
 * @param {import('./control-harness.mjs').ControlHarness} h The harness.
 * @returns {Promise<void>} Resolves when all assertions held.
 */
async function checkRevocationLifecycle(h) {
    const node = await h.pair(h.user)
    await h.ingest(node, {
        capabilities: report(ALL_ON, 1),
        listeners: fresh('listeners'),
        meshVpn: fresh('meshVpn'),
        authEvents: fresh('authEvents'),
    })
    const granted = await viewsOf(h, node)
    for (const name of OPT_IN_SECTIONS) assert.equal(granted[name].state, 'current', name)
    assert.ok(granted.listeners.payload.listeners.length > 0)

    await h.ingest(node, { capabilities: report({ ...ALL_ON, networkInventory: false }, 2) })
    const revoked = await viewsOf(h, node)
    withheld(revoked.listeners, 'networkInventory')
    assert.deepEqual([revoked.meshVpn.state, revoked.authEvents.state], ['current', 'current'])
    withheld(await h.stack.sectionReader.read(h.user, node.nodeId, 'listeners'), 'networkInventory')
    const rows = await rowsOf(h, node)
    assert.deepEqual([rows.listeners.status, rows.listeners.payload, rows.listeners.size_bytes], ['denied', null, 0])
    assert.notEqual(rows.meshVpn.payload, null)

    await h.ingest(node, { listeners: fresh('listeners') })
    assert.equal((await rowsOf(h, node)).listeners.payload, null, 'a late delivery stores no value')
    withheld((await viewsOf(h, node)).listeners, 'networkInventory')

    assert.equal((await h.ingest(node, { listeners: { status: 'denied', tier: 'slow' } })).ok, true)
    withheld((await viewsOf(h, node)).listeners, 'networkInventory')

    await h.ingest(node, { capabilities: report(ALL_ON, 3), listeners: fresh('listeners') })
    const restored = (await viewsOf(h, node)).listeners
    assert.equal(restored.state, 'current')
    assert.ok(restored.payload.listeners.length > 0)
    assert.equal('reason' in restored, false)

    await h.ingest(node, {
        capabilities: report({ networkInventory: false, vpnInventory: false, auditEvents: false }, 4),
    })
    const none = await viewsOf(h, node)
    withheld(none.listeners, 'networkInventory')
    withheld(none.meshVpn, 'vpnInventory')
    withheld(none.authEvents, 'auditEvents')
    for (const row of Object.values(await rowsOf(h, node)))
        assert.deepEqual([row.status, row.payload], ['denied', null])
    console.log('PASS opt-in capability off: the value is withdrawn, the section reads denied, late data is refused')
}

/**
 * Checks that only an explicit switch-off of a current report counts: an agent that does not know the flag, a view
 * that went stale and another account's node reveal or hide nothing they should not.
 *
 * @param {import('./control-harness.mjs').ControlHarness} h The harness.
 * @returns {Promise<void>} Resolves when all assertions held.
 */
async function checkOnlyExplicitRevocationCounts(h) {
    const old = await h.pair(h.user)
    await h.ingest(old, { capabilities: report({}, 1), listeners: fresh('listeners'), meshVpn: fresh('meshVpn') })
    const kept = await viewsOf(h, old)
    assert.deepEqual([kept.listeners.state, kept.meshVpn.state], ['current', 'current'])
    assert.equal('reason' in kept.listeners, false)

    const node = await h.pair(h.user)
    await h.ingest(node, { capabilities: report(ALL_ON, 1), listeners: fresh('listeners') })
    const switchedOff = `UPDATE monitor_node SET capabilities = jsonb_set(capabilities, '{policy,networkInventory}', 'false'),
         capabilities_seen_at = now() - $2::interval WHERE id = $1`
    await h.pool.query(switchedOff, [node.nodeId, '4 hours'])
    const stale = (await viewsOf(h, node)).listeners
    assert.equal(stale.state, 'current', 'a report that went stale revokes nothing')
    assert.ok(stale.payload)
    await h.pool.query(switchedOff, [node.nodeId, '0 seconds'])
    withheld((await viewsOf(h, node)).listeners, 'networkInventory')

    await assert.rejects(() => h.stack.sectionReader.list(h.otherUser, node.nodeId), NotFoundException)
    await assert.rejects(() => h.stack.sectionReader.read(h.otherUser, node.nodeId, 'listeners'), NotFoundException)
    console.log('PASS opt-in capability off: only a current report that says so counts, other accounts get 404')
}

/**
 * Runs the checks of the opt-in withdrawal against real Postgres.
 *
 * @param {import('./control-harness.mjs').ControlHarness} h The harness.
 * @returns {Promise<void>} Resolves when every check passed.
 */
export async function checkOptInWithdrawal(h) {
    await checkRevocationLifecycle(h)
    await checkOnlyExplicitRevocationCounts(h)
}
