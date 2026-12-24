import assert from 'node:assert/strict'
import test from 'node:test'
import {
    ALERT_EVIDENCE_DATA_KEY,
    ALERT_EVIDENCE_MAX_CHANGES,
    ALERT_EVIDENCE_MAX_PROCESSES,
    AlertEvidenceChangeSchema,
    AlertEvidenceProcessSchema,
    AlertEvidenceSchema,
    attachAlertEvidence,
    extractAlertEvidence,
} from '../dist/index.js'

const AT = '2026-12-24T12:00:00.000Z'

function sampleEvidence(overrides = {}) {
    return {
        kind: 'evidence',
        collectedAt: AT,
        resource: 'cpu',
        topProcesses: [
            {
                name: 'loadtest',
                cpuPercent: 612.5,
                memoryBytes: 256_000_000,
                diskBytes: 10_000,
                networkBytes: 5_000,
                instances: 2,
            },
        ],
        recentChanges: [
            {
                kind: 'drift',
                at: '2026-12-24T11:54:00.000Z',
                summary: 'container api image updated 1.4.2 → 1.5.0',
                subject: 'api',
            },
        ],
        ...overrides,
    }
}

test('AlertEvidenceSchema accepts valid firing evidence and enforces bounds', () => {
    const parsed = AlertEvidenceSchema.parse(sampleEvidence())
    assert.equal(parsed.kind, 'evidence')
    assert.equal(parsed.resource, 'cpu')
    assert.equal(parsed.topProcesses.length, 1)
    assert.equal(parsed.recentChanges.length, 1)
    assert.equal(parsed.staleAgeSeconds, undefined)

    const offline = AlertEvidenceSchema.parse(sampleEvidence({ staleAgeSeconds: 185 }))
    assert.equal(offline.staleAgeSeconds, 185)

    assert.throws(() =>
        AlertEvidenceSchema.parse(
            sampleEvidence({
                topProcesses: Array.from({ length: ALERT_EVIDENCE_MAX_PROCESSES + 1 }, (_, i) => ({
                    name: `p-${i}`,
                    cpuPercent: 1,
                    memoryBytes: 1,
                    diskBytes: 0,
                    networkBytes: 0,
                })),
            }),
        ),
    )

    assert.throws(() =>
        AlertEvidenceSchema.parse(
            sampleEvidence({
                recentChanges: Array.from({ length: ALERT_EVIDENCE_MAX_CHANGES + 1 }, (_, i) => ({
                    kind: 'command',
                    at: AT,
                    summary: `change-${i}`,
                })),
            }),
        ),
    )
})

test('AlertEvidenceProcessSchema and AlertEvidenceChangeSchema validate required shapes and strip extra fields', () => {
    const proc = AlertEvidenceProcessSchema.parse({
        name: 'postgres',
        cpuPercent: 45,
        memoryBytes: 1024,
        diskBytes: 2048,
        networkBytes: 512,
        command: 'postgres -c secret=xyz',
        exe: '/usr/lib/postgresql/bin/postgres',
        pid: 42,
        user: 'postgres',
    })
    assert.deepEqual(Object.keys(proc).sort(), ['cpuPercent', 'diskBytes', 'memoryBytes', 'name', 'networkBytes'])

    const change = AlertEvidenceChangeSchema.parse({
        kind: 'containerRestart',
        at: AT,
        summary: 'container api restarted',
        subject: 'api',
        rawArgs: '--secret=1',
    })
    assert.deepEqual(Object.keys(change).sort(), ['at', 'kind', 'subject', 'summary'])
})

test('attachAlertEvidence preserves existing memory_growth keys and extractAlertEvidence reads nested evidence safely', () => {
    const existing = {
        kind: 'memory_growth',
        subject: { kind: 'process', id: 'proc-1', name: 'node' },
        growthBytesPerHour: 104_857_600,
        windowSeconds: 3600,
        rSquared: 0.94,
        samples: 12,
        coverage: 0.98,
    }
    const evidence = sampleEvidence({ resource: 'memory' })
    const merged = attachAlertEvidence(existing, evidence)

    assert.equal(merged.kind, 'memory_growth')
    assert.deepEqual(merged.subject, existing.subject)
    assert.equal(merged.growthBytesPerHour, existing.growthBytesPerHour)
    assert.equal(ALERT_EVIDENCE_DATA_KEY, 'evidence')

    const extracted = extractAlertEvidence(merged)
    assert.deepEqual(extracted, evidence)

    // Stripped privacy check via extractAlertEvidence too.
    const dirty = {
        [ALERT_EVIDENCE_DATA_KEY]: {
            ...evidence,
            topProcesses: [
                {
                    ...evidence.topProcesses[0],
                    command: 'should-be-stripped',
                    exe: '/bin/loadtest',
                },
            ],
        },
    }
    const cleaned = extractAlertEvidence(dirty)
    assert.ok(cleaned)
    assert.equal('command' in cleaned.topProcesses[0], false)
    assert.equal('exe' in cleaned.topProcesses[0], false)

    // Absent or malformed payloads return null without throwing.
    assert.equal(extractAlertEvidence(null), null)
    assert.equal(extractAlertEvidence(undefined), null)
    assert.equal(extractAlertEvidence(existing), null)
    assert.equal(extractAlertEvidence({ evidence: null }), null)
    assert.equal(extractAlertEvidence({ evidence: [] }), null)
    assert.equal(extractAlertEvidence({ evidence: { kind: 'other' } }), null)
    assert.equal(extractAlertEvidence({ evidence: { kind: 'evidence', resource: 'invalid' } }), null)
})
