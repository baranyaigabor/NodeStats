import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { PORTS, TEST_ACCOUNT, localOrigin, statePath } from './config.mjs'
import { mustRun } from './process-tools.mjs'

const POSTGRES_BIN = process.env.PG_BIN ?? '/opt/homebrew/opt/postgresql@16/bin'
const ACCOUNT_FILE = statePath('account.json')
const PASSWORD_BYTES = 18

function sql(statement) {
    return mustRun(join(POSTGRES_BIN, 'psql'), [
        '-h',
        '127.0.0.1',
        '-p',
        String(PORTS.postgres),
        '-U',
        'starter',
        '-d',
        'nodestats_e2e',
        '-tAc',
        statement,
    ]).trim()
}

/**
 * Reads the credentials of the throw-away account created by `createAccount`.
 *
 * @returns {{ email: string, password: string, name: string }} The stored credentials.
 */
export function readAccount() {
    return JSON.parse(readFileSync(ACCOUNT_FILE, 'utf8'))
}

/**
 * Creates the throw-away account. Sign-up goes through the real endpoint, the mail verification is marked as done in the
 * bed database; the two factor sign-in code is read from the bed mailbox.
 *
 * @returns {Promise<{ email: string, password: string, name: string }>} The credentials of the account.
 */
export async function createAccount() {
    if (existsSync(ACCOUNT_FILE)) return readAccount()
    const account = { ...TEST_ACCOUNT, password: `Pw-${randomBytes(PASSWORD_BYTES).toString('base64url')}` }
    const response = await fetch(`http://127.0.0.1:${PORTS.proxy}/api/auth/sign-up/email`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: localOrigin() },
        body: JSON.stringify(account),
    })
    if (!response.ok) throw new Error(`Sign-up failed with ${response.status}: ${await response.text()}`)
    sql(`update "user" set email_verified = true where email = '${account.email}'`)
    mkdirSync(dirname(ACCOUNT_FILE), { recursive: true })
    writeFileSync(ACCOUNT_FILE, JSON.stringify(account), { mode: 0o600 })
    return account
}

/**
 * Deletes the throw-away account and everything that belongs to it.
 *
 * @returns {void}
 */
export function deleteAccount() {
    if (!existsSync(ACCOUNT_FILE)) return
    const { email } = readAccount()
    sql(`delete from "user" where email = '${email}'`)
    rmSync(ACCOUNT_FILE, { force: true })
}
