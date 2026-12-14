import { test, expect } from '@playwright/test'
import {
    debianJournalStatus,
    disableNetworkPolicy,
    enableNetworkPolicy,
    failedSshLogins,
} from '../../../infrastructure/e2e-fleet/network-flows.mjs'
import { sql } from '../../../infrastructure/e2e-fleet/database.mjs'
import { api, findNode } from './support/api.mjs'
import { ORIGINS } from './support/bed.mjs'
import { shoot } from './support/evidence.mjs'
import { openOverview, openView, panelFrame, shootPanel } from './support/panels.mjs'
import { signIn } from './support/session.mjs'
import { openNode, showFleet } from './support/workspace.mjs'

const MEMBERS = ['mac', 'debian', 'ubuntu', 'windows']
const DASHBOARD_PORT = '41800'
const SECTION_TIMEOUT_MS = 240_000
const EVENT_TIMEOUT_MS = 300_000
const FIRST_REPORT_TIMEOUT_MS = 180_000
const UNREAD_JOURNAL = 'unknown'
const CERTIFICATE_CHECK = 'e2e short lived certificate'
const REMOTE_OWNERS = { debian: /sshd/, ubuntu: /Owner not visible/ }
const OPT_IN_SECTIONS = ['meshVpn', 'authEvents', 'uptimeChecks', 'listeners']
const STALE_SETTLE_TIMEOUT_MS = 90_000
const GATED_SECTIONS = ['meshVpn', 'authEvents', 'listeners']
const WITHDRAW_TIMEOUT_MS = 120_000

test.beforeAll(() => {
    for (const member of MEMBERS) enableNetworkPolicy(member)
})

test.afterAll(() => {
    for (const member of MEMBERS) disableNetworkPolicy(member)
})

async function openHost(page, member) {
    await signIn(page, ORIGINS.local)
    await showFleet(page)
    await openNode(page, `fleet-${member}`)
}

for (const member of MEMBERS) {
    test(`the listening ports of the ${member} agent include the dashboard port`, async ({ page }, info) => {
        test.setTimeout(FIRST_REPORT_TIMEOUT_MS + 60_000)
        await openHost(page, member)
        const frame = await openView(page, 'Listening ports')
        await expect(frame).toContainText('Listeners', { timeout: FIRST_REPORT_TIMEOUT_MS })
        await frame.getByRole('searchbox').fill(DASHBOARD_PORT)
        const row = frame.getByRole('row').filter({ hasText: DASHBOARD_PORT }).first()
        await expect(row).toBeVisible()
        await expect(row).toContainText('TCP')
        await expect(row).toContainText(member === 'mac' ? 'All interfaces' : 'Loopback only')
        if (REMOTE_OWNERS[member]) await expect(row).toContainText(REMOTE_OWNERS[member])
        await shootPanel(frame, info, `network-listening-ports-${member}`)
    })
}

for (const member of MEMBERS) {
    test(`the audit events panel of the ${member} agent names the source it reads`, async ({ page }, info) => {
        test.setTimeout(SECTION_TIMEOUT_MS + 60_000)
        await openHost(page, member)
        const frame = await openView(page, 'Audit events')
        await expect(frame).toContainText('Source:', { timeout: SECTION_TIMEOUT_MS })
        await expect(frame.getByRole('alert')).toHaveCount(0)
        await shootPanel(frame, info, `network-audit-events-${member}`)
    })
}

for (const member of MEMBERS) {
    test(`no opt-in section of the ${member} agent is called stale while its policy allows it`, async ({ page }) => {
        test.setTimeout(FIRST_REPORT_TIMEOUT_MS + STALE_SETTLE_TIMEOUT_MS + 60_000)
        await signIn(page, ORIGINS.local)
        const node = await findNode(page, `fleet-${member}`)
        const sectionsOf = async () => (await api(page, `/monitor/nodes/${node.id}/sections`)).body.sections
        const namesIn = async (state) =>
            (await sectionsOf())
                .filter((section) => OPT_IN_SECTIONS.includes(section.name) && section.state === state)
                .map((section) => section.name)
        await expect.poll(() => namesIn('stale'), { timeout: STALE_SETTLE_TIMEOUT_MS, intervals: [5000] }).toEqual([])
        await expect
            .poll(() => namesIn('current'), { timeout: FIRST_REPORT_TIMEOUT_MS, intervals: [10_000] })
            .toEqual(expect.arrayContaining(OPT_IN_SECTIONS))
        expect(await namesIn('stale')).toEqual([])
    })
}

