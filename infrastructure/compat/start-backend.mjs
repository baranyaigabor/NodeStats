import { spawn } from 'node:child_process'
import { closeSync, openSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseArgs } from 'node:util'

const SECRET = 'compat-check-secret-with-more-than-thirty-two-characters'

const { values } = parseArgs({
    options: {
        dir: { type: 'string' },
        port: { type: 'string' },
        database: { type: 'string' },
        'postgres-port': { type: 'string', default: '41110' },
        'redis-port': { type: 'string', default: '41120' },
        'smtp-port': { type: 'string', default: '41140' },
        log: { type: 'string' },
        pid: { type: 'string' },
    },
})

/**
 * Builds the environment of a backend that talks to the local compat services.
 *
 * @returns {NodeJS.ProcessEnv} the environment variables for the backend process
 */
function backendEnvironment() {
    const origin = `http://127.0.0.1:${values.port}`
    return {
        ...process.env,
        APP_URL: origin,
        BETTER_AUTH_URL: origin,
        BACKEND_PORT: values.port,
        BETTER_AUTH_SECRET: SECRET,
        DATABASE_URL: `postgresql://postgres@127.0.0.1:${values['postgres-port']}/${values.database}`,
        CACHE_URL: `redis://127.0.0.1:${values['redis-port']}`,
        RUN_DATABASE_MIGRATIONS: 'true',
        MAIL_PROVIDER: 'smtp',
        MAIL_FROM: 'NodeStats <compat@example.test>',
        SMTP_HOST: '127.0.0.1',
        SMTP_PORT: values['smtp-port'],
        RATE_LIMIT_MAX_REQUESTS: '100000',
        LOG_LEVEL: 'info',
    }
}

const log = openSync(values.log, 'a')
const backend = spawn(process.execPath, ['dist/main.js'], {
    cwd: join(values.dir),
    env: backendEnvironment(),
    detached: true,
    stdio: ['ignore', log, log],
})
backend.unref()
closeSync(log)
writeFileSync(values.pid, String(backend.pid))
console.log(`backend ${backend.pid} on port ${values.port}, log ${values.log}`)
