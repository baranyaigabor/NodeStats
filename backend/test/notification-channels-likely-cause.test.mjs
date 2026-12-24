import assert from 'node:assert/strict'
import { test } from 'node:test'
import { NotificationChannelsController } from '../dist/monitor/notification-channels.controller.js'
import { NotificationChannelsService } from '../dist/monitor/notification-channels.service.js'

const discord = { url: 'https://discord.com/api/webhooks/123456789012345678/example-secret' }
const session = { user: { id: 'alice' } }

/** Minimal fake of the channel table: enough SQL for save, list and the per-channel likely-cause switch. */
function setup() {
    const rows = new Map()
    const key = (user, channel) => JSON.stringify([user, channel])
    async function query(sql, [user, channel, enabled, destination, excluded_node_ids, include_likely_cause] = []) {
        if (sql.startsWith('SELECT channel')) {
            return {
                rows: [...rows.values()].filter((row) => row.user === user && (!channel || row.channel === channel)),
            }
        }
        if (sql.startsWith('INSERT INTO monitor_notification_channel')) {
            const row = { user, channel, enabled, destination, excluded_node_ids, include_likely_cause }
            rows.set(key(user, channel), row)
            return { rows: [row] }
        }
        if (sql.startsWith('DELETE FROM monitor_notification_channel')) {
            rows.delete(key(user, channel))
            return {}
        }
        if (sql.startsWith('SELECT email')) return { rows: [{ email: 'alice@example.com' }] }
        if (sql.includes('FROM monitor_node WHERE user_id=')) return { rows: [] }
        if (/^(BEGIN|COMMIT|ROLLBACK|SELECT pg_advisory_xact_lock)/.test(sql)) return {}
        throw new Error('Unexpected SQL: ' + sql)
    }
    const service = new NotificationChannelsService(
        { pool: { query, connect: async () => ({ query, release() {} }) } },
        { get: async () => undefined, set: async () => 'OK', del: async () => 0 },
        { consume: async () => ({ allowed: true }) },
        { send: async () => undefined },
    )
    process.env.BETTER_AUTH_SECRET = 'notification-test-encryption-secret-test-only'
    process.env.MAIL_PROVIDER = 'smtp'
    return { controller: new NotificationChannelsController(service), rows, key }
}

test('a new email channel includes likely cause by default and every other new channel does not', async () => {
    const { controller } = setup()
    const email = await controller.save(session, 'email', { enabled: true, destination: {} })
    assert.equal(email.includeLikelyCause, true)
    const chat = await controller.save(session, 'discord', { enabled: true, destination: discord })
    assert.equal(chat.includeLikelyCause, false)
    const listed = await controller.list(session)
    assert.equal(listed.email.includeLikelyCause, true)
    assert.equal(listed.discord.includeLikelyCause, false)
    assert.equal(listed.slack.includeLikelyCause, false)
    assert.equal(listed.ntfy.includeLikelyCause, false)
})

test('an explicit switch value is stored and updates without it keep the stored value', async () => {
    const { controller } = setup()
    const chat = await controller.save(session, 'discord', {
        enabled: true,
        destination: discord,
        includeLikelyCause: true,
    })
    assert.equal(chat.includeLikelyCause, true)

    const paused = await controller.save(session, 'discord', { enabled: false })
    assert.equal(paused.includeLikelyCause, true)
    assert.equal(paused.enabled, false)

    const email = await controller.save(session, 'email', { enabled: true, destination: {}, includeLikelyCause: false })
    assert.equal(email.includeLikelyCause, false)
    const emailKept = await controller.save(session, 'email', { enabled: true, excludedNodeIds: [] })
    assert.equal(emailKept.includeLikelyCause, false)
})

test('rows stored before the switch existed read as off, even for email', async () => {
    const { controller, rows, key } = setup()
    await controller.save(session, 'email', { enabled: true, destination: {} })
    rows.get(key('alice', 'email')).include_likely_cause = false
    const listed = await controller.list(session)
    assert.equal(listed.email.includeLikelyCause, false)
})
