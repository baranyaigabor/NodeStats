import 'reflect-metadata'
import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { Pool } from 'pg'
import { CleanupDryRunInputSchema, CleanupItemIdSchema } from '@fullstack-starter/shared'
import { runMigrations } from '../../dist/database/migrations.js'
import { CleanupInventorySink } from '../../dist/monitor/cleanup/cleanup-section-sink.js'
import { CleanupService } from '../../dist/monitor/cleanup/cleanup.service.js'
import { CleanupSettlement } from '../../dist/monitor/cleanup/cleanup-settlement.js'
import { CleanupStore } from '../../dist/monitor/cleanup/cleanup-store.js'
import { capabilityReport } from '../support/control-client.mjs'

const adminUrl = new URL(process.env.TEST_DATABASE_URL || 'invalid:')
assert.ok(adminUrl.pathname.endsWith('_test'), 'TEST_DATABASE_URL must select a disposable database ending in _test')
process.env.BETTER_AUTH_SECRET = 'cleanup-integration-secret-test-only'
process.env.MAIL_PROVIDER = 'disabled'
process.env.CONTROL_TEST_PORT ??= '41350'

const { ControlHarness, refusal, until } = await import('./control-harness.mjs')

const databaseName = 'cleanup_' + randomBytes(4).toString('hex') + '_test'
const admin = new Pool({ connectionString: new URL('/postgres', adminUrl).toString() })
await admin.query(`CREATE DATABASE ${databaseName}`)
const databaseUrl = new URL('/' + databaseName, adminUrl).toString()
const pool = new Pool({ connectionString: databaseUrl, options: '-c search_path=public', max: 12 })
pool.on('error', () => undefined)

const ALLOWED = capabilityReport({ policy: { cleanup: true } })
const IMAGE = 'docker/local/-/image/nginx:1.27'
const VOLUME = 'docker/local/-/volume/data'
const LAYER = 'docker/local/-/danglingLayer/abc'
const CACHE = 'docker/local/-/buildCache/main'
const LOG = 'system/local/-/systemLog/journal'

const resource = (id, overrides = {}) => ({
    id,
    kind: id.split('/')[3],
    engine: id.split('/')[0],
    name: id.split('/')[4],
    instance: `instance-of-${id}`,
    estimatedBytes: 4096,
    inUse: false,
    executable: id !== LOG,
    ...overrides,
})

const inventorySection = (resources, overrides = {}) => ({
    version: 1,
    engines: { docker: 'available', kubernetes: 'unavailable' },
    systemLog: 'available',
    complete: true,
    summary: [{ kind: 'image', count: 1, inUseCount: 0, reclaimableBytes: 4096 }],
    resources,
    ...overrides,
})

const DEFAULT_RESOURCES = [IMAGE, VOLUME, LAYER, CACHE, LOG].map((id) => resource(id))
const select = (...ids) => ids.map((id) => ({ id, instance: `instance-of-${id}` }))

async function pass(name, work) {
    await work()
    console.log('PASS ' + name)
}

async function createAccount(id) {
    await pool.query('INSERT INTO "user" (id,name,email,created_at,updated_at) VALUES ($1,$1,$2,now(),now())', [
        id,
        id + '@example.test',
    ])
    return id
}

const commandsOf = async (nodeId) =>
    (
        await pool.query(`SELECT * FROM monitor_command WHERE node_id=$1 AND kind='cleanup' ORDER BY created_at`, [
            nodeId,
        ])
    ).rows

const countRows = async (table, nodeId) =>
    Number((await pool.query(`SELECT count(*) FROM ${table} WHERE node_id=$1`, [nodeId])).rows[0].count)

