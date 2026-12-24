import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

const panelSource = readFileSync(
    new URL('../src/components/monitor/tasks/TaskDetailsPanel.tsx', import.meta.url),
    'utf8',
)
const nodeTasksSource = readFileSync(new URL('../src/components/monitor/NodeTasks.tsx', import.meta.url), 'utf8')

test('TaskDetailsPanel refreshes details every 5 seconds and stops on cleanup', () => {
    assert.match(panelSource, /PROCESS_DETAILS_REFRESH_MS\s*=\s*5_000/)
    assert.match(panelSource, /if\s*\(!processDetailsSupported\)\s*return/)
    assert.match(panelSource, /controller\.abort\(\)/)
    assert.match(panelSource, /clearTimeout\(timer\)/)
})

test('TaskDetailsPanel renders clear reason labels and container workload links', () => {
    assert.match(panelSource, /Permission denied/)
    assert.match(panelSource, /Not supported on this platform/)
    assert.match(panelSource, /Process exited/)
    assert.match(panelSource, /containerWorkloadHref/)
    assert.match(panelSource, /workload=\$\{encodeURIComponent\(target\)\}/)
})

test('NodeTasks gates remote process details on processDetailsSupported', () => {
    assert.match(nodeTasksSource, /platform\?\.localProcessDetails/)
    assert.match(nodeTasksSource, /snapshot\?\.processDetailsSupported/)
    assert.match(nodeTasksSource, /processDetailsSupported=\{processDetailsSupported\}/)
})
