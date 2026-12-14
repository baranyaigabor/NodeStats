import { test, expect } from '@playwright/test'
import { startAgent, stopAgent } from '../../../infrastructure/e2e-fleet/agents.mjs'
import { startLoad, stopLoad } from '../../../infrastructure/e2e-fleet/agent-control.mjs'
import { api } from './support/api.mjs'
import { ORIGINS } from './support/bed.mjs'
import { shoot } from './support/evidence.mjs'
import { knownMessageIds, waitForMail } from './support/mail.mjs'
import { signIn } from './support/session.mjs'

const LOAD_HOST = 'ubuntu'
const LOAD_NODE = 'fleet-ubuntu'
const LOAD_CORES = 4
const INCIDENT_TIMEOUT_MS = 240_000
const POLL_INTERVAL_MS = 3000

async function overview(page) {
    const { body } = await api(page, '/monitor/alerts/overview?events=100')
    return body
}

async function waitForOverview(page, description, predicate, timeout = INCIDENT_TIMEOUT_MS) {
    await expect
        .poll(async () => predicate(await overview(page)), {
            message: description,
            timeout,
            intervals: [POLL_INTERVAL_MS],
        })
        .toBe(true)
}

const firing = (view, node, rule) =>
    view.incidents.some(
        (incident) => incident.nodeName === node && incident.rule === rule && incident.state === 'firing',
    )

const settled = (view, node, rule) =>
    !view.incidents.some((incident) => incident.nodeName === node && incident.rule === rule)

async function ensureChecked(page, name) {
    const box = page.getByRole('checkbox', { name })
    await expect(async () => {
        if (!(await box.isChecked())) await box.click()
        await expect(box).toBeChecked({ timeout: 2000 })
    }).toPass()
}

async function ensureEmailDestination(page) {
    const email = page.getByRole('region', { name: 'Email' })
    if (await email.getByText('Email delivery enabled.').isVisible()) return
    if (await email.getByRole('button', { name: 'Send test to Email' }).isVisible()) return
    await email.getByRole('button', { name: 'Set up Email' }).click()
    await email.getByRole('button', { name: 'Use account email' }).click()
    await expect(email.getByRole('button', { name: 'Send test to Email' })).toBeVisible()
}

async function clearMutes(page) {
    const { body } = await api(page, '/monitor/alerts/mutes')
    for (const mute of body.mutes) await api(page, `/monitor/alerts/mutes/${mute.id}`, { method: 'DELETE' })
}

test.describe.configure({ mode: 'serial' })

let context
let page

test.beforeAll(async ({ browser }) => {
    context = await browser.newContext({ viewport: { width: 1440, height: 900 } })
    page = await context.newPage()
    await signIn(page, ORIGINS.local)
})

test.afterAll(async () => {
    stopLoad(LOAD_HOST)
    await startAgent('ubuntu')
    await context.close()
})

test('outbound channel destinations must be public HTTPS addresses', async ({ browserName: _browserName }, info) => {
    await page.goto(`${ORIGINS.local}/desktop`)
    const webhook = page.getByRole('region', { name: 'Webhook' })
    await webhook.getByRole('button', { name: 'Set up Webhook' }).click()
    const url = webhook.getByRole('textbox', { name: 'Webhook URL' })
    await url.fill('http://127.0.0.1:41806/hook')
    await webhook.getByRole('button', { name: 'Save destination' }).click()
    await expect(webhook.getByRole('alert')).toContainText('Use an HTTPS URL.')
    await url.fill('https://127.0.0.1:41806/hook')
    await webhook.getByRole('button', { name: 'Save destination' }).click()
    await expect(webhook.getByRole('alert')).toContainText('not reachable from NodeStats')
    await shoot(page, info, 'alerts-webhook-local-refused')
    await webhook.getByRole('button', { name: 'Cancel' }).click()
    await expect(webhook.getByText('Not set up')).toBeVisible()
})

test('the rules deliver by email from the server with recovery notices', async ({
    browserName: _browserName,
}, info) => {
    const loaded = page.waitForResponse(
        (response) => response.url().includes('/alerts/settings') && response.request().method() === 'GET',
    )
    await page.goto(`${ORIGINS.local}/desktop`)
    await loaded
    await ensureEmailDestination(page)
    await ensureChecked(page, 'Evaluate host and Prometheus alerts on the NodeStats server')
    await ensureChecked(page, 'Notify on recovery')
    await ensureChecked(page, 'CPU usage')
    await clearMutes(page)
    await expect
        .poll(async () => {
            const { preferences, serverEvaluation } = (await api(page, '/monitor/alerts/settings')).body
            return [serverEvaluation, preferences.recovery, preferences.cpu]
        })
        .toEqual([true, true, true])
    await shoot(page, info, 'alerts-rules-configured')
})

