import { test, expect } from '@playwright/test'
import { writeAgentConfig } from '../../../infrastructure/e2e-fleet/agent-control.mjs'
import { crateVersion } from '../../../infrastructure/e2e-fleet/agent-build.mjs'
import {
    clearFeed,
    publishBrokenRelease,
    publishRelease,
    releaseBinary,
    startSupervisedAgent,
    stopSupervisedAgent,
} from '../../../infrastructure/e2e-fleet/updates.mjs'
import { findNode } from './support/api.mjs'
import { ORIGINS } from './support/bed.mjs'
import { shoot } from './support/evidence.mjs'
import { signIn } from './support/session.mjs'
import {
    latestUpdateJob,
    openManageDialog,
    reportedVersion,
    requestUpdate,
    waitForNoRunningUpdate,
    waitForUpdateCapability,
} from './support/update.mjs'
import { showFleet } from './support/workspace.mjs'

const INSTALLED_VERSION = crateVersion()
const NEW_VERSION = '0.3.1'
const BROKEN_VERSION = '0.3.2'
const UPDATE_TIMEOUT_MS = 240_000
const SETTLE_WAIT_MS = 17 * 60_000
const UPDATER_CONFIG = 'allow_updater = true'

async function openFleet(page) {
    await signIn(page, ORIGINS.local)
    await showFleet(page)
}

test.afterAll(async () => {
    clearFeed()
    writeAgentConfig('mac', null)
})

test.describe('remote update of a managed agent', () => {
    test.beforeEach(async () => {
        await startSupervisedAgent('ubuntu')
    })

    test.afterEach(async () => {
        await stopSupervisedAgent('ubuntu')
        clearFeed()
    })

    test('a signed release is installed from the manage dialog', async ({ page }, info) => {
        test.setTimeout(UPDATE_TIMEOUT_MS * 2 + SETTLE_WAIT_MS)
        await publishRelease(NEW_VERSION, releaseBinary(NEW_VERSION))
        await openFleet(page)
        const node = await findNode(page, 'fleet-ubuntu')
        await waitForUpdateCapability(page, node.id)
        await waitForNoRunningUpdate(page, node.id)
        const panel = await openManageDialog(page, 'fleet-ubuntu')
        await expect(panel).toContainText(INSTALLED_VERSION)
        await shoot(page, info, 'update-panel-ready')
        await requestUpdate(panel, NEW_VERSION)
        await expect(panel.getByRole('status')).toContainText('Updating')
        await shoot(page, info, 'update-pending')
        await expect(panel.getByRole('status')).toContainText('Updated', { timeout: UPDATE_TIMEOUT_MS })
        await shoot(page, info, 'update-succeeded')
        await expect.poll(() => reportedVersion(page, node.id), { timeout: UPDATE_TIMEOUT_MS }).toBe(NEW_VERSION)
    })

    test('a release that does not start is rolled back', async ({ page }, info) => {
        test.setTimeout(UPDATE_TIMEOUT_MS * 2 + SETTLE_WAIT_MS)
        await publishBrokenRelease(BROKEN_VERSION)
        await openFleet(page)
        const node = await findNode(page, 'fleet-ubuntu')
        await waitForUpdateCapability(page, node.id)
        await waitForNoRunningUpdate(page, node.id)
        const earlier = await latestUpdateJob(page, node.id)
        const panel = await openManageDialog(page, 'fleet-ubuntu')
        await requestUpdate(panel, BROKEN_VERSION)
        await expect(panel.getByRole('status')).toContainText('Updating')
        await expect(panel.getByRole('status')).toContainText('Rolled back', { timeout: UPDATE_TIMEOUT_MS })
        await shoot(page, info, 'update-rolled-back')
        const settled = await latestUpdateJob(page, node.id)
        expect(settled.commandId).not.toBe(earlier?.commandId)
        expect(settled.outcome).toBe('rolledBack')
        await expect.poll(() => reportedVersion(page, node.id), { timeout: UPDATE_TIMEOUT_MS }).toBe(INSTALLED_VERSION)
    })
})

test('an agent that is not run by a service manager reports the update as not supported', async ({ page }, info) => {
    test.setTimeout(UPDATE_TIMEOUT_MS)
    await openFleet(page)
    const node = await findNode(page, 'fleet-mac')
    writeAgentConfig('mac', UPDATER_CONFIG)
    await waitForUpdateCapability(page, node.id)
    const panel = await openManageDialog(page, 'fleet-mac')
    await requestUpdate(panel, NEW_VERSION)
    await expect(panel.getByRole('status')).toContainText('Not supported on this host', { timeout: UPDATE_TIMEOUT_MS })
    await shoot(page, info, 'update-not-supported')
})

for (const member of ['debian', 'windows', 'mac']) {
    test(`the manage dialog of the ${member} agent offers no update while its policy does not allow it`, async ({
        page,
    }, info) => {
        writeAgentConfig('mac', null)
        await openFleet(page)
        const panel = await openManageDialog(page, `fleet-${member}`)
        await expect(panel).toHaveCount(0)
        await shoot(page, info, `update-hidden-${member}`)
    })
}
