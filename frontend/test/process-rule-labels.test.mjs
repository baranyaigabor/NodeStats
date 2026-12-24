import test from 'node:test'
import assert from 'node:assert/strict'
import { loadTsModule } from './ts-graph.mjs'

const labels = loadTsModule(new URL('../src/components/monitor/insights/rule-labels.ts', import.meta.url), {})

const NODE_ID = '0b1c0d1e-0405-4607-8809-0a0b0c0d0e01'
const RULE_ID = '5b1c0d1e-0405-4607-8809-0a0b0c0d0e01'
const OTHER_ID = '7d1c0d1e-0405-4607-8809-0a0b0c0d0e03'
const GIB = 1024 ** 3
const nodeNames = new Map([[NODE_ID, 'web-1']])
const STAMP = '2026-12-24T10:00:00.000Z'

const processRule = (overrides = {}) => ({
    id: RULE_ID,
    nodeId: NODE_ID,
    processName: 'postgres',
    kind: 'notRunning',
    threshold: null,
    durationMinutes: 1,
    noData: 'keep',
    enabled: true,
    confirmed: false,
    seenAt: null,
    createdAt: STAMP,
    updatedAt: STAMP,
    ...overrides,
})

test('each process rule kind is described by its process, condition and node', () => {
    assert.equal(labels.processRuleLabel(processRule(), nodeNames), 'Process: postgres not running for 1 min on web-1')
    assert.equal(
        labels.processRuleLabel(processRule({ kind: 'cpuAbove', threshold: 90, durationMinutes: 10 }), nodeNames),
        'Process: postgres CPU above 90% for 10 min on web-1',
    )
    assert.equal(
        labels.processRuleLabel(
            processRule({ kind: 'memoryAbove', threshold: 4 * GIB, durationMinutes: 5 }),
            nodeNames,
        ),
        'Process: postgres memory above 4 GB for 5 min on web-1',
    )
    assert.equal(
        labels.processRuleLabel(
            processRule({ kind: 'restarting', threshold: 3, durationMinutes: 10, nodeId: OTHER_ID }),
            nodeNames,
        ),
        'Process: postgres starts 3 times in 10 min on one node',
    )
    assert.equal(
        labels.processRuleLabel(processRule({ kind: 'restarting', threshold: 1, durationMinutes: 60 }), nodeNames),
        'Process: postgres starts 1 time in 1 h on web-1',
    )
})

test('a process rule is labelled under its mute key and its incident key', () => {
    const built = labels.buildRuleLabels({ uptime: [], audit: [], processes: [processRule()], nodeNames })
    const expected = 'Process: postgres not running for 1 min on web-1'
    assert.equal(built.get(`process:${RULE_ID}`), expected)
    assert.equal(built.get(`process:${RULE_ID}:${NODE_ID}`), expected)
    assert.equal(built.size, 2)
})

test('the process list is optional for callers that have not loaded it', () => {
    const built = labels.buildRuleLabels({ uptime: [], audit: [], nodeNames })
    assert.equal(built.size, 0)
})

test('a process key that no loaded rule explains gets generic wording, like a deleted rule', () => {
    assert.equal(
        labels.resolveRuleLabel(`process:${RULE_ID}:${NODE_ID}`, labels.NO_RULE_LABELS),
        'Process rule 5b1c0d1e',
    )
    assert.equal(labels.resolveRuleLabel(`process:${RULE_ID}`, labels.NO_RULE_LABELS), 'Process rule 5b1c0d1e')
})

test('the process family has a name of its own', () => {
    assert.equal(labels.resolveRuleLabel('process', labels.NO_RULE_LABELS), 'Process alerts')
    assert.equal(labels.fallbackRuleLabel('process'), 'Process alerts')
})

test('a known process rule uses its description, and an unknown key stays readable', () => {
    const built = labels.buildRuleLabels({ uptime: [], audit: [], processes: [processRule()], nodeNames })
    assert.equal(
        labels.resolveRuleLabel(`process:${RULE_ID}`, built),
        'Process: postgres not running for 1 min on web-1',
    )
    assert.equal(labels.resolveRuleLabel('novel-key', built), 'novel-key')
})
