import { test, expect } from '@playwright/test'
import { startAgent, stopAgent } from '../../../infrastructure/e2e-fleet/agents.mjs'
import { ORIGINS } from './support/bed.mjs'
import { signIn } from './support/session.mjs'
import { showFleet } from './support/workspace.mjs'

const FEED_PATH = '/api/monitor/summary-feed'
const SNAPSHOT_TIMEOUT_MS = 20_000
const STATE_CHANGE_TIMEOUT_MS = 120_000
const ACCOUNT_STREAM_LIMIT = 4

async function openFeed(page, query = '') {
    await page.evaluate((path) => {
        const frames = []
        const source = new EventSource(path)
        for (const type of ['snapshot', 'change', 'end']) {
            source.addEventListener(type, (event) => frames.push(JSON.parse(event.data)))
        }
        window.__feed = { frames, source }
    }, `${FEED_PATH}${query}`)
}

function frames(page) {
    return page.evaluate(() => window.__feed.frames)
}

async function closeFeed(page) {
    await page.evaluate(() => window.__feed?.source.close())
}

async function openFleetPage(page) {
    await signIn(page, ORIGINS.local)
    await showFleet(page)
}

test('the feed starts with a snapshot of the fleet and numbers its changes one by one', async ({ page }) => {
    await openFleetPage(page)
    await openFeed(page, '?metrics=cpu')
    try {
        await expect.poll(async () => (await frames(page)).length, { timeout: SNAPSHOT_TIMEOUT_MS }).toBeGreaterThan(2)
        const received = await frames(page)
        const [snapshot, ...changes] = received
        expect(snapshot.type).toBe('snapshot')
        expect(snapshot.seq).toBe(0)
        const names = snapshot.nodes.map((node) => node.name)
        expect(names).toEqual(expect.arrayContaining(['fleet-mac', 'fleet-debian', 'fleet-ubuntu', 'fleet-windows']))
        for (const node of snapshot.nodes.filter((entry) => entry.name.startsWith('fleet-'))) {
            expect(node.state).toBe('live')
        }
        expect(changes.every((frame) => frame.type === 'change')).toBe(true)
        changes.forEach((frame, index) => expect(frame.seq).toBe(index + 1))
        const mac = snapshot.nodes.find((node) => node.name === 'fleet-mac')
        expect(mac.utilization.cpu).not.toBeNull()
        expect(mac.utilization.memory).toBeNull()
    } finally {
        await closeFeed(page)
    }
})

test('a stopped agent turns offline in the feed and live again after it is started', async ({ page }) => {
    test.setTimeout(STATE_CHANGE_TIMEOUT_MS * 3)
    await openFleetPage(page)
    await openFeed(page, '?metrics=cpu,memory')
    const stateOf = async (name) => {
        const received = await frames(page)
        let state
        for (const frame of received) {
            for (const node of frame.nodes ?? []) if (node.name === name) state = node.state
        }
        return state
    }
    try {
        await expect.poll(() => stateOf('fleet-ubuntu'), { timeout: SNAPSHOT_TIMEOUT_MS }).toBe('live')
        await stopAgent('ubuntu')
        await expect.poll(() => stateOf('fleet-ubuntu'), { timeout: STATE_CHANGE_TIMEOUT_MS }).toBe('offline')
        startAgent('ubuntu')
        await expect.poll(() => stateOf('fleet-ubuntu'), { timeout: STATE_CHANGE_TIMEOUT_MS }).toBe('live')
        const received = await frames(page)
        const sequence = received.map((frame) => frame.seq)
        expect(sequence).toEqual([...sequence].sort((left, right) => left - right))
    } finally {
        await closeFeed(page)
        startAgent('ubuntu')
    }
})

test('the feed needs a session and an account keeps at most four streams', async ({ page }) => {
    await openFleetPage(page)
    const anonymous = await fetch(`${ORIGINS.local}${FEED_PATH}`)
    expect(anonymous.status).toBe(401)
    await anonymous.body?.cancel()
    await page.evaluate(
        ({ path, count }) => {
            window.__sources = Array.from({ length: count }, () => new EventSource(path))
        },
        { path: FEED_PATH, count: ACCOUNT_STREAM_LIMIT },
    )
    try {
        await expect
            .poll(() => page.evaluate(() => window.__sources.filter((source) => source.readyState === 1).length))
            .toBeGreaterThanOrEqual(ACCOUNT_STREAM_LIMIT - 1)
        const status = await page.evaluate(async (path) => {
            const controller = new AbortController()
            const response = await fetch(path, { signal: controller.signal })
            controller.abort()
            return response.status
        }, FEED_PATH)
        expect(status).toBe(429)
    } finally {
        await page.evaluate(() => window.__sources.forEach((source) => source.close()))
    }
})
