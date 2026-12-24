import assert from 'node:assert/strict'
import { test } from 'node:test'
import { channelAlertText, formatLikelyCause, safeEvidenceText } from '../dist/monitor/alerts/alert-message.js'
import { channelProvider } from '../dist/monitor/alerts/providers/registry.js'

const collectedAt = '2026-12-24T10:10:00.000Z'
const evidence = {
    kind: 'evidence',
    collectedAt,
    resource: 'cpu',
    topProcesses: [
        { name: 'ffmpeg', cpuPercent: 612, memoryBytes: 1_000_000_000, diskBytes: 0, networkBytes: 0 },
        { name: 'postgres', cpuPercent: 88, memoryBytes: 2_000_000_000, diskBytes: 0, networkBytes: 0 },
        { name: 'node', cpuPercent: 41, memoryBytes: 300_000_000, diskBytes: 0, networkBytes: 0 },
    ],
    recentChanges: [
        {
            kind: 'containerRestart',
            at: '2026-12-24T10:04:00.000Z',
            summary: 'container api updated 1.4.2 -> 1.5.0',
            subject: 'api',
        },
    ],
}
const hostile = {
    ...evidence,
    topProcesses: [
        {
            name: 'evil\n**bold** `code` [click](https://example.invalid) @everyone \u202Eabc\u0007',
            cpuPercent: 97,
            memoryBytes: 0,
            diskBytes: 0,
            networkBytes: 0,
        },
    ],
    recentChanges: [
        {
            kind: 'command',
            at: '2026-12-24T10:09:00.000Z',
            summary: '*run* _job_ ~x~ |spoiler|\n# heading\u0000',
        },
    ],
}
const stored = (data) => ({ title: 'CPU usage alert', body: 'web-1 · CPU 97%.', data })
const markdownMarker = /[*`[\]|_~@]/

function hasControlCharacter(text) {
    return Array.from(text).some((character) => {
        const code = character.codePointAt(0)
        return (
            code <= 0x1f ||
            (code >= 0x7f && code <= 0x9f) ||
            (code >= 0x202a && code <= 0x202e) ||
            (code >= 0x2066 && code <= 0x2069)
        )
    })
}

test('likely cause uses "Top:" and "Shortly before:" wording and never "caused by"', () => {
    const text = formatLikelyCause(evidence, { includeLikelyCause: true })
    assert.equal(
        text,
        'Top: ffmpeg 612%, postgres 88%, node 41%\nShortly before: container api updated 1.4.2 -> 1.5.0 (6 min earlier)',
    )
    assert.doesNotMatch(text, /caused by/i)
    assert.doesNotMatch(formatLikelyCause(hostile, { includeLikelyCause: true }), /caused by/i)
})

test('likely cause is absent unless the channel switch is explicitly on', () => {
    assert.equal(formatLikelyCause(evidence), null)
    assert.equal(formatLikelyCause(evidence, { includeLikelyCause: false }), null)
    assert.equal(formatLikelyCause(null, { includeLikelyCause: true }), null)
})

test('offline evidence marks the age of its processes', () => {
    const offline = { ...evidence, resource: 'cpu', staleAgeSeconds: 300 }
    const text = formatLikelyCause(offline, { includeLikelyCause: true })
    assert.match(text, /^Top: ffmpeg 612%, postgres 88%, node 41% \(5 min before going offline\)/)
})

test('the evidence block stays within the 300 character detail limit', () => {
    const long = 'p'.repeat(120)
    const big = {
        ...evidence,
        topProcesses: [1, 2, 3].map((n) => ({
            name: long + n,
            cpuPercent: 99,
            memoryBytes: 0,
            diskBytes: 0,
            networkBytes: 0,
        })),
        recentChanges: [
            { kind: 'drift', at: '2026-12-24T10:00:00.000Z', summary: 's'.repeat(240) },
            { kind: 'cleanup', at: '2026-12-24T10:01:00.000Z', summary: 't'.repeat(240) },
        ],
    }
    const text = formatLikelyCause(big, { includeLikelyCause: true })
    assert.ok(text.length <= 300, 'block length ' + text.length)
    assert.ok(text.startsWith('Top: ' + long))
})

test('hostile names and summaries keep the evidence on two plain lines', () => {
    const text = formatLikelyCause(hostile, { includeLikelyCause: true })
    const lines = text.split('\n')
    assert.equal(lines.length, 2)
    assert.equal(lines[0], 'Top: evil bold code click (https://example.invalid) everyone abc 97%')
    assert.equal(lines[1], 'Shortly before: run job x spoiler # heading (1 min earlier)')
    for (const line of lines) {
        assert.equal(hasControlCharacter(line), false, line)
        assert.doesNotMatch(line, markdownMarker)
    }
})

test('safeEvidenceText strips markdown markers, control characters and bidi overrides', () => {
    assert.equal(safeEvidenceText('a*b_c`d[e]f|g@h\u202Ei\nj', 100), 'a b c d e f g h i j')
    assert.equal(safeEvidenceText('x'.repeat(50), 10), 'x'.repeat(10))
})

