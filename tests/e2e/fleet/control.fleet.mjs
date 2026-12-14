import { test, expect } from '@playwright/test'
import {
    removeSpinner,
    spinnerRunning,
    startSpinner,
    writeAgentConfig,
} from '../../../infrastructure/e2e-fleet/agent-control.mjs'
import { containerId, containerStartedAt } from '../../../infrastructure/e2e-fleet/workloads.mjs'
import { api, findNode } from './support/api.mjs'
import { ORIGINS } from './support/bed.mjs'
import { shoot } from './support/evidence.mjs'
import { searchPalette } from './support/palette.mjs'
import { signIn } from './support/session.mjs'
import { showFleet } from './support/workspace.mjs'

const READ_ONLY_CONFIG = 'read_only = true'
const KILLING_MEMBERS = ['mac', 'ubuntu']
const REFUSING_MEMBERS = ['debian', 'windows']
const PROCESS_LIST_TIMEOUT_MS = 90_000
const POLICY_RELOAD_TIMEOUT_MS = 150_000
const CONTAINER_RESTART_TIMEOUT_MS = 60_000
const API_CONTAINER = 'api'
const WINDOWS_SUFFIX = /\.exe$/i

test.afterAll(() => {
    writeAgentConfig('mac', null)
    for (const member of [...KILLING_MEMBERS, ...REFUSING_MEMBERS]) removeSpinner(member)
})

async function openFleet(page) {
    await signIn(page, ORIGINS.local)
    await showFleet(page)
}

async function waitForProcess(page, nodeId, name) {
    let found
    await expect(async () => {
        const { body } = await api(page, `/monitor/nodes/${nodeId}/tasks`)
        found = body.processes.find((process) => process.name.replace(WINDOWS_SUFFIX, '') === name)
        expect(found).toBeDefined()
    }).toPass({ timeout: PROCESS_LIST_TIMEOUT_MS })
    return found
}

function forceQuit(page, nodeId, process) {
    return api(page, `/monitor/nodes/${nodeId}/tasks/force-quit`, {
        method: 'POST',
        data: { pid: process.pid, started: process.started },
    })
}

for (const member of KILLING_MEMBERS) {
    test(`a force quit ends a test process on the ${member} agent`, async ({ page }, info) => {
        test.setTimeout(PROCESS_LIST_TIMEOUT_MS * 2)
        await openFleet(page)
        const node = await findNode(page, `fleet-${member}`)
        const name = startSpinner(member)
        const process = await waitForProcess(page, node.id, name)
        const response = await forceQuit(page, node.id, process)
        expect(response.status).toBe(201)
        await expect.poll(() => spinnerRunning(member), { timeout: PROCESS_LIST_TIMEOUT_MS }).toBe(false)
        await shoot(page, info, `control-force-quit-${member}`)
    })
}

for (const member of REFUSING_MEMBERS) {
    test(`a force quit is refused by the ${member} agent because its account is elevated`, async ({ page }, info) => {
        test.setTimeout(PROCESS_LIST_TIMEOUT_MS * 2)
        await openFleet(page)
        const node = await findNode(page, `fleet-${member}`)
        const name = startSpinner(member)
        const process = await waitForProcess(page, node.id, name)
        const response = await forceQuit(page, node.id, process)
        expect(response.status).toBe(403)
        expect(response.body.code).toBe('ENGINE_DENIED')
        expect(spinnerRunning(member)).toBe(true)
        const { body } = await api(page, `/monitor/nodes/${node.id}/control`)
        expect(body.capabilities.effective.processKill).toBe(false)
        await shoot(page, info, `control-force-quit-refused-${member}`)
    })
}

test('the process list of the windows agent names the account of a process instead of a raw SID', async ({
    page,
}, info) => {
    await openFleet(page)
    const node = await findNode(page, 'fleet-windows')
    const { body } = await api(page, `/monitor/nodes/${node.id}/tasks`)
    const owners = [...new Set(body.processes.map((process) => process.user).filter(Boolean))]
    expect(owners.length).toBeGreaterThan(1)
    for (const owner of owners) expect(owner).not.toMatch(/Sid|Uid|\[\d+,/)
    expect(owners.some((owner) => /SYSTEM/i.test(owner))).toBe(true)
    await shoot(page, info, 'control-windows-process-owners')
})

test('a container restart from the palette restarts the real container', async ({ page }, info) => {
    test.setTimeout(CONTAINER_RESTART_TIMEOUT_MS * 3)
    await openFleet(page)
    const startedAt = containerStartedAt(API_CONTAINER)
    const dialog = await searchPalette(page, `restart e2e-fleet-${API_CONTAINER}`)
    await expect(dialog.getByRole('option', { name: /^Restart e2e-fleet-api/ })).toBeEnabled()
    await page.keyboard.press('Enter')
    const confirmation = page.getByRole('alertdialog')
    await expect(confirmation).toBeVisible()
    await confirmation.getByRole('button', { name: 'Restart', exact: true }).click()
    await expect
        .poll(() => containerStartedAt(API_CONTAINER), { timeout: CONTAINER_RESTART_TIMEOUT_MS })
        .not.toBe(startedAt)
    await shoot(page, info, 'control-container-restarted')
})

test('the control channel refuses commands while the agent policy is read-only and recovers afterwards', async ({
    page,
}, info) => {
    test.setTimeout(POLICY_RELOAD_TIMEOUT_MS * 3)
    await openFleet(page)
    const node = await findNode(page, 'fleet-mac')
    const target = `workload.docker.${containerId(API_CONTAINER)}`
    writeAgentConfig('mac', READ_ONLY_CONFIG)
    await expect(async () => {
        const { body } = await api(page, `/monitor/nodes/${node.id}/control`)
        expect(body.capabilities.readOnly).toBe(true)
    }).toPass({ timeout: POLICY_RELOAD_TIMEOUT_MS })
    const quit = await api(page, `/monitor/nodes/${node.id}/tasks/force-quit`, {
        method: 'POST',
        data: { pid: 1, started: '1' },
    })
    expect(quit.status).toBe(403)
    expect(quit.body.code).toBe('CAPABILITY_READ_ONLY')
    const restart = await api(page, `/monitor/nodes/${node.id}/workload-actions`, {
        method: 'POST',
        data: { target, operation: 'restart' },
    })
    expect(restart.status).toBe(403)
    expect(restart.body.code).toBe('CAPABILITY_READ_ONLY')
    await shoot(page, info, 'control-read-only-refusal')
    writeAgentConfig('mac', null)
    await expect(async () => {
        const { body } = await api(page, `/monitor/nodes/${node.id}/control`)
        expect(body.capabilities.readOnly).toBe(false)
        expect(body.capabilities.effective.dockerControl).toBe(true)
    }).toPass({ timeout: POLICY_RELOAD_TIMEOUT_MS })
})
