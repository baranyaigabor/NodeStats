import { test, expect } from '@playwright/test'
import { ORIGINS } from './support/bed.mjs'
import { openOverview, panelFrame, shootPanel, slug } from './support/panels.mjs'
import { signIn } from './support/session.mjs'
import { openNode, showFleet } from './support/workspace.mjs'

const PANEL_TIMEOUT_MS = 60_000
const SHARED_PANELS = [
    'GPU details',
    'Memory breakdown',
    'Watched processes',
    'Uptime and TLS',
    'VPN and mesh',
    'Cleanup',
    'Failed services',
    'Benchmark',
]
const ABSENT_ON_EVERY_HOST = ['Workload deep detail']

const HOSTS = {
    mac: {
        panels: [...SHARED_PANELS, 'Battery and UPS', 'Apple Silicon', 'OS limits'],
        absent: [],
        content: {
            'Apple Silicon': /Apple M\d/,
            'GPU details': /Apple M\d/,
            'Battery and UPS': /Internal battery/,
            'Memory breakdown': /physical memory/,
        },
    },
    debian: {
        panels: [...SHARED_PANELS, 'OS limits'],
        absent: ['Apple Silicon', 'Battery and UPS'],
        content: {
            'GPU details': /vmwgfx/,
            'Failed services': /systemd/,
            'OS limits': /Inode usage/,
            'Memory breakdown': /\/proc\/meminfo/,
        },
    },
    ubuntu: {
        panels: [...SHARED_PANELS, 'OS limits'],
        absent: ['Apple Silicon', 'Battery and UPS'],
        content: {
            'GPU details': /vmwgfx/,
            'Failed services': /systemd/,
            'OS limits': /Inode usage/,
            'Memory breakdown': /\/proc\/meminfo/,
        },
    },
    windows: {
        panels: SHARED_PANELS,
        absent: ['Apple Silicon', 'Battery and UPS', 'OS limits'],
        content: {
            'GPU details': /Microsoft Basic Render Driver/,
            'Failed services': /Windows services/,
            'Memory breakdown': /Breakdown incomplete/,
        },
    },
}

async function openHost(page, member) {
    await signIn(page, ORIGINS.local)
    await showFleet(page)
    await openNode(page, `fleet-${member}`)
    await openOverview(page)
}

for (const [member, expectation] of Object.entries(HOSTS)) {
    test(`the host and hardware panels of the ${member} agent show its own data`, async ({ page }, info) => {
        test.setTimeout(PANEL_TIMEOUT_MS * 3)
        await openHost(page, member)
        for (const title of expectation.panels) {
            const frame = panelFrame(page, title)
            await expect(frame, `${title} is listed`).toBeVisible({ timeout: PANEL_TIMEOUT_MS })
            await expect(frame.getByRole('alert'), `${title} shows no error`).toHaveCount(0)
            const pattern = expectation.content[title]
            if (pattern) await expect(frame, `${title} shows the host data`).toContainText(pattern)
            await shootPanel(frame, info, `panel-${member}-${slug(title)}`)
        }
        for (const title of [...expectation.absent, ...ABSENT_ON_EVERY_HOST]) {
            await expect(panelFrame(page, title), `${title} does not apply here`).toHaveCount(0)
        }
    })
}

test('a section that arrives on change is not called stale between two deliveries', async ({ page }) => {
    test.fail(
        true,
        'DEFECT: the agent declares intervalMs 10000 for the on change section meshVpn but refreshes it every 5 minutes, so the panel is Stale for most of the time',
    )
    await openHost(page, 'debian')
    const frame = panelFrame(page, 'VPN and mesh')
    await expect(frame).toBeVisible({ timeout: PANEL_TIMEOUT_MS })
    await expect(frame).not.toContainText('Stale', { timeout: 3000 })
})

test('the network panels do not list the capabilities section as never reported', async ({ page }) => {
    test.fail(
        true,
        'DEFECT: the capabilities section is not persisted (persist = false), so the sections read API answers unknown and every panel that declares it shows "capabilities: Never reported"',
    )
    await openHost(page, 'debian')
    const frame = panelFrame(page, 'VPN and mesh')
    await expect(frame).toBeVisible({ timeout: PANEL_TIMEOUT_MS })
    await expect(frame).not.toContainText('capabilities: Never reported', { timeout: 3000 })
})
