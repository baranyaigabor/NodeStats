import { test, expect } from '@playwright/test'
import { writeAgentConfig } from '../../../infrastructure/e2e-fleet/agent-control.mjs'
import {
    CLEANUP_VICTIM_IMAGE,
    cleanupVictimExists,
    createCleanupVictim,
} from '../../../infrastructure/e2e-fleet/workloads.mjs'
import { ORIGINS } from './support/bed.mjs'
import { shoot } from './support/evidence.mjs'
import { panelFrame, shootPanel } from './support/panels.mjs'
import { signIn } from './support/session.mjs'
import { openNode, showFleet } from './support/workspace.mjs'

const OPERATIONS_CONFIG = 'allow_benchmark = true\nallow_cleanup = true'
const BENCHMARK_MEMBERS = ['mac', 'ubuntu']
const INVENTORY_TIMEOUT_MS = 480_000
const BENCHMARK_TIMEOUT_MS = 90_000
const POLICY_TIMEOUT_MS = 90_000
const DENIED_NOTICE = 'This host does not allow this action.'

test.beforeAll(() => {
    for (const member of BENCHMARK_MEMBERS) writeAgentConfig(member, OPERATIONS_CONFIG)
    if (!cleanupVictimExists()) createCleanupVictim()
})

test.afterAll(() => {
    for (const member of BENCHMARK_MEMBERS) writeAgentConfig(member, null)
})

async function openHost(page, member) {
    await signIn(page, ORIGINS.local)
    await showFleet(page)
    await openNode(page, `fleet-${member}`)
}

for (const member of ['debian', 'windows']) {
    test(`the benchmark and the cleanup of the ${member} agent stay disabled with the reason`, async ({
        page,
    }, info) => {
        await openHost(page, member)
        for (const title of ['Benchmark', 'Cleanup']) {
            const frame = panelFrame(page, title)
            await expect(frame).toBeVisible({ timeout: POLICY_TIMEOUT_MS })
            await expect(frame).toContainText(DENIED_NOTICE)
        }
        await expect(panelFrame(page, 'Benchmark').getByRole('button', { name: /Run benchmark/ })).toBeDisabled()
        await shootPanel(panelFrame(page, 'Benchmark'), info, `operations-benchmark-denied-${member}`)
    })
}

for (const member of BENCHMARK_MEMBERS) {
    test(`a CPU benchmark started from the dashboard runs on the ${member} agent and reports its numbers`, async ({
        page,
    }, info) => {
        test.setTimeout(BENCHMARK_TIMEOUT_MS + 120_000)
        await openHost(page, member)
        const frame = panelFrame(page, 'Benchmark')
        await expect(frame).toBeVisible({ timeout: POLICY_TIMEOUT_MS })
        const start = frame.getByRole('button', { name: /Run benchmark/ })
        await expect(start).toBeEnabled({ timeout: POLICY_TIMEOUT_MS })
        await start.click()
        const dialog = page.getByRole('alertdialog')
        await expect(dialog).toContainText(`Run a benchmark on fleet-${member}?`)
        await dialog.getByRole('checkbox', { name: 'Memory' }).uncheck()
        await dialog.getByRole('checkbox', { name: 'Disk' }).uncheck()
        await shoot(page, info, `operations-benchmark-confirm-${member}`)
        await dialog.getByRole('button', { name: /Start for up to/ }).click()
        const newest = frame.getByRole('row').nth(1)
        await expect(newest).toContainText('Succeeded', { timeout: BENCHMARK_TIMEOUT_MS })
        await expect(newest).toContainText(/singleThread \d+(\.\d+)? Mops\/s/, { timeout: BENCHMARK_TIMEOUT_MS })
        await shootPanel(frame, info, `operations-benchmark-result-${member}`)
    })
}