try {
    await runMigrations(pool)
    const user = await createAccount('cleanup_owner')
    const otherUser = await createAccount('cleanup_other')
    const harness = new ControlHarness({ pool, user, otherUser })
    const store = new CleanupStore({ pool })
    const settlement = new CleanupSettlement(store, harness.stack.outputs)
    harness.stack.outputs.register(settlement)
    harness.stack.sections.register(new CleanupInventorySink(store))
    const service = new CleanupService(store, harness.stack.nodes, harness.stack.commands)
    await harness.start()

    const publish = (node, resources = DEFAULT_RESOURCES, overrides = {}) =>
        harness.report(node, { cleanupInventory: inventorySection(resources, overrides) })
    const connectAgent = async (node, { capabilities = ALLOWED, inventory = true } = {}) => {
        await harness.report(node, inventory ? { cleanupInventory: inventorySection(DEFAULT_RESOURCES) } : {})
        return harness.connect(node, { capabilities })
    }
    const nextCleanup = (agent) => agent.next((message) => message.type === 'command' && message.kind === 'cleanup')
    const settle = (at = new Date()) => settlement.settleActive(at)
    const outcome = (dryRun, results) => ({ cleanup: { dryRun, results } })
    const labels = {
        removed: 'removed',
        wouldRemove: 'would remove',
        skippedInUse: 'skipped, in use',
        skippedMissing: 'skipped, missing',
        unsupported: 'unsupported',
        failed: 'failed',
        cancelled: 'cancelled',
    }
    const countOf = (results, status) => results.filter((entry) => entry.status === status).length
    const reclaimedOf = (results) =>
        results
            .filter((entry) => entry.status === 'removed')
            .reduce((sum, entry) => sum + (entry.reclaimedBytes ?? 0), 0)
    const counts = (results) =>
        `${countOf(results, 'removed')} removed (${reclaimedOf(results)} bytes reclaimed), ` +
        `${countOf(results, 'wouldRemove')} would be removed, ${countOf(results, 'skippedInUse')} skipped in use, ` +
        `${countOf(results, 'skippedMissing')} skipped missing, ${countOf(results, 'unsupported')} unsupported, ` +
        `${countOf(results, 'failed')} failed, ${countOf(results, 'cancelled')} cancelled`
    const lineOf = (entry) => `${labels[entry.status]}: ${entry.id}${entry.message ? ` (${entry.message})` : ''}`
    const agentReport = (dryRun, results) =>
        [...results.map(lineOf), `${dryRun ? 'Dry run' : 'Cleanup'}: ${counts(results)}`].join('\n')
    const problems = (results, status) =>
        `${counts(results)}. ${results
            .filter((entry) => entry.status === status)
            .slice(0, 3)
            .map(lineOf)
            .join('; ')}`
    const reply = (agent, command, dryRun, results) => {
        if (results.some((entry) => entry.status === 'failed')) {
            agent.result(command.id, 'failed', {
                error: { code: 'cleanupFailed', message: problems(results, 'failed') },
            })
        } else if (results.some((entry) => entry.status === 'unsupported')) {
            agent.result(command.id, 'unavailable', {
                error: { code: 'notSupported', message: problems(results, 'unsupported') },
            })
        } else {
            agent.result(command.id, 'succeeded', { output: { logs: agentReport(dryRun, results) } })
        }
    }
    const answer = (agent, command, dryRun, results) => {
        agent.ack(command.id, 'running')
        reply(agent, command, dryRun, results)
    }

    try {
        await pass(
            'the inventory is unknown without a report, listed after one and kept when a section is not current',
            async () => {
                const bare = await harness.pair(user)
                await harness.report(bare)
                assert.equal((await service.inventory(user, bare.nodeId)).state, 'unknown')
                const unknown = await refusal(service.dryRun(user, bare.nodeId, { items: select(IMAGE) }))
                assert.deepEqual([unknown.status, unknown.code], [409, 'INVENTORY_UNKNOWN'])
                await publish(bare)
                const view = await service.inventory(user, bare.nodeId)
                assert.equal(view.state, 'available')
                assert.equal(view.resources.length, 5)
                const log = view.resources.find((entry) => entry.id === LOG)
                assert.equal(log.selectable, false)
                assert.match(log.blockedReason, /provider/)
                assert.equal(view.resources.find((entry) => entry.id === IMAGE).selectable, true)
                const revision = view.revision
                await harness.report(bare, {
                    cleanupInventory: { ...inventorySection([resource(IMAGE)]), status: 'denied' },
                })
                assert.equal((await service.inventory(user, bare.nodeId)).revision, revision)
                await publish(bare, [resource(IMAGE), { id: '/etc/passwd', kind: 'image' }])
                assert.equal((await service.inventory(user, bare.nodeId)).resources.length, 1)
                await pool.query(
                    `UPDATE monitor_cleanup_inventory SET received_at = now() - interval '2 hours' WHERE node_id=$1`,
                    [bare.nodeId],
                )
                const stale = await service.inventory(user, bare.nodeId)
                assert.equal(stale.state, 'stale')
                assert.equal(stale.resources[0].selectable, false)
                const refused = await refusal(service.dryRun(user, bare.nodeId, { items: select(IMAGE) }))
                assert.deepEqual([refused.status, refused.code], [409, 'INVENTORY_STALE'])
            },
        )

        await pass(
            'a node without the effective cleanup or container engine capability is refused and leaves no job behind',
            async () => {
                const denied = await harness.pair(user)
                await connectAgent(denied, { capabilities: capabilityReport() })
                const missing = await refusal(service.dryRun(user, denied.nodeId, { items: select(IMAGE) }))
                assert.deepEqual([missing.status, missing.code], [403, 'CAPABILITY_MISSING'])
                const readOnly = await harness.pair(user)
                await connectAgent(readOnly, {
                    capabilities: capabilityReport({ readOnly: true, policy: { cleanup: true } }),
                })
                const locked = await refusal(service.dryRun(user, readOnly.nodeId, { items: select(IMAGE) }))
                assert.deepEqual([locked.status, locked.code], [403, 'CAPABILITY_READ_ONLY'])
                const noEngine = await harness.pair(user)
                await connectAgent(noEngine, {
                    capabilities: capabilityReport({ policy: { cleanup: true, dockerControl: false } }),
                })
                const engineOff = await refusal(service.dryRun(user, noEngine.nodeId, { items: select(IMAGE) }))
                assert.deepEqual([engineOff.status, engineOff.code], [403, 'CAPABILITY_MISSING'])
                assert.match(engineOff.message, /container engine control/)
                const legacy = await harness.pair(user)
                await publish(legacy)
                const unknown = await refusal(service.dryRun(user, legacy.nodeId, { items: select(IMAGE) }))
                assert.deepEqual([unknown.status, unknown.code], [403, 'NOT_SUPPORTED'])
                const offline = await harness.pair(user)
                await harness.report(offline, {
                    capabilities: ALLOWED,
                    cleanupInventory: inventorySection(DEFAULT_RESOURCES),
                })
                const detached = await refusal(service.dryRun(user, offline.nodeId, { items: select(IMAGE) }))
                assert.deepEqual([detached.status, detached.code], [409, 'AGENT_OFFLINE'])
                for (const node of [denied, readOnly, noEngine, legacy, offline]) {
                    assert.equal((await service.jobs(user, node.nodeId)).jobs.length, 0)
                    assert.equal((await commandsOf(node.nodeId)).length, 0)
                    assert.equal(await countRows('monitor_cleanup_item', node.nodeId), 0)
                }
            },
        )

        await pass('selection is item by item: no prune-all, no path, no system log, no unknown object', async () => {
            assert.equal(CleanupDryRunInputSchema.safeParse({ all: true }).success, false)
            assert.equal(CleanupDryRunInputSchema.safeParse({ items: [] }).success, false)
            assert.equal(
                CleanupDryRunInputSchema.safeParse({ items: [{ id: IMAGE, instance: 'x' }], kind: 'image' }).success,
                false,
            )
            assert.equal(CleanupItemIdSchema.safeParse('/var/log/journal').success, false)
            assert.equal(CleanupItemIdSchema.safeParse('docker/local/-/image/../../etc').success, false)
            assert.equal(CleanupItemIdSchema.safeParse(IMAGE).success, true)
            const node = await harness.pair(user)
            await connectAgent(node)
            const changes = async (items) => (await refusal(service.dryRun(user, node.nodeId, { items }))).changes
            assert.deepEqual(await changes(select(LOG)), [{ id: LOG, change: 'notSelectable' }])
            assert.deepEqual(await changes(select('docker/local/-/image/ghost')), [
                { id: 'docker/local/-/image/ghost', change: 'missing' },
            ])
            assert.deepEqual(await changes([{ id: IMAGE, instance: 'a different object' }]), [
                { id: IMAGE, change: 'recreated' },
            ])
            assert.equal((await service.jobs(user, node.nodeId)).jobs.length, 0)
        })

        await pass(
            'a protected object is listed with its reason, refused in a dry run and every object is assessed',
            async () => {
                const kept = 'docker/local/-/image/app:keep'
                const keptNode = await harness.pair(user)
                await harness.report(keptNode, {
                    cleanupInventory: inventorySection(
                        [
                            resource(kept, {
                                facts: {
                                    repository: 'app',
                                    tag: 'keep',
                                    pullable: true,
                                    keep: true,
                                    createdAt: new Date().toISOString(),
                                },
                            }),
                            resource(CACHE),
                        ],
                        { version: 2, projects: [{ name: 'shop', running: 1, stopped: 0 }] },
                    ),
                })
                const view = await service.inventory(user, keptNode.nodeId)
                const object = view.resources.find((entry) => entry.id === kept)
                assert.equal(object.selectable, false)
                assert.equal(object.blockedReason, 'Protected by the label nodestats.cleanup=keep')
                assert.equal(object.assessment.level, 'protected')
                assert.equal(object.assessment.recommended, false)
                assert.ok(view.resources.every((entry) => entry.assessment !== null))
                const projects = (
                    await pool.query('SELECT projects FROM monitor_cleanup_inventory WHERE node_id=$1', [
                        keptNode.nodeId,
                    ])
                ).rows[0].projects
                assert.deepEqual(projects, [{ name: 'shop', running: 1, stopped: 0 }])
                const refused = await refusal(
                    service.dryRun(user, keptNode.nodeId, { items: [{ id: kept, instance: `instance-of-${kept}` }] }),
                )
                assert.equal(refused.code, 'PROTECTED')
                assert.deepEqual(refused.protectedIds, [kept])
                assert.deepEqual(refused.items, [
                    {
                        id: kept,
                        source: 'label',
                        reason: 'Protected by the label nodestats.cleanup=keep',
                        protectionId: null,
                    },
                ])
                assert.equal(await countRows('monitor_cleanup_job', keptNode.nodeId), 0)
            },
        )

        await pass(
            'pins and pattern protections are account-isolated and refused at both dry run and approval',
            async () => {
                const pinNode = await harness.pair(user)
                const pinAgent = await connectAgent(pinNode)
                const apiImage = 'docker/local/-/image/api:latest'
                const shopVol = 'docker/local/-/volume/shop_db'
                const plainCache = 'docker/local/-/buildCache/scratch'
                await harness.report(pinNode, {
                    cleanupInventory: inventorySection(
                        [
                            resource(apiImage, {
                                facts: { repository: 'api', tag: 'latest', pullable: true },
                            }),
                            resource(shopVol, { facts: { composeProject: 'shop' } }),
                            resource(plainCache),
                        ],
                        { version: 2 },
                    ),
                })

                // Add pattern pins and verify account isolation
                const repoPin = await service.addProtection(user, pinNode.nodeId, {
                    kind: 'imageRepository',
                    value: 'api',
                    label: 'Every image of api',
                })
                const volPin = await service.addProtection(user, pinNode.nodeId, {
                    kind: 'composeProjectVolume',
                    value: 'shop',
                })
                const duplicate = await service.addProtection(user, pinNode.nodeId, {
                    kind: 'imageRepository',
                    value: 'api',
                })
                assert.equal(duplicate.id, repoPin.id)

                await assert.rejects(service.protections(otherUser, pinNode.nodeId), /not found/i)
                await assert.rejects(
                    service.addProtection(otherUser, pinNode.nodeId, { kind: 'item', value: plainCache }),
                    /not found/i,
                )
                await assert.rejects(service.deleteProtection(otherUser, pinNode.nodeId, repoPin.id), /not found/i)

                // Dry run refuses pattern-protected objects with 409 PROTECTED
                const dryRefused = await refusal(
                    service.dryRun(user, pinNode.nodeId, { items: select(apiImage, shopVol) }),
                )
                assert.equal(dryRefused.code, 'PROTECTED')
                assert.deepEqual(dryRefused.protectedIds, [apiImage, shopVol])

                // Run a valid dry run for plainCache, then pin it BEFORE approval
                const validDry = await service.dryRun(user, pinNode.nodeId, { items: select(plainCache) })
                const cmd = await nextCleanup(pinAgent)
                pinAgent.respond(cmd, {
                    status: 'succeeded',
                    output: outcome(true, [{ id: plainCache, status: 'wouldRemove', estimatedBytes: 4096 }]),
                })
                await until(async () => {
                    await settle()
                    return (await service.job(user, pinNode.nodeId, validDry.id)).canApprove
                })

                const itemPin = await service.addProtection(user, pinNode.nodeId, {
                    kind: 'item',
                    value: plainCache,
                })
                const approveRefused = await refusal(service.approve(user, pinNode.nodeId, { dryRunId: validDry.id }))
                assert.equal(approveRefused.code, 'PROTECTED')
                assert.deepEqual(approveRefused.protectedIds, [plainCache])
                assert.equal(approveRefused.items[0].protectionId, itemPin.id)

                // Removing the pin immediately unblocks approval
                await service.deleteProtection(user, pinNode.nodeId, itemPin.id)
                await service.deleteProtection(user, pinNode.nodeId, volPin.id)
                await service.deleteProtection(user, pinNode.nodeId, repoPin.id)
                assert.equal((await service.protections(user, pinNode.nodeId)).protections.length, 0)
                const approved = await service.approve(user, pinNode.nodeId, { dryRunId: validDry.id })
                assert.equal(approved.mode, 'execute')
                await pinAgent.close()
            },
        )

        const node = await harness.pair(user)
        const agent = await connectAgent(node)
        let dry

        await pass(
            'a dry run is delivered with the arguments of the agent, removes nothing and lists what it would remove',
            async () => {
                dry = await service.dryRun(user, node.nodeId, { items: select(IMAGE, VOLUME, LAYER) })
                assert.equal(dry.mode, 'dryRun')
                assert.equal(dry.status, 'queued')
                assert.deepEqual(
                    dry.items.map((entry) => [entry.id, entry.status]),
                    [IMAGE, VOLUME, LAYER].map((id) => [id, 'pending']),
                )
                const command = await nextCleanup(agent)
                assert.deepEqual(Object.keys(command.args).sort(), ['dryRun', 'items'])
                assert.equal(command.args.dryRun, true)
                assert.deepEqual(
                    command.args.items.map((entry) => [entry.id, entry.kind]),
                    [
                        [IMAGE, 'image'],
                        [VOLUME, 'volume'],
                        [LAYER, 'danglingLayer'],
                    ],
                )
                for (const entry of command.args.items) {
                    assert.deepEqual(Object.keys(entry).sort(), ['id', 'instance', 'kind', 'name'])
                }
                assert.equal((await commandsOf(node.nodeId))[0].request_key, dry.id)
                answer(agent, command, true, [
                    { id: IMAGE, status: 'wouldRemove' },
                    { id: VOLUME, status: 'skippedInUse', message: 'attached to web-1' },
                    { id: LAYER, status: 'wouldRemove' },
                ])
                await harness.untilState(command.id, 'succeeded')
                dry = await service.job(user, node.nodeId, dry.id)
                assert.equal(dry.status, 'succeeded')
                assert.equal(dry.totals.wouldRemove, 2)
                assert.equal(dry.totals.skippedInUse, 1)
                assert.equal(dry.totals.removed, 0)
                assert.deepEqual(
                    dry.items.map((entry) => entry.label),
                    ['would remove', 'skipped: in use', 'would remove'],
                )
                assert.equal(dry.items[0].estimatedBytes, 4096)
                assert.equal(dry.items[1].message, 'attached to web-1')
                assert.equal(dry.canApprove, true)
                assert.ok(new Date(dry.approvableUntil) > new Date())
                assert.equal(dry.approvedJobId, null)
            },
        )

        await pass(
            'a selection that moved before the approval is refused with the changes and creates nothing',
            async () => {
                await publish(node, [
                    resource(IMAGE),
                    resource(VOLUME),
                    resource(LAYER, { inUse: true }),
                    resource(CACHE),
                    resource(LOG),
                ])
                const changed = await refusal(service.approve(user, node.nodeId, { dryRunId: dry.id }))
                assert.deepEqual([changed.status, changed.code], [409, 'INVENTORY_CHANGED'])
                assert.deepEqual(changed.changes, [{ id: LAYER, change: 'inUse' }])
                await publish(node, [
                    resource(IMAGE, { instance: 'recreated' }),
                    resource(VOLUME),
                    resource(LAYER),
                    resource(CACHE),
                    resource(LOG),
                ])
                const recreated = await refusal(service.approve(user, node.nodeId, { dryRunId: dry.id }))
                assert.deepEqual(recreated.changes, [{ id: IMAGE, change: 'recreated' }])
                await publish(node, [resource(VOLUME), resource(CACHE), resource(LOG)])
                const gone = await refusal(service.approve(user, node.nodeId, { dryRunId: dry.id }))
                assert.deepEqual(
                    gone.changes.map((entry) => entry.change),
                    ['missing', 'missing'],
                )
                assert.equal((await commandsOf(node.nodeId)).length, 1)
                assert.equal((await service.jobs(user, node.nodeId)).jobs.length, 1)
                await publish(node)
            },
        )

        await pass('a dry run can only be approved when it is finished, successful and fresh', async () => {
            const pending = await service.dryRun(user, node.nodeId, { items: select(CACHE) })
            const early = await refusal(service.approve(user, node.nodeId, { dryRunId: pending.id }))
            assert.deepEqual([early.status, early.code], [409, 'DRY_RUN_NOT_READY'])
            const command = await nextCleanup(agent)
            answer(agent, command, true, [{ id: CACHE, status: 'wouldRemove' }])
            await harness.untilState(command.id, 'succeeded')
            const stale = await service.dryRun(user, node.nodeId, { items: select(CACHE) })
            const second = await nextCleanup(agent)
            answer(agent, second, true, [{ id: CACHE, status: 'wouldRemove' }])
            await harness.untilState(second.id, 'succeeded')
            await pool.query(
                `UPDATE monitor_cleanup_job SET finished_at = now() - interval '20 minutes' WHERE node_id=$1 AND id=$2`,
                [node.nodeId, stale.id],
            )
            const expired = await refusal(service.approve(user, node.nodeId, { dryRunId: stale.id }))
            assert.deepEqual([expired.status, expired.code], [409, 'DRY_RUN_EXPIRED'])
            assert.equal((await service.job(user, node.nodeId, stale.id)).canApprove, false)
            const unknown = await refusal(service.approve(user, node.nodeId, { dryRunId: randomUUID() }))
            assert.equal(unknown.status, 404)
            const empty = await service.dryRun(user, node.nodeId, { items: select(VOLUME) })
            const third = await nextCleanup(agent)
            answer(agent, third, true, [{ id: VOLUME, status: 'skippedInUse' }])
            await harness.untilState(third.id, 'succeeded')
            const nothing = await refusal(service.approve(user, node.nodeId, { dryRunId: empty.id }))
            assert.deepEqual([nothing.status, nothing.code], [409, 'NOTHING_TO_REMOVE'])
        })

        let executed

        await pass('the approval creates exactly one job with only the items the dry run would remove', async () => {
            const job = await service.approve(user, node.nodeId, { dryRunId: dry.id })
            assert.equal(job.mode, 'execute')
            assert.equal(job.dryRunId, dry.id)
            assert.deepEqual(
                job.items.map((entry) => entry.id),
                [IMAGE, LAYER],
            )
            const command = await nextCleanup(agent)
            assert.equal(command.args.dryRun, false)
            assert.equal((await commandsOf(node.nodeId)).at(-1).request_key, job.id)
            assert.deepEqual(
                command.args.items.map((entry) => entry.id),
                [IMAGE, LAYER],
            )
            const again = await service.approve(user, node.nodeId, { dryRunId: dry.id })
            assert.equal(again.id, job.id)
            const repeated = await service.approve(user, node.nodeId, { dryRunId: dry.id, jobId: randomUUID() })
            assert.equal(repeated.id, job.id)
            assert.equal(await agent.quietFor('command', 400), true)
            const jobs = await pool.query(`SELECT id FROM monitor_cleanup_job WHERE node_id=$1 AND dry_run_id=$2`, [
                node.nodeId,
                dry.id,
            ])
            assert.equal(jobs.rows.length, 1)
            assert.equal((await service.job(user, node.nodeId, dry.id)).approvedJobId, job.id)
            assert.equal((await service.job(user, node.nodeId, dry.id)).canApprove, false)
            const busy = await refusal(service.dryRun(user, node.nodeId, { items: select(CACHE) }))
            assert.deepEqual([busy.status, busy.code], [409, 'CLEANUP_IN_PROGRESS'])
            executed = { job, command }
        })

        let partial

        await pass('a partial failure is reported per item and the job becomes partial', async () => {
            answer(agent, executed.command, false, [
                { id: IMAGE, status: 'removed', reclaimedBytes: 5000 },
                { id: LAYER, status: 'failed', message: 'layer is busy' },
            ])
            await harness.untilState(executed.command.id, 'failed')
            partial = await service.job(user, node.nodeId, executed.job.id)
            assert.equal(partial.status, 'partial')
            assert.deepEqual(
                partial.items.map((entry) => entry.label),
                ['done', 'failed: layer is busy'],
            )
            assert.equal(partial.totals.reclaimedBytes, 5000)
            assert.equal(partial.totals.reclaimedUnmeasured, 0)
            assert.equal(partial.items[0].reclaimedExact, false)
            assert.equal(partial.canRetry, true)
            assert.equal(partial.items[1].retryable, true)
        })

        await pass('a retry re-queues only the failed items and the result is carried back to the job', async () => {
            const retry = await service.retry(user, node.nodeId, partial.id, {})
            assert.equal(retry.retryOf, partial.id)
            assert.deepEqual(
                retry.items.map((entry) => [entry.id, entry.attempts]),
                [[LAYER, 1]],
            )
            const command = await nextCleanup(agent)
            assert.equal(command.args.dryRun, false)
            assert.deepEqual(
                command.args.items.map((entry) => entry.id),
                [LAYER],
            )
            const sameAgain = await service.retry(user, node.nodeId, partial.id, { jobId: retry.id })
            assert.equal(sameAgain.id, retry.id)
            const busy = await refusal(service.retry(user, node.nodeId, partial.id, {}))
            assert.deepEqual([busy.status, busy.code], [409, 'CLEANUP_IN_PROGRESS'])
            answer(agent, command, false, [{ id: LAYER, status: 'removed', reclaimedBytes: 300 }])
            await harness.untilState(command.id, 'succeeded')
            const finished = await service.job(user, node.nodeId, retry.id)
            assert.equal(finished.status, 'succeeded')
            const original = await service.job(user, node.nodeId, partial.id)
            assert.equal(original.status, 'succeeded')
            assert.deepEqual(
                original.items.map((entry) => [entry.id, entry.status, entry.attempts]),
                [
                    [IMAGE, 'removed', 1],
                    [LAYER, 'removed', 2],
                ],
            )
            assert.equal(original.totals.reclaimedBytes, 5300)
            assert.deepEqual(original.retryJobIds, [retry.id])
            assert.equal(original.canRetry, false)
            const nothing = await refusal(service.retry(user, node.nodeId, partial.id, {}))
            assert.deepEqual([nothing.status, nothing.code], [409, 'NOT_RETRYABLE'])
            const notExecuted = await refusal(service.retry(user, node.nodeId, dry.id, {}))
            assert.deepEqual([notExecuted.status, notExecuted.code], [409, 'NOT_RETRYABLE'])
        })

        await pass('a structured outcome with a failure that is not retryable is never queued again', async () => {
            const fresh = await service.dryRun(user, node.nodeId, { items: select(CACHE) })
            const probe = await nextCleanup(agent)
            answer(agent, probe, true, [{ id: CACHE, status: 'wouldRemove' }])
            await harness.untilState(probe.id, 'succeeded')
            const approved = await service.approve(user, node.nodeId, { dryRunId: fresh.id })
            const command = await nextCleanup(agent)
            agent.ack(command.id, 'running')
            agent.result(command.id, 'succeeded', {
                output: outcome(false, [
                    { id: CACHE, status: 'failed', attempts: 1, retryable: false, message: 'permission denied' },
                ]),
            })
            await harness.untilState(command.id, 'succeeded')
            const failed = await service.job(user, node.nodeId, approved.id)
            assert.equal(failed.status, 'failed')
            assert.equal(failed.canRetry, false)
            const refused = await refusal(service.retry(user, node.nodeId, approved.id, {}))
            assert.deepEqual([refused.status, refused.code], [409, 'NOTHING_TO_RETRY'])
        })

        await pass(
            'a typed outcome marks measured sizes as exact and counts removed items without a figure',
            async () => {
                const fresh = await service.dryRun(user, node.nodeId, { items: select(IMAGE, LAYER) })
                const probe = await nextCleanup(agent)
                answer(agent, probe, true, [
                    { id: IMAGE, status: 'wouldRemove' },
                    { id: LAYER, status: 'wouldRemove' },
                ])
                await harness.untilState(probe.id, 'succeeded')
                const approved = await service.approve(user, node.nodeId, { dryRunId: fresh.id })
                const command = await nextCleanup(agent)
                agent.ack(command.id, 'running')
                agent.result(command.id, 'succeeded', {
                    output: outcome(false, [
                        { id: IMAGE, status: 'removed', attempts: 1, retryable: false, reclaimedBytes: 4096 },
                        { id: LAYER, status: 'removed', attempts: 1, retryable: false },
                    ]),
                })
                await harness.untilState(command.id, 'succeeded')
                const done = await service.job(user, node.nodeId, approved.id)
                assert.equal(done.status, 'succeeded')
                const [image, layer] = done.items
                assert.deepEqual([image.reclaimedBytes, image.reclaimedExact], [4096, true])
                assert.deepEqual([layer.reclaimedBytes, layer.reclaimedExact], [null, false])
                assert.equal(done.totals.reclaimedBytes, 4096)
                assert.equal(done.totals.reclaimedUnmeasured, 1)
                const stored = await pool.query(
                    `SELECT item_id, reclaimed_exact FROM monitor_cleanup_item WHERE node_id=$1 AND job_id=$2 ORDER BY position`,
                    [node.nodeId, approved.id],
                )
                assert.deepEqual(
                    stored.rows.map((row) => row.reclaimed_exact),
                    [true, false],
                )
            },
        )

        await pass('an item the agent keeps failing is retried until its attempts run out', async () => {
            const fresh = await service.dryRun(user, node.nodeId, { items: select(CACHE) })
            const probe = await nextCleanup(agent)
            answer(agent, probe, true, [{ id: CACHE, status: 'wouldRemove' }])
            await harness.untilState(probe.id, 'succeeded')
            const approved = await service.approve(user, node.nodeId, { dryRunId: fresh.id })
            const refusedByDocker = [{ id: CACHE, status: 'failed', message: 'docker refused' }]
            const first = await nextCleanup(agent)
            answer(agent, first, false, refusedByDocker)
            await harness.untilState(first.id, 'failed')
            for (const attempt of [2, 3]) {
                const job = await service.job(user, node.nodeId, approved.id)
                assert.equal(job.canRetry, true, `attempt ${attempt}`)
                assert.equal(job.items[0].message, 'docker refused')
                await service.retry(user, node.nodeId, approved.id, {})
                const again = await nextCleanup(agent)
                assert.deepEqual(
                    again.args.items.map((entry) => entry.id),
                    [CACHE],
                )
                answer(agent, again, false, refusedByDocker)
                await harness.untilState(again.id, 'failed')
            }
            const exhausted = await service.job(user, node.nodeId, approved.id)
            assert.equal(exhausted.items[0].attempts, 3)
            assert.equal(exhausted.canRetry, false)
            const refused = await refusal(service.retry(user, node.nodeId, approved.id, {}))
            assert.deepEqual([refused.status, refused.code], [409, 'NOTHING_TO_RETRY'])
        })

        await pass('an agent that restarts leaves an unknown outcome that stays retryable', async () => {
            const lost = await harness.pair(user)
            const lostAgent = await connectAgent(lost)
            const first = await service.dryRun(user, lost.nodeId, { items: select(IMAGE) })
            const probe = await nextCleanup(lostAgent)
            answer(lostAgent, probe, true, [{ id: IMAGE, status: 'wouldRemove' }])
            await harness.untilState(probe.id, 'succeeded')
            const job = await service.approve(user, lost.nodeId, { dryRunId: first.id })
            const command = await nextCleanup(lostAgent)
            lostAgent.ack(command.id, 'running')
            await harness.untilState(command.id, 'running')
            await lostAgent.close()
            await until(() => harness.stack.registry.get(lost.nodeId) === undefined)
            await harness.connect(lost, { capabilities: ALLOWED, resume: { inflight: [] } })
            await harness.untilState(command.id, 'failed')
            await settle()
            const unknown = await service.job(user, lost.nodeId, job.id)
            assert.equal(unknown.status, 'failed')
            assert.equal(unknown.failure.code, 'agentRestarted')
            assert.equal(unknown.items[0].retryable, true)
            assert.match(unknown.items[0].message, /unknown/)
            assert.equal(unknown.canRetry, true)
        })

        await pass('a silent agent times the job out and a late outcome corrects it', async () => {
            const quiet = await harness.pair(user)
            const quietAgent = await connectAgent(quiet)
            const first = await service.dryRun(user, quiet.nodeId, { items: select(IMAGE) })
            const probe = await nextCleanup(quietAgent)
            answer(quietAgent, probe, true, [{ id: IMAGE, status: 'wouldRemove' }])
            await harness.untilState(probe.id, 'succeeded')
            const job = await service.approve(user, quiet.nodeId, { dryRunId: first.id })
            const command = await nextCleanup(quietAgent)
            quietAgent.ack(command.id, 'running')
            await harness.untilState(command.id, 'running')
            await pool.query(`UPDATE monitor_command SET timeout_at = now() - interval '1 second' WHERE id=$1`, [
                command.id,
            ])
            await harness.stack.dispatcher.sweep()
            await settle()
            const timedOut = await service.job(user, quiet.nodeId, job.id)
            assert.equal(timedOut.status, 'failed')
            assert.equal(timedOut.failure.code, 'timeout')
            quietAgent.result(command.id, 'succeeded', {
                output: { logs: agentReport(false, [{ id: IMAGE, status: 'removed', reclaimedBytes: 11 }]) },
            })
            await until(async () => (await service.job(user, quiet.nodeId, job.id)).status === 'succeeded')
            const corrected = await service.job(user, quiet.nodeId, job.id)
            assert.equal(corrected.failure, null)
            assert.equal(corrected.items[0].reclaimedBytes, 11)
        })

        await pass('a job that was never picked up expires and a malformed outcome is not trusted', async () => {
            const lazy = await harness.pair(user)
            await connectAgent(lazy)
            const filler = []
            for (let index = 0; index < 4; index++) {
                const id = randomUUID()
                filler.push(id)
                await pool.query(
                    `INSERT INTO monitor_command (id,user_id,node_id,kind,args,state,label,requested_by,channel,attempts,
                        created_at,expires_at,sent_at,started_at,timeout_at)
                     VALUES ($1,$2,$3,'workloadLogs','{}','running','',$2,'ws',1,now(),now()+interval '1 hour',now(),now(),
                        now()+interval '1 hour')`,
                    [id, user, lazy.nodeId],
                )
            }
            const waiting = await service.dryRun(user, lazy.nodeId, { items: select(IMAGE) })
            await pool.query(
                `UPDATE monitor_command SET expires_at = now() - interval '1 second' WHERE node_id=$1 AND kind='cleanup'`,
                [lazy.nodeId],
            )
            await harness.stack.dispatcher.sweep()
            await settle()
            const expired = await service.job(user, lazy.nodeId, waiting.id)
            assert.equal(expired.status, 'expired')
            assert.equal(expired.items[0].status, 'cancelled')
            await pool.query('DELETE FROM monitor_command WHERE id = ANY($1)', [filler])

            const sloppy = await harness.pair(user)
            const sloppyAgent = await connectAgent(sloppy)
            const job = await service.dryRun(user, sloppy.nodeId, { items: select(IMAGE) })
            const command = await nextCleanup(sloppyAgent)
            sloppyAgent.ack(command.id, 'running')
            sloppyAgent.result(command.id, 'succeeded', { output: { cleanup: { dryRun: true, results: 'nope' } } })
            await harness.untilState(command.id, 'succeeded')
            const failed = await service.job(user, sloppy.nodeId, job.id)
            assert.equal(failed.status, 'failed')
            assert.equal(failed.failure.code, 'invalidOutcome')
            assert.equal((await harness.row(command.id)).state, 'succeeded')
        })

        await pass('an outcome of the wrong kind or an item the job never had changes nothing', async () => {
            const careful = await harness.pair(user)
            const carefulAgent = await connectAgent(careful)
            const job = await service.dryRun(user, careful.nodeId, { items: select(IMAGE) })
            const command = await nextCleanup(carefulAgent)
            answer(carefulAgent, command, true, [
                { id: IMAGE, status: 'wouldRemove' },
                { id: VOLUME, status: 'removed', reclaimedBytes: 999 },
            ])
            await harness.untilState(command.id, 'succeeded')
            const stored = await service.job(user, careful.nodeId, job.id)
            assert.deepEqual(
                stored.items.map((entry) => entry.id),
                [IMAGE],
            )
            assert.equal(stored.totals.reclaimedBytes, 0)
        })

        await pass(
            'a report of the other kind and a machine that cannot clean up are not mistaken for results',
            async () => {
                const odd = await harness.pair(user)
                const oddAgent = await connectAgent(odd)
                const wrongKind = await service.dryRun(user, odd.nodeId, { items: select(IMAGE) })
                const first = await nextCleanup(oddAgent)
                oddAgent.ack(first.id, 'running')
                oddAgent.result(first.id, 'succeeded', {
                    output: { logs: agentReport(false, [{ id: IMAGE, status: 'removed', reclaimedBytes: 1 }]) },
                })
                await harness.untilState(first.id, 'succeeded')
                const refusedKind = await service.job(user, odd.nodeId, wrongKind.id)
                assert.equal(refusedKind.status, 'failed')
                assert.equal(refusedKind.failure.code, 'invalidOutcome')
                assert.equal(refusedKind.items[0].retryable, false)
                const unsupported = await service.dryRun(user, odd.nodeId, { items: select(IMAGE) })
                const second = await nextCleanup(oddAgent)
                oddAgent.ack(second.id, 'running')
                oddAgent.result(second.id, 'unavailable', {
                    error: { code: 'notSupported', message: 'This machine cannot clean up Docker' },
                })
                await harness.untilState(second.id, 'failed')
                const noEngine = await service.job(user, odd.nodeId, unsupported.id)
                assert.equal(noEngine.status, 'failed')
                assert.equal(noEngine.failure.code, 'targetUnavailable')
                assert.equal(noEngine.failure.message, 'This machine cannot clean up Docker')
                assert.equal(noEngine.items[0].retryable, false)
            },
        )

        await pass('jobs and inventories stay isolated between accounts', async () => {
            const foreign = await refusal(service.job(otherUser, node.nodeId, dry.id))
            assert.equal(foreign.status, 404)
            const noNode = await refusal(service.inventory(otherUser, node.nodeId))
            assert.equal(noNode.status, 404)
            const noDry = await refusal(service.dryRun(otherUser, node.nodeId, { items: select(IMAGE) }))
            assert.equal(noDry.status, 404)
            const noApproval = await refusal(service.approve(otherUser, node.nodeId, { dryRunId: dry.id }))
            assert.equal(noApproval.status, 404)
            const noRetry = await refusal(service.retry(otherUser, node.nodeId, partial.id, {}))
            assert.equal(noRetry.status, 404)
        })

        await pass('the history keeps the newest jobs and deleting a node removes jobs and items', async () => {
            const crowded = await harness.pair(user)
            await pool.query(
                `INSERT INTO monitor_cleanup_job (id,user_id,node_id,mode,status,inventory_revision,created_at,updated_at)
                 SELECT gen_random_uuid(), $1, $2, 'dryRun', 'succeeded', 'rev', now() - make_interval(secs => g), now()
                 FROM generate_series(1,55) g`,
                [user, crowded.nodeId],
            )
            const retained = await connectAgent(crowded)
            const fresh = await service.dryRun(user, crowded.nodeId, { items: select(IMAGE) })
            const command = await nextCleanup(retained)
            answer(retained, command, true, [{ id: IMAGE, status: 'wouldRemove' }])
            await harness.untilState(command.id, 'succeeded')
            assert.equal(
                Number(
                    (await pool.query('SELECT count(*) FROM monitor_cleanup_job WHERE node_id=$1', [crowded.nodeId]))
                        .rows[0].count,
                ) <= 50,
                true,
            )
            assert.equal((await service.job(user, crowded.nodeId, fresh.id)).status, 'succeeded')
            await pool.query('DELETE FROM monitor_node WHERE id=$1', [crowded.nodeId])
            assert.equal(await countRows('monitor_cleanup_job', crowded.nodeId), 0)
            assert.equal(await countRows('monitor_cleanup_item', crowded.nodeId), 0)
            assert.equal(await countRows('monitor_cleanup_inventory', crowded.nodeId), 0)
        })
    } finally {
        await harness.shutdown()
    }
} finally {
    await pool.end().catch(() => undefined)
    await admin.query(`DROP DATABASE IF EXISTS ${databaseName} WITH (FORCE)`)
    await admin.end()
}
