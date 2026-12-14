import test from 'node:test'
import assert from 'node:assert/strict'
import { loadTsModule } from './ts-graph.mjs'

const rules = loadTsModule(new URL('../src/components/monitor/network/audit-rules-model.ts', import.meta.url), {})

const NODE_ID = '0b1c0d1e-0405-4607-8809-0a0b0c0d0e01'
const OTHER_NODE = '0b1c0d1e-0405-4607-8809-0a0b0c0d0e02'
const stamp = '2026-12-14T00:00:00.000Z'
const stored = (overrides = {}) => ({
    id: '5b1c0d1e-0405-4607-8809-0a0b0c0d0e01',
    threshold: 20,
    windowMinutes: 10,
    kinds: ['loginFailure'],
    services: [],
    nodeId: null,
    noData: 'keep',
    enabled: true,
    createdAt: stamp,
    updatedAt: stamp,
    ...overrides,
})
const draft = (overrides = {}) => ({ ...rules.newRuleDraft(), ...overrides })

test('a new draft holds the contract defaults and covers this node', () => {
    assert.deepEqual(JSON.parse(JSON.stringify(rules.newRuleDraft())), {
        threshold: '20',
        windowMinutes: '10',
        kinds: ['loginFailure'],
        services: [],
        scope: 'node',
        noData: 'keep',
        enabled: true,
    })
})

test('a stored rule becomes the draft that edits it', () => {
    const edited = rules.draftFromRule(stored({ threshold: 7, nodeId: NODE_ID, services: ['rdp'], enabled: false }))
    assert.equal(edited.threshold, '7')
    assert.equal(edited.scope, 'node')
    assert.deepEqual([...edited.services], ['rdp'])
    assert.equal(edited.enabled, false)
    assert.equal(rules.draftFromRule(stored()).scope, 'all')
})

test('a valid draft becomes the input of the server with the node of the panel or none', () => {
    const own = rules.draftToInput(draft({ threshold: ' 5 ', windowMinutes: '15', services: ['rdp'] }), NODE_ID)
    assert.equal(own.ok, true)
    assert.equal(own.input.threshold, 5)
    assert.equal(own.input.windowMinutes, 15)
    assert.equal(own.input.nodeId, NODE_ID)
    assert.deepEqual([...own.input.services], ['rdp'])
    const everywhere = rules.draftToInput(draft({ scope: 'all', noData: 'fire', enabled: false }), NODE_ID)
    assert.equal(everywhere.input.nodeId, null)
    assert.equal(everywhere.input.noData, 'fire')
    assert.equal(everywhere.input.enabled, false)
})

test('a draft outside the contract is refused with the sentence that says what to fix', () => {
    const message = (overrides) => {
        const result = rules.draftToInput(draft(overrides), NODE_ID)
        assert.equal(result.ok, false)
        return result.message
    }
    assert.match(message({ threshold: '0' }), /Threshold must be a whole number from 1 to 100000/)
    assert.match(message({ threshold: '100001' }), /Threshold/)
    assert.match(message({ threshold: '2.5' }), /Threshold/)
    assert.match(message({ threshold: '' }), /Threshold/)
    assert.match(message({ threshold: '-3' }), /Threshold/)
    assert.match(message({ windowMinutes: '4' }), /Window must be a whole number from 5 to 1440/)
    assert.match(message({ windowMinutes: '1441' }), /Window/)
    assert.match(message({ kinds: [] }), /at least one kind/)
})

test('toggling adds a value once and removes it again', () => {
    assert.deepEqual(rules.toggleValue(['a'], 'b'), ['a', 'b'])
    assert.deepEqual(rules.toggleValue(['a', 'b'], 'a'), ['b'])
    assert.deepEqual(rules.toggleValue([], 'a'), ['a'])
})

test('a stored rule turns back into an input that changes nothing', () => {
    const rule = stored({ nodeId: NODE_ID, services: ['rdp', 'network'], noData: 'resolve' })
    assert.deepEqual(JSON.parse(JSON.stringify(rules.ruleToInput(rule))), {
        threshold: 20,
        windowMinutes: 10,
        kinds: ['loginFailure'],
        services: ['rdp', 'network'],
        nodeId: NODE_ID,
        noData: 'resolve',
        enabled: true,
    })
})

test('the panel lists the rules of every node and of its own node and counts the others', () => {
    const all = stored({ id: 'a' })
    const own = stored({ id: 'b', nodeId: NODE_ID })
    const other = stored({ id: 'c', nodeId: OTHER_NODE })
    const list = [all, own, other]
    assert.deepEqual(
        rules.rulesForNode(list, NODE_ID).map(({ id }) => id),
        ['a', 'b'],
    )
    assert.equal(rules.otherNodeRuleCount(list, NODE_ID), 1)
    assert.equal(rules.otherNodeRuleCount([], NODE_ID), 0)
})

test('the account limit is reached at fifty rules', () => {
    const many = (count) => Array.from({ length: count }, (_, index) => stored({ id: String(index) }))
    assert.equal(rules.ruleLimitReached(many(49)), false)
    assert.equal(rules.ruleLimitReached(many(50)), true)
})

test('the kinds of a rule are worded like the events', () => {
    assert.equal(rules.kindsText(['loginFailure', 'invalidUser']), 'Login failed, Invalid user')
})

test('an evaluation note appears when the source is not ok or no source can be read', () => {
    assert.equal(rules.evaluationNote({ status: 'ok' }, 'journal'), undefined)
    assert.match(rules.evaluationNote({ status: 'ok' }, 'none').title, /cannot be evaluated/)
    const stale = rules.evaluationNote({ status: 'stale', reason: 'stateNotWritable' }, 'authlog')
    assert.match(stale.title, /not evaluated while the source is not ok/)
    assert.match(stale.detail, /are stale/)
    assert.match(rules.evaluationNote({ status: 'denied' }, 'journal').detail, /are denied/)
})
