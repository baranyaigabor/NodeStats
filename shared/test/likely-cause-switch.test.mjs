import assert from 'node:assert/strict'
import test from 'node:test'
import {
    ALERT_EVIDENCE_BEFORE_LABEL,
    ALERT_EVIDENCE_TOP_LABEL,
    NOTIFICATION_CHANNEL_IDS,
    defaultIncludeLikelyCause,
    withoutAlertEvidence,
} from '../dist/index.js'

const evidence = {
    kind: 'evidence',
    collectedAt: '2026-12-24T12:00:00.000Z',
    resource: 'cpu',
    topProcesses: [],
    recentChanges: [],
}

test('only email includes likely cause by default', () => {
    assert.equal(defaultIncludeLikelyCause('email'), true)
    for (const channel of NOTIFICATION_CHANNEL_IDS.filter((id) => id !== 'email'))
        assert.equal(defaultIncludeLikelyCause(channel), false, channel)
})

test('the wording labels never say "caused by"', () => {
    assert.equal(ALERT_EVIDENCE_TOP_LABEL, 'Top:')
    assert.equal(ALERT_EVIDENCE_BEFORE_LABEL, 'Shortly before:')
    assert.doesNotMatch(ALERT_EVIDENCE_TOP_LABEL + ALERT_EVIDENCE_BEFORE_LABEL, /caused by/i)
})

test('withoutAlertEvidence removes only data.evidence and keeps other keys', () => {
    const memory = { kind: 'memory_growth', bytesPerHour: 2048 }
    const input = { memory_growth: memory, evidence }
    assert.deepEqual(withoutAlertEvidence(input), { memory_growth: memory })
    assert.ok('evidence' in input, 'input must not be mutated')
})

test('withoutAlertEvidence returns undefined when nothing else remains', () => {
    assert.equal(withoutAlertEvidence({ evidence }), undefined)
    assert.equal(withoutAlertEvidence(null), undefined)
    assert.equal(withoutAlertEvidence(undefined), undefined)
})
