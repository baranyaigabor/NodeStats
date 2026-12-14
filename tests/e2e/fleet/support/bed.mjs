import { readFileSync } from 'node:fs'
import { PORTS, statePath } from '../../../../infrastructure/e2e-fleet/config.mjs'

/** Dashboard origins the test browser opens, one per address a fleet host can reach the bed on. */
export const ORIGINS = {
    local: `http://127.0.0.1:${PORTS.proxy}`,
    lan: `http://192.168.68.1:${PORTS.proxy}`,
    ubuntu: `http://10.1.3.28:${PORTS.proxy}`,
}

/**
 * Reads the credentials of the throw-away account the bed created.
 *
 * @returns {{ email: string, password: string, name: string }} The stored credentials.
 */
export function readAccount() {
    return JSON.parse(readFileSync(statePath('account.json'), 'utf8'))
}

/**
 * Reads the recorded enrollment of a fleet member.
 *
 * @param {string} member Fleet member name, such as `debian`.
 * @returns {{ token: string, server: string, name: string, lines: string[] }} The recorded install command data.
 */
export function readEnrollment(member) {
    return JSON.parse(readFileSync(statePath('enrollments', `${member}.json`), 'utf8'))
}