test('the switch off removes data.evidence but keeps other keys and the watched process name', () => {
    const memory = { kind: 'memory_growth', bytesPerHour: 1024, windowSeconds: 3600 }
    const off = channelAlertText(stored({ memory_growth: memory, evidence }), { includeLikelyCause: false })
    assert.equal(off.body, 'web-1 · CPU 97%.')
    assert.deepEqual(off.data, { memory_growth: memory })
    assert.equal(JSON.stringify(off).includes('ffmpeg'), false)

    const onlyEvidence = channelAlertText(stored({ evidence }))
    assert.equal(onlyEvidence.data, undefined)
    assert.equal(onlyEvidence.body, 'web-1 · CPU 97%.')
})

test('the switch on adds the evidence lines and sanitized structured evidence', () => {
    const on = channelAlertText(stored({ evidence: hostile }), { includeLikelyCause: true })
    assert.match(on.body, /\nTop: evil/)
    assert.equal(on.data.evidence.topProcesses[0].name.includes('\n'), false)
    assert.equal(on.data.evidence.recentChanges[0].summary.includes('\n'), false)
})

test('a process rule keeps its watched name in the title with the switch off', () => {
    const processStored = {
        title: 'Process · postgres alert',
        body: 'web-1 · Not running.',
        data: { evidence },
    }
    const off = channelAlertText(processStored, { includeLikelyCause: false })
    assert.equal(off.title, 'Process · postgres alert')
    assert.equal(off.data, undefined)
})

function fakeContext(log) {
    return {
        fetch: async (url, init) => {
            log.push({ url, body: init?.body })
            if (url.includes('telegram')) return new Response(JSON.stringify({ ok: true }), { status: 200 })
            if (url.includes('slack')) return new Response('ok', { status: 200 })
            return new Response(null, { status: 204 })
        },
        postPublic: async (request) => {
            log.push(request)
            return { status: 200, body: '' }
        },
        mail: {
            send: async (message) => {
                log.push(message)
            },
        },
        accountEmail: async () => 'alice@example.com',
        timeoutMs: 1000,
    }
}

const configs = {
    discord: { url: 'https://discord.com/api/webhooks/123456789012345678/example-secret' },
    slack: { url: 'https://hooks.slack.com/services/T123/B456/example-secret' },
    telegram: { token: '123456789:example-private-bot-token', chatId: '-1001234567890' },
    email: {},
    webhook: { url: 'https://hooks.example.com/alerts' },
}

test('hostile evidence keeps the layout of every provider and the switch removes it everywhere', async () => {
    for (const [channel, input] of Object.entries(configs)) {
        const provider = channelProvider(channel)
        const config = provider.validateConfiguration(input)
        for (const includeLikelyCause of [true, false]) {
            const log = []
            const message = {
                ...channelAlertText(stored({ memory_growth: { kind: 'memory_growth' }, evidence: hostile }), {
                    includeLikelyCause,
                }),
                kind: 'alert.firing',
                id: 'event-1',
                at: Date.parse(collectedAt),
                rule: 'cpu',
                node: { id: '01a10203-0405-4607-8809-0a0b0c0d0e01', name: 'web-1' },
            }
            await provider.send(config, message, fakeContext(log))
            const sent = JSON.stringify(log)
            if (!includeLikelyCause) {
                assert.equal(sent.includes('evil'), false, channel + ' leaked evidence while off')
                assert.equal(sent.includes('Top:'), false, channel + ' sent Top line while off')
                continue
            }
            assert.ok(sent.includes('Top: evil'), channel + ' missing evidence while on')
            assert.doesNotMatch(sent, /caused by/i)
        }
    }
})

test('chat layouts keep title, body and evidence on their own lines', async () => {
    for (const channel of ['discord', 'telegram']) {
        const log = []
        const message = {
            ...channelAlertText(stored({ evidence }), { includeLikelyCause: true }),
            kind: 'alert.firing',
            id: 'event-2',
            at: Date.parse(collectedAt),
            rule: 'cpu',
            node: null,
        }
        await channelProvider(channel).send(configs[channel], message, fakeContext(log))
        const payload = JSON.parse(log[0].body)
        const text = payload.content ?? payload.text
        assert.deepEqual(text.split('\n'), [
            'CPU usage alert',
            'web-1 · CPU 97%.',
            'Top: ffmpeg 612%, postgres 88%, node 41%',
            'Shortly before: container api updated 1.4.2 -> 1.5.0 (6 min earlier)',
        ])
    }
})

test('webhook data carries sanitized evidence only when the switch is on', async () => {
    const webhook = channelProvider('webhook')
    const config = webhook.validateConfiguration(configs.webhook)
    for (const includeLikelyCause of [true, false]) {
        const log = []
        const message = {
            ...channelAlertText(stored({ memory_growth: { kind: 'memory_growth' }, evidence: hostile }), {
                includeLikelyCause,
            }),
            kind: 'alert.firing',
            id: 'event-3',
            at: Date.parse(collectedAt),
            rule: 'cpu',
            node: null,
        }
        await webhook.send(config, message, fakeContext(log))
        const body = JSON.parse(log[0].body)
        assert.deepEqual(body.data.memory_growth, { kind: 'memory_growth' })
        if (includeLikelyCause) assert.equal(body.data.evidence.kind, 'evidence')
        else assert.equal(body.data.evidence, undefined)
    }
})
