import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { loadTsModule } from './ts-graph.mjs'

const model = loadTsModule(new URL('../src/components/monitor/processes/process-rule-model.ts', import.meta.url), {})

const GIB = 1024 ** 3
const MIB = 1024 ** 2
const NODE_ID = '0b1c0d1e-0405-4607-8809-0a0b0c0d0e01'
const RULE_ID = '5b1c0d1e-0405-4607-8809-0a0b0c0d0e01'
const STAMP = '2026-12-24T10:00:00.000Z'

const plain = (value) => JSON.parse(JSON.stringify(value))

function draft(overrides = {}) {
    return {
        kind: 'cpuAbove',
        nodeId: NODE_ID,
        processName: 'node',
        thresholdValue: 90,
        memoryUnit: 'GB',
        durationMinutes: 10,
        noData: 'keep',
        enabled: true,
        confirmed: false,
        ...overrides,
    }
}

function rule(overrides = {}) {
    return {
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
    }
}

test('memory input converts to whole bytes in MB or GB and back', () => {
    assert.equal(model.bytesFromMemoryInput(4, 'GB'), 4 * GIB)
    assert.equal(model.bytesFromMemoryInput(512, 'MB'), 512 * MIB)
    assert.equal(model.bytesFromMemoryInput(1.5, 'GB'), 1610612736)
    assert.equal(Number.isInteger(model.bytesFromMemoryInput(0.3, 'MB')), true)

    assert.deepEqual(plain(model.memoryInputFromBytes(4 * GIB)), { value: 4, unit: 'GB' })
    assert.deepEqual(plain(model.memoryInputFromBytes(512 * MIB)), { value: 512, unit: 'MB' })
    assert.equal(model.formatMemoryBytes(GIB / 2), '512 MB')
    assert.equal(model.formatMemoryBytes(1.5 * GIB), '1.5 GB')
})

test('the memory default of a new memory rule is one GB and round-trips to bytes', () => {
    assert.deepEqual(plain(model.defaultThresholdFor('memoryAbove')), { thresholdValue: 1, memoryUnit: 'GB' })
    const memoryDraft = model.withKind(draft(), 'memoryAbove')
    assert.equal(model.thresholdOf(memoryDraft), GIB)
    assert.equal(model.thresholdOf(draft({ kind: 'memoryAbove', thresholdValue: 4, memoryUnit: 'GB' })), 4 * GIB)
})

test('the CPU note says that 100% is one full core', () => {
    assert.match(model.CPU_CORE_NOTE, /100% = 1 full core/)
    assert.equal(model.formatCpuPercent(400), '400%')
    assert.equal(model.formatCpuPercent(3.2), '3.2%')
})

test('the privacy note says the process name is always sent on every enabled channel', () => {
    assert.match(model.PROCESS_NAME_PRIVACY_NOTE, /always sent on every enabled notification channel/)
    assert.match(model.PROCESS_NAME_PRIVACY_NOTE, /"Include likely cause" switch off/)
})

test('a restart rule warns above five instances only', () => {
    const warning = model.restartInstanceWarning('restarting', 6)
    assert.ok(warning)
    assert.match(warning, /6 instances/)
    assert.equal(model.restartInstanceWarning('restarting', 5), null)
    assert.equal(model.restartInstanceWarning('restarting', 1), null)
    assert.equal(model.restartInstanceWarning('restarting', null), null)
    assert.equal(model.restartInstanceWarning('cpuAbove', 40), null)
})

test('a new rule from the Task Manager takes the process name, the node and the CPU defaults', () => {
    const seed = { nodeId: NODE_ID, name: 'postgres', appName: null, cpu: 3.2, memory: 2 * GIB, instances: 7 }
    const prefilled = model.draftForNewRule(seed)
    assert.equal(prefilled.nodeId, NODE_ID)
    assert.equal(prefilled.processName, 'postgres')
    assert.equal(prefilled.kind, 'cpuAbove')
    assert.equal(prefilled.thresholdValue, 90)
    assert.equal(prefilled.durationMinutes, 10)
    assert.equal(prefilled.confirmed, false)
})

test('the watched name is the app name when there is one, trimmed', () => {
    assert.equal(model.watchedNameOf({ name: 'Google Chrome Helper', appName: 'Google Chrome' }), 'Google Chrome')
    assert.equal(model.watchedNameOf({ name: ' node ', appName: '' }), 'node')
    assert.equal(model.watchedNameOf({ name: 'postgres' }), 'postgres')
    assert.equal(model.draftForNewRule({ nodeId: NODE_ID, name: 'x', appName: 'App' }).processName, 'App')
})

test('the current values line shows what is known and skips the rest', () => {
    assert.equal(
        model.currentValuesText({ cpu: 3.2, memory: 2 * GIB, instances: 7 }),
        'CPU 3.2% · Memory 2 GB · 7 instances',
    )
    assert.equal(model.currentValuesText({ cpu: 1, memory: null, instances: 1 }), 'CPU 1% · 1 instance')
    assert.equal(model.currentValuesText({}), '')
})

test('the instance count matches the name or the app name exactly', () => {
    const processes = [
        { name: 'node', appName: undefined },
        { name: 'node', appName: null },
        { name: 'worker', appName: 'node' },
        { name: 'nodejs', appName: 'nodes' },
    ]
    assert.equal(model.countInstances(processes, 'node'), 3)
    assert.equal(model.countInstances(processes, 'missing'), 0)
})