test('a section that arrives on change is not called stale between two deliveries', async ({ page }) => {
    await openHost(page, 'debian')
    await openOverview(page)
    const frame = panelFrame(page, 'VPN and mesh')
    await expect(frame).toBeVisible({ timeout: SECTION_TIMEOUT_MS })
    await expect(frame).not.toContainText('Stale', { timeout: 3000 })
})

async function failureTotal(frame) {
    let total = 0
    for (const kind of ['Login failed', 'Invalid user']) {
        const row = frame.getByRole('row').filter({ hasText: kind }).first()
        if ((await row.count()) === 0) continue
        const cells = await row.getByRole('cell').allInnerTexts()
        total += Number.parseInt(cells[1].replaceAll(/[^0-9]/g, ''), 10) || 0
    }
    return total
}

test('failed ssh logins on the Debian host show up as failures in the audit events', async ({ page }, info) => {
    test.setTimeout(EVENT_TIMEOUT_MS + 120_000)
    await openHost(page, 'debian')
    const frame = await openView(page, 'Audit events')
    await expect(frame).toContainText('Source:', { timeout: SECTION_TIMEOUT_MS })
    const journal = debianJournalStatus()
    expect(journal, 'the agent reads the journal of the Debian host').not.toBe(UNREAD_JOURNAL)
    const before = await failureTotal(frame)
    await shootPanel(frame, info, 'network-audit-failed-ssh-before')
    const refused = failedSshLogins(3)
    expect(refused).toBe(3)
    await expect(async () => {
        await page.reload()
        await showFleet(page)
        await openNode(page, 'fleet-debian')
        const reopened = await openView(page, 'Audit events')
        await expect(reopened).toContainText('Source:')
        expect(await failureTotal(reopened)).toBeGreaterThanOrEqual(before + 3)
    }).toPass({ timeout: EVENT_TIMEOUT_MS, intervals: [20_000] })
    await shootPanel(panelFrame(page, 'Audit events'), info, 'network-audit-failed-ssh-after')
})

async function deleteUptimeRules(page) {
    const { body } = await api(page, '/monitor/uptime/rules')
    for (const rule of body.rules ?? []) await api(page, `/monitor/uptime/rules/${rule.id}`, { method: 'DELETE' })
}

test('an https check with a short lived certificate is reported down and gets a certificate rule', async ({
    page,
}, info) => {
    test.setTimeout(EVENT_TIMEOUT_MS + 120_000)
    await openHost(page, 'mac')
    await deleteUptimeRules(page)
    await page.reload()
    await showFleet(page)
    await openNode(page, 'fleet-mac')
    await openOverview(page)
    const frame = panelFrame(page, 'Uptime and TLS')
    const check = frame.getByRole('row').filter({ hasText: CERTIFICATE_CHECK })
    await expect(check).toBeVisible({ timeout: SECTION_TIMEOUT_MS })
    await expect(check).toContainText('Down')
    await expect(check).toContainText(/Expires (today|tomorrow|in \d+ days?)/)
    await shootPanel(frame, info, 'uptime-certificate-before-rule')
    const since = sql('select now()')
    await check.getByRole('button', { name: /day certificate rule/ }).click()
    await expect(check.getByText(/Alert 14 d before expiry/)).toBeVisible()
    await shootPanel(frame, info, 'uptime-certificate-rule-created')
    const node = await findNode(page, 'fleet-mac')
    try {
        await expect(async () => {
            const events = sql(
                `select transition from monitor_alert_event where rule_key like 'uptime:%' and node_id = '${node.id}' and transition = 'firing' and occurred_at > '${since}'`,
            )
            expect(events).toContain('firing')
        }).toPass({ timeout: EVENT_TIMEOUT_MS, intervals: [15_000] })
        await shoot(page, info, 'uptime-certificate-alert')
    } finally {
        await deleteUptimeRules(page)
    }
})

