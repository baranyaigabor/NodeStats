import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import ts from 'typescript'
import * as shared from '@fullstack-starter/shared'
import * as panel from '@fullstack-starter/shared/workspace-panel'
import { loadTsModule } from './ts-graph.mjs'

const labels = loadTsModule(new URL('../src/components/monitor/insights/rule-labels.ts', import.meta.url), {})

function routing() {
    const exports = {}
    const source = readFileSync(new URL('../src/components/desktop/alert-routing.ts', import.meta.url), 'utf8')
    const { outputText } = ts.transpileModule(source, {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    })
    vm.runInNewContext(outputText, {
        exports,
        require: (id) => (id === '@fullstack-starter/shared' ? shared : panel),
    })
    return exports
}

const api = routing()
const plain = (value) => JSON.parse(JSON.stringify(value))
const RULE_ID = '5b1c0d1e-0405-4607-8809-0a0b0c0d0e01'
const OTHER_ID = '6c1c0d1e-0405-4607-8809-0a0b0c0d0e02'
const NODE_ID = '0b1c0d1e-0405-4607-8809-0a0b0c0d0e01'
const NOW = Date.parse('2026-12-14T12:00:00.000Z')
const nodeNames = new Map([[NODE_ID, 'web-1']])
const stamp = '2026-12-14T00:00:00.000Z'

const uptimeRule = (overrides = {}) => ({
    id: RULE_ID,
    kind: 'tls-expiry',
    daysBefore: 14,
    downMinutes: null,
    nodeId: NODE_ID,
    checkName: 'api',
    noData: 'keep',
    enabled: true,
    createdAt: stamp,
    updatedAt: stamp,
    ...overrides,
})
const auditRule = (overrides = {}) => ({
    id: OTHER_ID,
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

test('durations are whole hours or minutes', () => {
    assert.equal(labels.formatRuleMinutes(5), '5 min')
    assert.equal(labels.formatRuleMinutes(60), '1 h')
    assert.equal(labels.formatRuleMinutes(90), '90 min')
    assert.equal(labels.formatRuleMinutes(1440), '24 h')
})

test('an uptime rule is described by its condition, check and node', () => {
    assert.equal(
        labels.uptimeRuleLabel(uptimeRule(), nodeNames),
        'Uptime: certificate expires within 14 d, api on web-1',
    )
    assert.equal(
        labels.uptimeRuleLabel(
            uptimeRule({ kind: 'check-down', daysBefore: null, downMinutes: 120, nodeId: null, checkName: null }),
            nodeNames,
        ),
        'Uptime: check down for 2 h, every check on every node',
    )
    assert.equal(
        labels.uptimeRuleLabel(uptimeRule({ nodeId: OTHER_ID }), nodeNames),
        'Uptime: certificate expires within 14 d, api on one node',
    )
})

test('a failed login rule is described by threshold, window, node and services', () => {
    assert.equal(labels.auditRuleLabel(auditRule(), nodeNames), 'Failed logins: 20 in 10 min on every node')
    assert.equal(
        labels.auditRuleLabel(
            auditRule({ nodeId: NODE_ID, services: ['rdp', 'network'], windowMinutes: 60 }),
            nodeNames,
        ),
        'Failed logins: 20 in 1 h on web-1 (rdp, network)',
    )
})

test('the labels are keyed by the snooze key of the rule', () => {
    const built = labels.buildRuleLabels({ uptime: [uptimeRule()], audit: [auditRule()], nodeNames })
    assert.equal(built.get(`uptime:${RULE_ID}`), 'Uptime: certificate expires within 14 d, api on web-1')
    assert.equal(built.get(`auth:${OTHER_ID}`), 'Failed logins: 20 in 10 min on every node')
    assert.equal(built.size, 2)
})

test('a snooze key that no rule explains gets generic wording with the start of its id', () => {
    assert.equal(labels.resolveRuleLabel(`uptime:${RULE_ID}`, labels.NO_RULE_LABELS), 'Uptime rule 5b1c0d1e')
    assert.equal(labels.resolveRuleLabel(`auth:${OTHER_ID}`, labels.NO_RULE_LABELS), 'Failed login rule 6c1c0d1e')
    assert.equal(labels.resolveRuleLabel('novel-key', labels.NO_RULE_LABELS), 'novel-key')
    assert.equal(labels.resolveRuleLabel(`auth:${OTHER_ID}`, new Map([[`auth:${OTHER_ID}`, 'Named']])), 'Named')
})

test('the snooze list names a template rule, keeps a known rule label and shows an unknown key raw', () => {
    const rule = (name) => ({ key: `rule:${name}`, scope: { kind: 'rule', rule: name }, mutedUntil: NOW + 60_000 })
    const entries = [rule(`uptime:${RULE_ID}`), rule('cpu'), rule('mystery')]
    const built = labels.buildRuleLabels({ uptime: [uptimeRule()], audit: [], nodeNames })
    const rows = api.snoozeRows(entries, [], (key) => labels.resolveRuleLabel(key, built))
    assert.deepEqual(plain(rows.map(({ label }) => label)), [
        'Uptime: certificate expires within 14 d, api on web-1',
        'CPU usage',
        'mystery',
    ])
    assert.deepEqual(plain(api.snoozeRows(entries, []).map(({ label }) => label)), [
        `uptime:${RULE_ID}`,
        'CPU usage',
        'mystery',
    ])
})
