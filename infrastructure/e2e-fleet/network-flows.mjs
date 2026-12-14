import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { writeAgentConfig } from './agent-control.mjs'
import { HOSTS, PORTS } from './config.mjs'
import { sql } from './database.mjs'
import { run } from './process-tools.mjs'

const INVALID_USER = 'e2e-fleet-nouser'
const WRONG_PASSWORD = 'e2e-fleet-wrong-password'
const SSH_CONNECT_TIMEOUT_SECONDS = '8'

/** The opt-in switches that make an agent report its network inventory, VPN peers, audit events and traffic summary. */
export const NETWORK_POLICY = [
    'allow_network_inventory = true',
    'allow_vpn_inventory = true',
    'allow_audit_events = true',
    'allow_traffic_summary = true',
]

/**
 * Renders one uptime check of an agent configuration.
 *
 * @param {{ name: string, kind: 'http' | 'tcp', target: string, intervalSeconds?: number }} check The check.
 * @returns {string[]} The TOML lines of the check.
 */
export function uptimeCheck({ name, kind, target, intervalSeconds = 10 }) {
    return [
        '[[uptime.check]]',
        `name = "${name}"`,
        `kind = "${kind}"`,
        `target = "${target}"`,
        `interval_s = ${intervalSeconds}`,
        'timeout_s = 5',
        'failure_threshold = 1',
        'allow_private = true',
    ]
}

/**
 * The checks of the fleet: a TCP check of the dashboard port on every member, which the reverse tunnel keeps
 * reachable on the loopback of remote hosts, and the HTTPS probe with the short lived certificate on this Mac.
 *
 * @param {string} member Fleet member name.
 * @returns {string[]} The TOML lines of the checks of that member.
 */
export function fleetUptimeChecks(member) {
    const dashboard = uptimeCheck({ name: 'e2e dashboard port', kind: 'tcp', target: `127.0.0.1:${PORTS.proxy}` })
    if (member !== 'mac') return dashboard
    return [
        ...dashboard,
        '',
        ...uptimeCheck({
            name: 'e2e short lived certificate',
            kind: 'http',
            target: `https://127.0.0.1:${PORTS.tlsProbe}/`,
        }),
    ]
}

/**
 * Switches the network inventory, VPN inventory, audit events and traffic summary on and configures the uptime
 * checks of a member. The agent reloads the file within seconds.
 *
 * @param {string} member Fleet member name.
 * @returns {void}
 */
export function enableNetworkPolicy(member) {
    writeAgentConfig(member, [...NETWORK_POLICY, '', ...fleetUptimeChecks(member)].join('\n'))
}

/**
 * Removes the configuration the network flows wrote, which switches the opt-in readings and the checks off again.
 *
 * @param {string} member Fleet member name.
 * @returns {void}
 */
export function disableNetworkPolicy(member) {
    writeAgentConfig(member, null)
}

/**
 * Makes failed ssh logins against the Debian host from this Mac: attempts as an account that does not exist, with a
 * password that is wrong. The host logs each one as a failed authentication, which the audit events section counts.
 *
 * @param {number} [attempts] Number of attempts.
 * @returns {number} How many attempts the host answered with a refusal.
 */
export function failedSshLogins(attempts = 3) {
    const directory = mkdtempSync(join(tmpdir(), 'e2e-fleet-askpass-'))
    const askpass = join(directory, 'askpass.sh')
    writeFileSync(askpass, `#!/bin/sh\necho ${WRONG_PASSWORD}\n`)
    chmodSync(askpass, 0o700)
    const address = HOSTS.debian.ssh.split('@')[1]
    let refused = 0
    try {
        for (let attempt = 0; attempt < attempts; attempt += 1) {
            const result = run(
                'ssh',
                [
                    '-o',
                    'PubkeyAuthentication=no',
                    '-o',
                    'PreferredAuthentications=password,keyboard-interactive',
                    '-o',
                    'NumberOfPasswordPrompts=1',
                    '-o',
                    `ConnectTimeout=${SSH_CONNECT_TIMEOUT_SECONDS}`,
                    '-o',
                    'StrictHostKeyChecking=accept-new',
                    `${INVALID_USER}@${address}`,
                    'true',
                ],
                { env: { ...process.env, SSH_ASKPASS: askpass, SSH_ASKPASS_REQUIRE: 'force', DISPLAY: 'e2e' } },
            )
            if (result.status !== 0) refused += 1
        }
    } finally {
        rmSync(directory, { recursive: true, force: true })
    }
    return refused
}

/**
 * Reads how the audit events section of the Debian agent says it reads the systemd journal, as the dashboard stored
 * it. A journal that is `unknown` was never read, so the section has no events and no cursor to resume from.
 *
 * @returns {string} The journal status of the last delivery, or an empty string when none was delivered.
 */
export function debianJournalStatus() {
    return sql(
        `select coalesce(s.payload->'sourceStatus'->>'journal', '') from monitor_node_section s join monitor_node n on n.id = s.node_id where n.name = 'fleet-debian' and s.name = 'authEvents'`,
    )
}