async function deleteAuditRules(page) {
    const { body } = await api(page, '/monitor/audit/rules')
    for (const rule of body.rules ?? body ?? [])
        await api(page, `/monitor/audit/rules/${rule.id}`, { method: 'DELETE' })
}

test('a failed login rule created in the audit panel fires after failed ssh logins on the Debian host', async ({
    page,
}, info) => {
    test.setTimeout(EVENT_TIMEOUT_MS + 180_000)
    await openHost(page, 'debian')
    const journal = debianJournalStatus()
    expect(journal, 'the agent reads the journal of the Debian host').not.toBe(UNREAD_JOURNAL)
    await deleteAuditRules(page)
    const frame = await openView(page, 'Audit events')
    await expect(frame).toContainText('Failed login alert rules', { timeout: SECTION_TIMEOUT_MS })
    await frame.getByRole('button', { name: 'Add failed login rule' }).click()
    const form = frame.getByRole('form', { name: 'New failed login rule' })
    await form.getByLabel('Failed events (threshold)').fill('3')
    await form.getByLabel('Window in minutes').fill('5')
    await form.getByLabel('Covers').selectOption({ label: 'This node' })
    await form.getByRole('group', { name: 'Count these events' }).getByLabel('Invalid user').check()
    await shootPanel(frame, info, 'audit-rule-form')
    const since = sql('select now()')
    await form.getByRole('button', { name: 'Create rule' }).click()
    const rules = frame.getByRole('list', { name: 'Failed login rules' })
    await expect(rules).toContainText('Enabled')
    await shootPanel(frame, info, 'audit-rule-created')
    const node = await findNode(page, 'fleet-debian')
    try {
        expect(failedSshLogins(4)).toBe(4)
        await expect(async () => {
            const events = sql(
                `select transition from monitor_alert_event where rule_key like 'auth:%' and node_id = '${node.id}' and transition = 'firing' and occurred_at > '${since}'`,
            )
            expect(events).toContain('firing')
        }).toPass({ timeout: EVENT_TIMEOUT_MS, intervals: [15_000] })
        await shoot(page, info, 'audit-rule-alert')
    } finally {
        await deleteAuditRules(page)
    }
})

test('the opt-in sections of the Debian agent are withdrawn and explained as switched off once its policy revokes them', async ({
    page,
}, info) => {
    test.setTimeout(WITHDRAW_TIMEOUT_MS + FIRST_REPORT_TIMEOUT_MS + 120_000)
    await openHost(page, 'debian')
    const node = await findNode(page, 'fleet-debian')
    const gatedSections = async () =>
        (await api(page, `/monitor/nodes/${node.id}/sections`)).body.sections.filter((section) =>
            GATED_SECTIONS.includes(section.name),
        )
    const namesWhere = async (matches) =>
        (await gatedSections())
            .filter(matches)
            .map((section) => section.name)
            .sort()
    const sortedGated = [...GATED_SECTIONS].sort()
    await expect
        .poll(() => namesWhere((section) => section.state === 'current'), {
            timeout: FIRST_REPORT_TIMEOUT_MS,
            intervals: [10_000],
        })
        .toEqual(sortedGated)
    disableNetworkPolicy('debian')
    await expect
        .poll(
            () =>
                namesWhere(
                    (section) =>
                        section.state === 'denied' &&
                        section.reason === 'capabilityMissing' &&
                        section.payload === undefined,
                ),
            { timeout: WITHDRAW_TIMEOUT_MS, intervals: [5000] },
        )
        .toEqual(sortedGated)
    for (const view of ['Listening ports', 'Audit events']) {
        const frame = await openView(page, view)
        await expect(frame).toContainText('is switched off', { timeout: SECTION_TIMEOUT_MS })
        await expect(frame).not.toContainText('Current')
        await shootPanel(frame, info, `network-withdrawn-${view.toLowerCase().replaceAll(' ', '-')}`)
    }
})
