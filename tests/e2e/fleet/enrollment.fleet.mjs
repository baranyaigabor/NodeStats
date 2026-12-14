import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, expect } from '@playwright/test'
import { reenrollAgent } from '../../../infrastructure/e2e-fleet/agents.mjs'
import { agentBinaryPath, crateVersion } from '../../../infrastructure/e2e-fleet/agent-build.mjs'
import { HOSTS } from '../../../infrastructure/e2e-fleet/config.mjs'
import { sql } from '../../../infrastructure/e2e-fleet/database.mjs'
import { run, startService, stopService } from '../../../infrastructure/e2e-fleet/process-tools.mjs'
import { api, findNode } from './support/api.mjs'
import { ORIGINS } from './support/bed.mjs'
import { generateInstallCommand, revokeInstallCommand } from './support/enrollment.mjs'
import { shoot } from './support/evidence.mjs'
import { signIn } from './support/session.mjs'
import { returnToWorkspace, showFleet } from './support/workspace.mjs'

const REFUSAL = /invalid, expired or already used/
const PROBE_SERVICE = 'probe-agent'
const PROBE_PREFIX = 'e2e/probe-'
const REPORT_TIMEOUT_MS = 60_000
const RATE_LIMIT_PATTERN = /limiting enrollment attempts/
const RATE_LIMIT_PAUSE_MS = 15_000
const RATE_LIMIT_RETRIES = 6
const probeDirectories = []

test.afterEach(async ({ page }) => {
    await stopService(PROBE_SERVICE)
    for (const directory of probeDirectories.splice(0)) rmSync(directory, { recursive: true, force: true })
    for (const id of sql(`select id from monitor_node where workload like '${PROBE_PREFIX}%'`)
        .split('\n')
        .filter(Boolean)) {
        await api(page, `/monitor/nodes/${id}`, { method: 'DELETE' })
    }
})

function agentBinary() {
    return agentBinaryPath(HOSTS.mac.platform, crateVersion())
}

function probeDirectory() {
    const directory = mkdtempSync(join(tmpdir(), 'e2e-fleet-enroll-'))
    probeDirectories.push(directory)
    return directory
}

function enroll(command, directory) {
    return run(agentBinary(), [
        'enroll',
        '--token',
        command.token,
        '--server',
        command.server,
        '--name',
        command.name,
        '--state-dir',
        directory,
    ])
}

async function enrollRefused(command, directory) {
    let result = enroll(command, directory)
    for (
        let attempt = 0;
        attempt < RATE_LIMIT_RETRIES && RATE_LIMIT_PATTERN.test(result.stderr + result.stdout);
        attempt += 1
    ) {
        await new Promise((resume) => setTimeout(resume, RATE_LIMIT_PAUSE_MS))
        result = enroll(command, directory)
    }
    return result
}

function reportAsWorkload(directory, workload, command) {
    const enrollment = command ? { NODESTATS_ENROLL_TOKEN: command.token, NODESTATS_SERVER: command.server } : {}
    startService(PROBE_SERVICE, agentBinary(), ['run', '--workload', workload, '--name', workload], {
        env: { NODESTATS_STATE_DIR: directory, ...enrollment },
    })
}

function identityDigest(directory) {
    return createHash('sha256')
        .update(readFileSync(join(directory, 'identity.json')))
        .digest('hex')
}

function workloadNode(workload) {
    const [id, lastSeen] = sql(
        `select id, extract(epoch from last_seen) from monitor_node where workload = '${workload}'`,
    ).split('|')
    return id ? { id, lastSeen: Number(lastSeen) } : undefined
}

async function installCommand(page, info, suffix) {
    await signIn(page, ORIGINS.local)
    await showFleet(page)
    return generateInstallCommand(page, ORIGINS.local, { tab: 'macos', label: `probe-${suffix}-${info.project.name}` })
}

test('a token enrolls once, the next run keeps the identity and the used token is refused', async ({ page }, info) => {
    test.setTimeout(REPORT_TIMEOUT_MS * 3)
    const command = await installCommand(page, info, 'identity')
    await shoot(page, info, 'enrollment-install-command')
    const workload = `${PROBE_PREFIX}${info.project.name}`
    const directory = probeDirectory()
    reportAsWorkload(directory, workload, command)
    await expect.poll(() => workloadNode(workload)?.id, { timeout: REPORT_TIMEOUT_MS }).toBeTruthy()
    const first = workloadNode(workload)
    await stopService(PROBE_SERVICE)
    const digest = identityDigest(directory)
    reportAsWorkload(directory, workload)
    await expect
        .poll(() => workloadNode(workload)?.lastSeen ?? 0, { timeout: REPORT_TIMEOUT_MS })
        .toBeGreaterThan(first.lastSeen)
    expect(workloadNode(workload).id).toBe(first.id)
    expect(identityDigest(directory)).toBe(digest)
    await stopService(PROBE_SERVICE)
    const reused = await enrollRefused(command, probeDirectory())
    expect(reused.status).not.toBe(0)
    expect(reused.stderr + reused.stdout).toMatch(REFUSAL)
    expect(sql(`select count(*) from monitor_node where workload = '${workload}'`)).toBe('1')
})

test('an expired token is refused and creates no node', async ({ page }, info) => {
    const command = await installCommand(page, info, 'expired')
    sql(`update monitor_enrollment set expires_at = now() - interval '1 minute' where label = '${command.name}'`)
    const directory = probeDirectory()
    const result = await enrollRefused(command, directory)
    expect(result.status).not.toBe(0)
    expect(result.stderr + result.stdout).toMatch(REFUSAL)
    expect(existsSync(join(directory, 'identity.json'))).toBe(false)
    await page.goto(`${ORIGINS.local}/downloads`)
    await shoot(page, info, 'enrollment-expired-token')
})

test('a revoked token is refused and creates no node', async ({ page }, info) => {
    const command = await installCommand(page, info, 'revoked')
    await revokeInstallCommand(page, 'macos')
    await shoot(page, info, 'enrollment-revoked-token')
    const directory = probeDirectory()
    const result = await enrollRefused(command, directory)
    expect(result.status).not.toBe(0)
    expect(result.stderr + result.stdout).toMatch(REFUSAL)
    expect(existsSync(join(directory, 'identity.json'))).toBe(false)
})

test.describe('re-enrolling a host that is already in the fleet', () => {
    test.skip(({ browserName }) => browserName !== 'chromium', 'The Mac agent is re-enrolled once, through Chromium')

    test('keeps its node and replaces the credential of the old agent', async ({ page }, info) => {
        test.setTimeout(REPORT_TIMEOUT_MS * 3)
        await signIn(page, ORIGINS.local)
        await showFleet(page)
        const before = await findNode(page, 'fleet-mac')
        const command = await generateInstallCommand(page, ORIGINS.local, { tab: 'macos', label: 'fleet-mac' })
        await reenrollAgent('mac', command)
        await expect(() => returnToWorkspace(page, ORIGINS.local)).toPass({ timeout: REPORT_TIMEOUT_MS })
        const after = await findNode(page, 'fleet-mac')
        expect(after.id).toBe(before.id)
        const { body } = await api(page, '/monitor/tree')
        expect(body.nodes.filter((node) => node.name === 'fleet-mac')).toHaveLength(1)
        await shoot(page, info, 'enrollment-reenrolled-host')
    })
})
