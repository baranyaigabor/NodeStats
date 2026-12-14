import { test, expect } from '@playwright/test'
import { recreateWorkload } from '../../../infrastructure/e2e-fleet/workloads.mjs'
import { api, findNode } from './support/api.mjs'
import { ORIGINS } from './support/bed.mjs'
import { openView, shootPanel } from './support/panels.mjs'
import { signIn } from './support/session.mjs'
import { openNode, showFleet } from './support/workspace.mjs'

const DRIFT_TIMEOUT_MS = 720_000
const CHANGED_IMAGE = 'nginx:1.29-alpine'
const WEB_CONTAINER = 'e2e-fleet-web'
const NETWORK_ADDRESS = /10\.247\.41\./

async function openMac(page) {
    await signIn(page, ORIGINS.local)
    await showFleet(page)
    await openNode(page, 'fleet-mac')
}

function mentions(edge, name) {
    return `${edge.from} ${edge.to}`.includes(name)
}

test('the service map of the Mac draws the Docker test set with the members of its network', async ({ page }, info) => {
    await openMac(page)
    const node = await findNode(page, 'fleet-mac')
    const { body } = await api(page, `/monitor/nodes/${node.id}/service-map`)
    const { nodes, edges } = body.graph
    for (const name of ['e2e-fleet-api', 'e2e-fleet-cache', 'e2e-fleet-web', 'e2e-fleet-leak', 'e2e-fleet-net']) {
        expect(
            nodes.some((entry) => entry.id.endsWith(`/${name}`)),
            name,
        ).toBe(true)
    }
    for (const member of ['e2e-fleet-api', 'e2e-fleet-cache', 'e2e-fleet-web', 'e2e-fleet-leak']) {
        const edge = edges.find(
            (entry) => entry.from.endsWith('/network/e2e-fleet-net') && entry.to.endsWith(`/${member}`),
        )
        expect(edge, `${member} is a member of the test network`).toBeDefined()
        expect(edge.type).toBe('configured')
        expect(edge.relation).toBe('member')
    }
    const frame = await openView(page, 'Service map')
    await expect(frame).toContainText('Configured edges')
    const finder = frame.getByRole('search')
    await expect(finder.getByPlaceholder(/^Find one of \d+ nodes$/)).toBeVisible()
    await shootPanel(frame, info, 'service-map-large-initial')
    await finder.getByRole('searchbox').fill('e2e-fleet-api')
    await finder
        .getByRole('button', { name: /e2e-fleet-api/ })
        .first()
        .click()
    const drawer = page.getByRole('region', { name: 'Addresses' })
    await expect(drawer).toContainText(NETWORK_ADDRESS)
    await shootPanel(frame, info, 'service-map-docker-test-set')
})

test('a Docker container whose image tag changes shows up in the drift log and again when it is restored', async ({
    page,
}, info) => {
    test.setTimeout(DRIFT_TIMEOUT_MS * 2 + 120_000)
    await openMac(page)
    const node = await findNode(page, 'fleet-mac')
    const changesOf = async () => {
        const { body } = await api(page, `/monitor/nodes/${node.id}/drift`)
        return body.events.filter((event) => event.subject?.endsWith(WEB_CONTAINER) && event.attribute === 'image')
    }
    const known = (await changesOf()).length
    try {
        recreateWorkload('web', CHANGED_IMAGE)
        await expect
            .poll(async () => (await changesOf()).length, { timeout: DRIFT_TIMEOUT_MS, intervals: [20_000] })
            .toBeGreaterThan(known)
        const [latest] = await changesOf()
        expect(latest.scope).toBe('workloads')
        expect(`${latest.oldValue} ${latest.newValue}`).toContain('1.29')
        await page.reload()
        await showFleet(page)
        await openNode(page, 'fleet-mac')
        const frame = await openView(page, 'Drift log')
        await expect(frame).toContainText(WEB_CONTAINER)
        await shootPanel(frame, info, 'drift-image-changed')
    } finally {
        recreateWorkload('web')
    }
    const afterChange = (await changesOf()).length
    await expect
        .poll(async () => (await changesOf()).length, { timeout: DRIFT_TIMEOUT_MS, intervals: [20_000] })
        .toBeGreaterThan(afterChange)
    await page.reload()
    await showFleet(page)
    await openNode(page, 'fleet-mac')
    const frame = await openView(page, 'Drift log')
    await expect(frame).toContainText(WEB_CONTAINER)
    await shootPanel(frame, info, 'drift-image-restored')
})
