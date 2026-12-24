import assert from 'node:assert/strict'
import test from 'node:test'
import {
    PROCESS_ALERT_RULE_FAMILY,
    PROCESS_ALERT_RULE_PREFIX,
    PROCESS_RULE_DEFAULT_CPU_PERCENT,
    PROCESS_RULE_DEFAULT_DURATION_MINUTES,
    PROCESS_RULE_DEFAULT_MEMORY_BYTES,
    PROCESS_RULE_DEFAULT_RESTART_COUNT,
    PROCESS_RULE_KINDS,
    PROCESS_RULE_MAX_RULES,
    ProcessRuleInputSchema,
    ProcessRuleListQuerySchema,
    ProcessRuleListSchema,
    ProcessRuleSchema,
    ProcessRuleUpdateSchema,
    alertMuteApplies,
    alertMuteRuleSchema,
    alertRuleFamily,
    ruleTemplateFamily,
} from '../dist/index.js'

const RULE_ID = '7b1f8a5e-3c4d-4e6f-8a9b-0c1d2e3f4a5b'
const OTHER_RULE_ID = '8c2a9b6f-4d5e-4f70-9bac-1d2e3f4a5b6c'
const NODE_ID = 'ae4cbd81-6f70-4192-9dce-3f4a5b6c7d8e'
const NOW = Date.parse('2026-12-24T12:00:00Z')

test('process alert constants and mute family semantics match the contract', () => {
    assert.equal(PROCESS_ALERT_RULE_PREFIX, 'process:')
    assert.equal(PROCESS_ALERT_RULE_FAMILY, 'process')
    assert.equal(PROCESS_RULE_MAX_RULES, 50)
    assert.deepEqual(PROCESS_RULE_KINDS, ['notRunning', 'cpuAbove', 'memoryAbove', 'restarting'])

    const ruleFamily = `${PROCESS_ALERT_RULE_PREFIX}${RULE_ID}`
    const incidentKey = `${ruleFamily}:${NODE_ID}`
    const otherIncidentKey = `${PROCESS_ALERT_RULE_PREFIX}${OTHER_RULE_ID}:${NODE_ID}`

    assert.equal(ruleTemplateFamily(incidentKey), ruleFamily)
    assert.equal(alertRuleFamily(incidentKey), ruleFamily)
    assert.equal(alertMuteRuleSchema.safeParse(PROCESS_ALERT_RULE_FAMILY).success, true)
    assert.equal(alertMuteRuleSchema.safeParse(ruleFamily).success, true)
    assert.equal(alertMuteRuleSchema.safeParse('process:not-a-uuid').success, false)
    assert.equal(alertMuteRuleSchema.safeParse('process:').success, false)

    const allProcessMute = { scope: { kind: 'rule', rule: PROCESS_ALERT_RULE_FAMILY }, mutedUntil: NOW + 60_000 }
    assert.equal(alertMuteApplies(allProcessMute, { nodeId: NODE_ID, rule: incidentKey }, NOW), true)
    assert.equal(alertMuteApplies(allProcessMute, { nodeId: NODE_ID, rule: otherIncidentKey }, NOW), true)
    assert.equal(alertMuteApplies(allProcessMute, { nodeId: NODE_ID, rule: 'cpu' }, NOW), false)
    assert.equal(
        alertMuteApplies({ ...allProcessMute, mutedUntil: NOW }, { nodeId: NODE_ID, rule: incidentKey }, NOW),
        false,
    )

    const oneRuleMute = { scope: { kind: 'rule', rule: ruleFamily }, mutedUntil: NOW + 60_000 }
    assert.equal(alertMuteApplies(oneRuleMute, { nodeId: NODE_ID, rule: incidentKey }, NOW), true)
    assert.equal(alertMuteApplies(oneRuleMute, { nodeId: NODE_ID, rule: otherIncidentKey }, NOW), false)
    assert.equal(alertMuteApplies(oneRuleMute, { nodeId: NODE_ID, rule: 'cpu' }, NOW), false)
})

