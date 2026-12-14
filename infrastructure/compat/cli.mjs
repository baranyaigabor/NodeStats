import { readFileSync, writeFileSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { createSession, sessionWithCookie } from './session.mjs'

const USAGE = `Usage:
  node cli.mjs login   --base URL --spool DIR --email ADDRESS --cookie-file FILE
  node cli.mjs request --base URL --email ADDRESS --cookie-file FILE METHOD PATH [JSON_BODY]
  node cli.mjs approve --base URL --email ADDRESS --cookie-file FILE CODE`

const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
        base: { type: 'string' },
        spool: { type: 'string' },
        email: { type: 'string' },
        'cookie-file': { type: 'string' },
    },
})
const [command, ...rest] = positionals

/**
 * Prints a response as its status line followed by the body.
 *
 * @param {Response} response the response to print
 */
async function print(response) {
    console.log(response.status)
    console.log(await response.text())
}

/**
 * Loads the session a former `login` stored.
 *
 * @returns {import('./session.mjs').Session} the stored session
 */
function storedSession() {
    return sessionWithCookie(values.base, values.email, readFileSync(values['cookie-file'], 'utf8'))
}

if (command === 'login') {
    const session = await createSession({ base: values.base, spoolDirectory: values.spool, email: values.email })
    writeFileSync(values['cookie-file'], session.cookie, { mode: 0o600 })
    console.log('signed in', values.email)
} else if (command === 'request') {
    const [method, path, body] = rest
    await print(await storedSession().request(path, { method, ...(body ? { body: JSON.parse(body) } : {}) }))
} else if (command === 'approve') {
    const [code] = rest
    await print(await storedSession().request('/api/monitor/pair/approve', { method: 'POST', body: { code } }))
} else {
    console.error(USAGE)
    process.exitCode = 2
}
