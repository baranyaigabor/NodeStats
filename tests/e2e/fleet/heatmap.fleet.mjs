import { test, expect } from '@playwright/test'
import { startLoad, stopLoad } from '../../../infrastructure/e2e-fleet/agent-control.mjs'
import { ORIGINS } from './support/bed.mjs'
import { shoot } from './support/evidence.mjs'
import { signIn } from './support/session.mjs'
import { openNode, showFleet } from './support/workspace.mjs'

const CORES = { mac: 18, debian: 4, windows: 6, ubuntu: 4 }
const BUSY_PERCENT = 85
const LOAD_TIMEOUT_MS = 40_000
const READING = /^Core \d+: (\d+(?:[.,]\d+)?)%$/

async function openCoreMap(page, member) {
    await signIn(page, ORIGINS.local)
    await showFleet(page)
    await openNode(page, `fleet-${member}`)
    const region = page.getByRole('region', { name: 'Core load map' })
    await region.scrollIntoViewIfNeeded()
    await expect(region).toBeVisible()
    return region
}

async function liveReadings(region) {
    const labels = await region
        .getByRole('button', { name: READING })
        .evaluateAll((tiles) => tiles.map((tile) => tile.getAttribute('aria-label')))
    return labels.map((label) => Number.parseFloat(READING.exec(label)[1].replace(',', '.')))
}

for (const [member, cores] of Object.entries(CORES)) {
    test(`the core load map of the ${member} agent shows every one of its ${cores} cores`, async ({ page }, info) => {
        const region = await openCoreMap(page, member)
        await expect(
            region.getByRole('img', { name: `CPU load of ${cores} cores over time. Hover a cell for its value.` }),
        ).toBeVisible()
        await shoot(page, info, `heatmap-history-${member}`)
        await region.getByRole('button', { name: 'Live' }).click()
        await expect(region.getByRole('button', { name: /^Core \d+:/ })).toHaveCount(cores)
        await shoot(page, info, `heatmap-live-${member}`)
        await region.getByRole('button', { name: 'History' }).click()
        await expect(region.getByRole('img')).toBeVisible()
    })
}

test('the live core tiles of the Ubuntu agent turn hot under a real load and cool down again', async ({
    page,
}, info) => {
    test.setTimeout(LOAD_TIMEOUT_MS * 3)
    const region = await openCoreMap(page, 'ubuntu')
    await region.getByRole('button', { name: 'Live' }).click()
    await expect(region.getByRole('button', { name: /^Core \d+:/ })).toHaveCount(CORES.ubuntu)
    try {
        startLoad('ubuntu', CORES.ubuntu)
        await expect
            .poll(async () => (await liveReadings(region)).filter((value) => value >= BUSY_PERCENT).length, {
                timeout: LOAD_TIMEOUT_MS,
            })
            .toBe(CORES.ubuntu)
        await shoot(page, info, 'heatmap-live-ubuntu-loaded')
    } finally {
        stopLoad('ubuntu')
    }
    await expect
        .poll(async () => (await liveReadings(region)).filter((value) => value >= BUSY_PERCENT).length, {
            timeout: LOAD_TIMEOUT_MS,
        })
        .toBe(0)
    await region.getByRole('button', { name: 'History' }).click()
    await shoot(page, info, 'heatmap-history-ubuntu-after-load')
})