test('ProcessRuleInputSchema validates all four kinds with defaults and bounds', () => {
    const notRunning = ProcessRuleInputSchema.parse({
        kind: 'notRunning',
        nodeId: NODE_ID,
        processName: '  postgres  ',
    })
    assert.equal(notRunning.processName, 'postgres')
    assert.equal(notRunning.threshold, null)
    assert.equal(notRunning.durationMinutes, PROCESS_RULE_DEFAULT_DURATION_MINUTES.notRunning)
    assert.equal(notRunning.noData, 'keep')
    assert.equal(notRunning.enabled, true)
    assert.equal(notRunning.confirmed, false)

    const cpuAbove = ProcessRuleInputSchema.parse({
        kind: 'cpuAbove',
        nodeId: NODE_ID,
        processName: 'node',
    })
    assert.equal(cpuAbove.threshold, PROCESS_RULE_DEFAULT_CPU_PERCENT)
    assert.equal(cpuAbove.durationMinutes, PROCESS_RULE_DEFAULT_DURATION_MINUTES.cpuAbove)

    const memoryAbove = ProcessRuleInputSchema.parse({
        kind: 'memoryAbove',
        nodeId: NODE_ID,
        processName: 'java',
    })
    assert.equal(memoryAbove.threshold, PROCESS_RULE_DEFAULT_MEMORY_BYTES)
    assert.equal(memoryAbove.durationMinutes, PROCESS_RULE_DEFAULT_DURATION_MINUTES.memoryAbove)

    const restarting = ProcessRuleInputSchema.parse({
        kind: 'restarting',
        nodeId: NODE_ID,
        processName: 'worker',
    })
    assert.equal(restarting.threshold, PROCESS_RULE_DEFAULT_RESTART_COUNT)
    assert.equal(restarting.durationMinutes, PROCESS_RULE_DEFAULT_DURATION_MINUTES.restarting)

    assert.equal(
        ProcessRuleInputSchema.safeParse({ kind: 'notRunning', nodeId: NODE_ID, processName: '' }).success,
        false,
    )
    assert.equal(
        ProcessRuleInputSchema.safeParse({
            kind: 'notRunning',
            nodeId: NODE_ID,
            processName: 'x'.repeat(121),
        }).success,
        false,
    )
    assert.equal(
        ProcessRuleInputSchema.safeParse({
            kind: 'cpuAbove',
            nodeId: NODE_ID,
            processName: 'node',
            threshold: 0,
        }).success,
        false,
    )
    assert.equal(
        ProcessRuleInputSchema.safeParse({
            kind: 'restarting',
            nodeId: NODE_ID,
            processName: 'worker',
            threshold: 1.5,
        }).success,
        false,
    )
    assert.equal(
        ProcessRuleInputSchema.safeParse({
            kind: 'cpuAbove',
            nodeId: NODE_ID,
            processName: 'node',
            durationMinutes: 0,
        }).success,
        false,
    )
    assert.equal(
        ProcessRuleInputSchema.safeParse({
            kind: 'cpuAbove',
            nodeId: NODE_ID,
            processName: 'node',
            durationMinutes: 1441,
        }).success,
        false,
    )
    // Multi-core CPU thresholds above 100% are valid (100% = 1 full core).
    assert.equal(
        ProcessRuleInputSchema.safeParse({
            kind: 'cpuAbove',
            nodeId: NODE_ID,
            processName: 'ffmpeg',
            threshold: 600,
        }).success,
        true,
    )
})

test('ProcessRuleUpdateSchema and list schemas enforce valid shapes', () => {
    assert.equal(ProcessRuleUpdateSchema.safeParse({}).success, false)
    assert.equal(ProcessRuleUpdateSchema.safeParse({ enabled: false }).success, true)
    assert.equal(ProcessRuleUpdateSchema.safeParse({ unknownField: true }).success, false)
    assert.equal(ProcessRuleListQuerySchema.safeParse({}).success, true)
    assert.equal(ProcessRuleListQuerySchema.safeParse({ nodeId: NODE_ID }).success, true)
    assert.equal(ProcessRuleListQuerySchema.safeParse({ nodeId: 'bad' }).success, false)

    const rule = ProcessRuleSchema.parse({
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
        createdAt: '2026-12-24T12:00:00.000Z',
        updatedAt: '2026-12-24T12:00:00.000Z',
    })
    assert.deepEqual(ProcessRuleListSchema.parse({ rules: [rule] }).rules.length, 1)
})