test('the stored kind is rebuilt from the draft and a null threshold means not running', () => {
    assert.equal(model.thresholdOf(draft({ kind: 'notRunning', thresholdValue: 0 })), null)
    assert.equal(model.thresholdOf(draft({ kind: 'restarting', thresholdValue: 3 })), 3)
    const payload = model.payloadOf(draft({ kind: 'notRunning', processName: '  postgres  ', confirmed: true }))
    assert.deepEqual(plain(payload), {
        kind: 'notRunning',
        nodeId: NODE_ID,
        processName: 'postgres',
        threshold: null,
        durationMinutes: 10,
        noData: 'keep',
        enabled: true,
        confirmed: true,
    })
})

test('an existing rule reads back into the same draft', () => {
    const memory = model.draftFromRule(rule({ kind: 'memoryAbove', threshold: 4 * GIB, durationMinutes: 5 }))
    assert.equal(memory.thresholdValue, 4)
    assert.equal(memory.memoryUnit, 'GB')
    assert.equal(memory.durationMinutes, 5)
    const cpu = model.draftFromRule(rule({ kind: 'cpuAbove', threshold: 90, durationMinutes: 10 }))
    assert.equal(cpu.thresholdValue, 90)
    const missing = model.draftFromRule(rule({ confirmed: true }))
    assert.equal(missing.confirmed, true)
})

test('changing the kind returns the threshold and duration to that kind', () => {
    const restart = model.withKind(draft(), 'restarting')
    assert.equal(restart.thresholdValue, 3)
    assert.equal(restart.durationMinutes, 10)
    const notRunning = model.withKind(draft(), 'notRunning')
    assert.equal(notRunning.durationMinutes, 1)
})

test('a not running rule for a name never seen asks for confirmation', () => {
    assert.equal(model.needsNotRunningConfirmation('notRunning', { seenAt: null, instances: 0 }), true)
    assert.equal(model.needsNotRunningConfirmation('notRunning', { seenAt: null }), true)
    assert.equal(model.needsNotRunningConfirmation('notRunning', { seenAt: null, instances: 2 }), false)
    assert.equal(model.needsNotRunningConfirmation('notRunning', { seenAt: STAMP, instances: 0 }), false)
    assert.equal(model.needsNotRunningConfirmation('cpuAbove', { seenAt: null, instances: 0 }), false)

    const errors = model.validateProcessRuleDraft(draft({ kind: 'notRunning' }), { seenAt: null, instances: 0 })
    assert.ok(errors.confirmed)
    const confirmed = model.validateProcessRuleDraft(draft({ kind: 'notRunning', confirmed: true }), {
        seenAt: null,
        instances: 0,
    })
    assert.deepEqual(confirmed, {})
})

test('validation accepts a good draft of each kind', () => {
    assert.deepEqual(model.validateProcessRuleDraft(draft()), {})
    assert.deepEqual(model.validateProcessRuleDraft(draft({ kind: 'notRunning' }), { seenAt: STAMP }), {})
    assert.deepEqual(
        model.validateProcessRuleDraft(draft({ kind: 'memoryAbove', thresholdValue: 4, memoryUnit: 'GB' })),
        {},
    )
    assert.deepEqual(model.validateProcessRuleDraft(draft({ kind: 'restarting', thresholdValue: 3 })), {})
})

test('validation rejects values the server would refuse', () => {
    const cases = [
        [draft({ processName: '   ' }), 'processName'],
        [draft({ processName: 'x'.repeat(121) }), 'processName'],
        [draft({ nodeId: '' }), 'nodeId'],
        [draft({ thresholdValue: 0 }), 'threshold'],
        [draft({ thresholdValue: 100001 }), 'threshold'],
        [draft({ kind: 'memoryAbove', thresholdValue: 0, memoryUnit: 'GB' }), 'threshold'],
        [draft({ kind: 'memoryAbove', thresholdValue: 11 * 1024, memoryUnit: 'GB' }), 'threshold'],
        [draft({ kind: 'restarting', thresholdValue: 1.5 }), 'threshold'],
        [draft({ kind: 'restarting', thresholdValue: 1001 }), 'threshold'],
        [draft({ durationMinutes: 0 }), 'durationMinutes'],
        [draft({ durationMinutes: 1441 }), 'durationMinutes'],
        [draft({ durationMinutes: 2.5 }), 'durationMinutes'],
    ]
    for (const [candidate, field] of cases) {
        const errors = model.validateProcessRuleDraft(candidate)
        assert.ok(errors[field], `expected an error on ${field} for ${JSON.stringify(candidate)}`)
    }
})

test('a not running draft has no threshold to validate', () => {
    assert.deepEqual(
        model.validateProcessRuleDraft(draft({ kind: 'notRunning', thresholdValue: 0 }), { seenAt: STAMP }),
        {},
    )
})

test('the duration default of each kind matches the server', () => {
    assert.equal(model.withKind(draft(), 'notRunning').durationMinutes, 1)
    assert.equal(model.withKind(draft(), 'cpuAbove').durationMinutes, 10)
    assert.equal(model.withKind(draft(), 'memoryAbove').durationMinutes, 5)
    assert.equal(model.withKind(draft(), 'restarting').durationMinutes, 10)
})

test('the editor source offers all four kinds and the notes it must show', () => {
    const source = readFileSync(
        new URL('../src/components/monitor/processes/ProcessRuleEditor.tsx', import.meta.url),
        'utf8',
    )
    assert.match(source, /CPU_CORE_NOTE/)
    assert.match(source, /PROCESS_NAME_PRIVACY_NOTE/)
    assert.match(source, /restartInstanceWarning/)
    assert.match(source, /needsNotRunningConfirmation/)
    const kinds = model.PROCESS_RULE_KIND_OPTIONS.map((option) => option.value)
    assert.deepEqual(kinds, ['cpuAbove', 'memoryAbove', 'notRunning', 'restarting'])
})
