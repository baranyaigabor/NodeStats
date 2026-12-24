import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const read = (path) => readFileSync(new URL(`../src/${path}`, import.meta.url), 'utf8')

test('the Task Manager details panel offers Create alert and disables it with a reason', () => {
    const panel = read('components/monitor/tasks/TaskDetailsPanel.tsx')
    assert.match(panel, /onCreateAlert\?: \(\) => void/)
    assert.match(panel, /createAlertDisabledReason/)
    assert.match(panel, /Create alert/)
    assert.match(panel, /disabled=\{Boolean\(createAlertDisabledReason\)\}/)
})

test('NodeTasks pre-fills the editor from the selected process and gates it on the session', () => {
    const tasks = read('components/monitor/NodeTasks.tsx')
    assert.match(tasks, /import \{ useSession \} from '@\/lib\/use-session'/)
    assert.match(tasks, /const signedIn = Boolean\(useSession\(\)\.data\?\.user\.id\)/)
    assert.match(tasks, /Sign in to create process alerts/)
    assert.match(tasks, /onCreateAlert=\{openAlertEditor\}/)
    assert.match(tasks, /draftForNewRule\(current\)/)
    assert.match(tasks, /countInstances\(allProcesses, watchedNameOf\(selectedItem\)\)/)
    assert.match(tasks, /<ProcessRuleEditor/)
    assert.match(tasks, /alertEditor\.key === selectedKey/)
})

test('the alert settings list process rules for a signed-in account', () => {
    const settings = read('components/desktop/AlertSettings.tsx')
    assert.match(settings, /import \{ ProcessAlertRules \}/)
    assert.match(settings, /<ProcessAlertRules nodes=\{nodes\} \/>/)

    const desktop = read('components/desktop/DesktopSettings.tsx')
    assert.match(desktop, /<AlertSettings[\s\S]*?nodes=\{deliveryNodes\}/)

    const list = read('components/monitor/processes/ProcessAlertRules.tsx')
    assert.match(list, /if \(!user\) return null/)
    assert.match(list, /setProcessRuleEnabled\(rule\.id, !rule\.enabled\)/)
    assert.match(list, /removeProcessRule\(id\)/)
    assert.match(list, /PROCESS_RULE_MAX_RULES/)
})

test('the client uses the generated Orval functions and validates responses with shared schemas', () => {
    const client = read('components/monitor/processes/process-rule-client.ts')
    for (const name of ['listProcessRules', 'createProcessRule', 'updateProcessRule', 'deleteProcessRule']) {
        assert.match(client, new RegExp(`\\b${name}\\(`))
    }
    assert.match(client, /from '@\/lib\/api\/generated\/client'/)
    assert.match(client, /parseApiResponse\(response, ProcessRuleListSchema\)/)
    assert.match(client, /parseApiResponse\(response, ProcessRuleSchema\)/)
})

test('rule labels load the process rules and the snooze list names them', () => {
    const hook = read('components/monitor/insights/use-rule-labels.ts')
    assert.match(hook, /readProcessRules\(signal\)/)
    assert.match(hook, /processes: settledOrEmpty\(processes\)/)
    const labels = read('components/monitor/insights/rule-labels.ts')
    assert.match(labels, /PROCESS_ALERT_RULE_PREFIX/)
    assert.match(labels, /PROCESS_ALERT_RULE_FAMILY/)
})