test('a real CPU load on the Ubuntu host opens an incident, mails it and resolves it', async ({
    browserName: _browserName,
}, info) => {
    test.setTimeout(INCIDENT_TIMEOUT_MS * 3)
    const known = await knownMessageIds()
    startLoad(LOAD_HOST, LOAD_CORES)
    await waitForOverview(page, 'the CPU incident of the Ubuntu node fires', (view) => firing(view, LOAD_NODE, 'cpu'))
    const alert = await waitForMail({ known, subject: 'CPU usage alert', text: LOAD_NODE })
    expect(alert.text).toContain(LOAD_NODE)
    await page.goto(`${ORIGINS.local}/user`)
    await page.getByRole('button', { name: /^Notifications/ }).click()
    await expect(page.getByText(LOAD_NODE).first()).toBeVisible()
    await shoot(page, info, 'alerts-cpu-firing-panel')
    stopLoad(LOAD_HOST)
    await waitForOverview(page, 'the CPU incident of the Ubuntu node resolves', (view) =>
        settled(view, LOAD_NODE, 'cpu'),
    )
    const resolved = (await overview(page)).events.find(
        (event) => event.nodeName === LOAD_NODE && event.rule === 'cpu' && event.transition === 'resolved',
    )
    expect(resolved).toBeDefined()
    await waitForMail({ known, subject: resolved.title, text: LOAD_NODE })
    await page.reload()
    await page.getByRole('button', { name: /^Notifications/ }).click()
    await shoot(page, info, 'alerts-cpu-resolved-panel')
})

test('a snooze from the notification panel keeps the next incident out of the mailbox', async ({
    browserName: _browserName,
}, info) => {
    test.setTimeout(INCIDENT_TIMEOUT_MS * 3)
    await page.goto(`${ORIGINS.local}/user`)
    await page.getByRole('button', { name: /^Notifications/ }).click()
    await page.getByRole('button', { name: 'Snooze 1 h' }).click()
    await expect
        .poll(async () => (await api(page, '/monitor/alerts/mutes')).body.mutes.length, { timeout: 15_000 })
        .toBeGreaterThan(0)
    await shoot(page, info, 'alerts-snooze-quick-action')
    const known = await knownMessageIds()
    startLoad(LOAD_HOST, LOAD_CORES)
    await waitForOverview(page, 'the CPU incident opens while snoozed', (view) => firing(view, LOAD_NODE, 'cpu'))
    await waitForOverview(page, 'the snoozed firing is recorded as suppressed', (view) =>
        view.events.some(
            (event) =>
                event.nodeName === LOAD_NODE &&
                event.rule === 'cpu' &&
                event.transition === 'firing' &&
                event.suppressedReason === 'snoozed' &&
                Date.parse(event.at) > Date.now() - INCIDENT_TIMEOUT_MS,
        ),
    )
    const { messages } = await (await fetch(`http://127.0.0.1:41809/api/v1/messages`)).json()
    const mailed = messages.filter(
        (message) =>
            !known.has(message.ID) && message.Subject.includes('CPU usage') && message.Snippet.includes(LOAD_NODE),
    )
    expect(mailed).toHaveLength(0)
    stopLoad(LOAD_HOST)
    await clearMutes(page)
    await page.goto(`${ORIGINS.local}/desktop`)
    await expect(page.getByRole('region', { name: 'Snoozes' })).toBeVisible()
    await shoot(page, info, 'alerts-snooze-cleared')
    await waitForOverview(page, 'the incident settles after the load ends', (view) => settled(view, LOAD_NODE, 'cpu'))
})

test('a missing CPU reading counts as a breach when the rule says so', async ({ browserName: _browserName }, info) => {
    test.setTimeout(INCIDENT_TIMEOUT_MS * 3)
    await page.goto(`${ORIGINS.local}/desktop`)
    await page.getByText('When data is missing').click()
    const cpu = page.getByRole('combobox', { name: 'CPU', exact: true })
    await cpu.click()
    await page.getByRole('option', { name: 'Treat as a breach' }).click()
    await expect(cpu).toContainText('Treat as a breach')
    await shoot(page, info, 'alerts-no-data-selector')
    await page.reload()
    await page.getByText('When data is missing').click()
    await expect(page.getByRole('combobox', { name: 'CPU', exact: true })).toContainText('Treat as a breach')
    await stopAgent('ubuntu')
    await waitForOverview(page, 'the CPU rule fires without data', (view) => firing(view, LOAD_NODE, 'cpu'))
    const event = (await overview(page)).events.find(
        (candidate) => candidate.nodeName === LOAD_NODE && candidate.rule === 'cpu' && candidate.reason === 'no-data',
    )
    expect(event).toBeDefined()
    await shoot(page, info, 'alerts-no-data-firing')
    startAgent('ubuntu')
    await waitForOverview(page, 'the CPU incident resolves once data returns', (view) =>
        settled(view, LOAD_NODE, 'cpu'),
    )
    await page.goto(`${ORIGINS.local}/desktop`)
    await page.goto(`${ORIGINS.local}/desktop`)
    await page.getByText('When data is missing').click()
    const restore = page.getByRole('combobox', { name: 'CPU', exact: true })
    await restore.click()
    await page.getByRole('option', { name: 'Keep the current state' }).click()
    await expect(restore).toContainText('Keep the current state')
})