test('a benchmark that was just started is cancelled from the dashboard and the agent confirms it', async ({
    page,
}, info) => {
    test.setTimeout(BENCHMARK_TIMEOUT_MS + 120_000)
    await openHost(page, 'ubuntu')
    const frame = panelFrame(page, 'Benchmark')
    await expect(frame).toBeVisible({ timeout: POLICY_TIMEOUT_MS })
    await expect(frame.getByRole('button', { name: /Run benchmark/ })).toBeEnabled({ timeout: POLICY_TIMEOUT_MS })
    await frame.getByRole('button', { name: /Run benchmark/ }).click()
    await page
        .getByRole('alertdialog')
        .getByRole('button', { name: /Start for up to/ })
        .click()
    const cancel = frame.getByRole('button', { name: 'Cancel run' })
    await expect(cancel).toBeVisible({ timeout: POLICY_TIMEOUT_MS })
    await shootPanel(frame, info, 'operations-benchmark-running')
    await cancel.click()
    await expect(cancel).toBeHidden({ timeout: BENCHMARK_TIMEOUT_MS })
    const newest = frame.getByRole('row').nth(1)
    await expect(newest).toContainText('Cancelled')
    await expect(newest).toContainText('the agent confirmed that the run stopped')
    await shootPanel(frame, info, 'operations-benchmark-cancelled')
})

test('two benchmark results of different hosts can be compared', async ({ page }, info) => {
    await openHost(page, 'mac')
    const frame = panelFrame(page, 'Benchmark')
    await expect(frame).toBeVisible({ timeout: POLICY_TIMEOUT_MS })
    await frame.getByRole('combobox').selectOption({ label: 'fleet-ubuntu' })
    await frame.getByRole('button', { name: 'Add', exact: true }).click()
    const compared = frame.getByRole('list', { name: 'Compared runs' })
    await expect(compared).toContainText('fleet-ubuntu')
    const newest = frame.getByRole('row').nth(1).getByRole('checkbox')
    await expect(newest).toBeEnabled()
    await newest.check()
    await expect(compared).toContainText('fleet-mac')
    await expect(frame.getByTestId('benchmark-chart')).toBeVisible()
    await shootPanel(frame, info, 'operations-benchmark-compare')
})

test('a cleanup removes exactly the selected unused image after a dry run and an approval', async ({ page }, info) => {
    test.setTimeout(INVENTORY_TIMEOUT_MS + 240_000)
    await openHost(page, 'mac')
    await expect(panelFrame(page, 'Cleanup')).toBeVisible({ timeout: POLICY_TIMEOUT_MS })
    await expect(async () => {
        await page.reload()
        await showFleet(page)
        await openNode(page, 'fleet-mac')
        await expect(
            panelFrame(page, 'Cleanup').getByRole('checkbox', { name: `Select ${CLEANUP_VICTIM_IMAGE}` }),
        ).toBeVisible({ timeout: 5000 })
    }).toPass({ timeout: INVENTORY_TIMEOUT_MS, intervals: [30_000] })
    const cleanup = panelFrame(page, 'Cleanup')
    await expect(cleanup.getByRole('checkbox', { name: `Select ${CLEANUP_VICTIM_IMAGE}` })).toBeEnabled()
    await cleanup.getByRole('checkbox', { name: `Select ${CLEANUP_VICTIM_IMAGE}` }).check()
    await expect(cleanup.getByTestId('cleanup-selection-summary')).toContainText('1')
    await shootPanel(cleanup, info, 'operations-cleanup-selected')
    await cleanup.getByRole('button', { name: 'Dry run selection' }).click()
    const items = cleanup.getByRole('table', { name: 'Cleanup items' })
    await expect(items).toBeVisible({ timeout: POLICY_TIMEOUT_MS })
    await expect(items.locator('tbody tr')).toHaveCount(1)
    await expect(items).toContainText(CLEANUP_VICTIM_IMAGE)
    await expect(items.locator('tbody tr')).toHaveAttribute('data-item-status', 'wouldRemove', {
        timeout: POLICY_TIMEOUT_MS,
    })
    expect(cleanupVictimExists()).toBe(true)
    await shootPanel(cleanup, info, 'operations-cleanup-dry-run')
    await cleanup.getByRole('button', { name: /Approve and remove 1 item/ }).click()
    const confirm = page.getByRole('alertdialog')
    await expect(confirm).toContainText('Remove 1 item from fleet-mac?')
    await confirm.getByRole('button', { name: 'Remove 1 item' }).click()
    await expect(items.locator('tbody tr')).toHaveAttribute('data-item-status', 'removed', {
        timeout: POLICY_TIMEOUT_MS,
    })
    await expect.poll(() => cleanupVictimExists()).toBe(false)
    await shootPanel(cleanup, info, 'operations-cleanup-removed')
})
