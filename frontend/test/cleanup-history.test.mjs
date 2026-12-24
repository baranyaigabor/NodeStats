import assert from 'node:assert/strict'
import test from 'node:test'
import { loadTsModule } from './ts-graph.mjs'

const local = loadTsModule(new URL('../src/components/monitor/cleanup/cleanup-local.ts', import.meta.url), {})
const { suggestionPromptText } = loadTsModule(
    new URL('../src/components/monitor/cleanup/CleanupPinSuggestions.tsx', import.meta.url),
    {},
)

const NOW = Date.parse('2026-12-24T12:00:00.000Z')
const HOUR = 3_600_000
const DAY = 24 * HOUR

test('suggestionPromptText formats plain-word prompt for repeated unticks', () => {
    assert.equal(
        suggestionPromptText({
            kind: 'item',
            value: 'docker/local/_/image/rust:1-bookworm',
            label: 'rust:1-bookworm',
            untickCount: 3,
        }),
        'You unticked rust:1-bookworm 3 times — Keep it?',
    )
    assert.equal(
        suggestionPromptText({
            kind: 'imageRepository',
            value: 'api',
            label: null,
            untickCount: 4,
        }),
        'You unticked Every image of api 4 times — Keep it?',
    )
})

test('localInventoryView passes lastSeenRunning and regrets into assessment', () => {
    const section = {
        name: 'cleanupInventory',
        status: 'ok',
        freshness: 'current',
        collectedAt: new Date(NOW).toISOString(),
        receivedAt: new Date(NOW).toISOString(),
        payload: {
            version: 2,
            engines: { docker: 'available', kubernetes: 'unsupported' },
            systemLog: 'unsupported',
            complete: true,
            summary: [],
            resources: [
                {
                    id: 'docker/local/_/image/rust:1-bookworm',
                    kind: 'image',
                    engine: 'docker',
                    name: 'rust:1-bookworm',
                    instance: 'sha256:rust',
                    estimatedBytes: 1_000_000,
                    inUse: false,
                    executable: true,
                    facts: {
                        repository: 'rust',
                        tag: '1-bookworm',
                        pullable: true,
                        createdAt: new Date(NOW - 30 * DAY).toISOString(),
                    },
                },
                {
                    id: 'docker/local/_/image/old:1',
                    kind: 'image',
                    engine: 'docker',
                    name: 'old:1',
                    instance: 'sha256:old',
                    estimatedBytes: 500_000,
                    inUse: false,
                    executable: true,
                    facts: {
                        repository: 'old',
                        tag: '1',
                        pullable: true,
                        createdAt: new Date(NOW - 30 * DAY).toISOString(),
                    },
                },
            ],
        },
    }

    const view = local.localInventoryView(section, NOW, [], {
        lastSeenRunning: { 'image:rust:1-bookworm': NOW - 3 * DAY },
        historySince: NOW - 30 * DAY,
        regrets: [
            {
                kind: 'image',
                pattern: 'rust:1-bookworm',
                displayName: 'rust:1-bookworm',
                count: 1,
                reappearedAt: NOW - HOUR,
            },
        ],
    })

    const byName = new Map(view.resources.map((entry) => [entry.name, entry]))
    const rust = byName.get('rust:1-bookworm')
    assert.equal(rust.assessment.recommended, false)
    assert.equal(rust.assessment.level, 'medium')
    assert.equal(rust.assessment.reasons[0].code, 'regretted')
    assert.equal(rust.assessment.reasons[0].text, 'You restored rust:1-bookworm after the last cleanup')

    const old = byName.get('old:1')
    assert.equal(old.assessment.level, 'safe')
    assert.equal(old.assessment.recommended, true)
    assert.equal(
        old.assessment.reasons.some((reason) => reason.code === 'notRunRecently'),
        true,
    )
})

test('createLocalCleanupTransport forwards history, suggestions, untick, and dismiss calls', async () => {
    const calls = []
    const suggestion = {
        id: '11111111-1111-4111-8111-111111111111',
        kind: 'item',
        value: 'docker/local/_/image/rust:1-bookworm',
        label: 'rust:1-bookworm',
        untickCount: 3,
        lastUntickedAt: new Date(NOW).toISOString(),
    }
    const transport = local.createLocalCleanupTransport({
        platform: {
            localCleanupJobs: async () => [],
            localCleanupHistory: async () => {
                calls.push(['history'])
                return { lastSeenRunning: {}, historySince: null, regrets: [] }
            },
            localCleanupSuggestions: async () => {
                calls.push(['suggestions'])
                return [suggestion]
            },
            localCleanupRecordUntick: async (input) => {
                calls.push(['untick', input])
                return {
                    id: suggestion.id,
                    kind: input.kind,
                    value: input.value,
                    untickCount: 3,
                    dismissed: false,
                    suggested: true,
                }
            },
            localCleanupDismissSuggestion: async (id) => {
                calls.push(['dismiss', id])
                return true
            },
        },
        readInventory: async () => ({
            name: 'cleanupInventory',
            status: 'ok',
            freshness: 'current',
            collectedAt: new Date(NOW).toISOString(),
            payload: {
                version: 2,
                engines: { docker: 'available', kubernetes: 'unsupported' },
                systemLog: 'unsupported',
                complete: true,
                summary: [],
                resources: [],
            },
        }),
        now: () => NOW,
    })

    await transport.readInventory()
    assert.deepEqual(await transport.readSuggestions(), [suggestion])
    const res = await transport.recordUntick({
        kind: 'item',
        value: 'docker/local/_/image/rust:1-bookworm',
        label: 'rust:1-bookworm',
    })
    assert.equal(res.suggested, true)
    await transport.dismissSuggestion(suggestion.id)
    assert.deepEqual(calls, [
        ['history'],
        ['suggestions'],
        [
            'untick',
            {
                kind: 'item',
                value: 'docker/local/_/image/rust:1-bookworm',
                label: 'rust:1-bookworm',
            },
        ],
        ['dismiss', suggestion.id],
    ])
})
