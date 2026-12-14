import { cpSync, existsSync, mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { DOCKER, PORTS, PUBLIC_ORIGINS, REPOSITORY_ROOT, STATE_DIRECTORY, localOrigin, statePath } from './config.mjs'
import { mustRun, run, startService, stopService, waitFor } from './process-tools.mjs'

const POSTGRES_BIN = process.env.PG_BIN ?? '/opt/homebrew/opt/postgresql@16/bin'
const DATABASE_NAME = 'nodestats_e2e'
const DATABASE_USER = 'starter'
const APP_ID = 'e2e-fleet'
const BETTER_AUTH_SECRET = 'e2e-fleet-secret-0123456789abcdef0123456789'
const HEALTH_TIMEOUT_MS = 90_000
const REDIS_IMAGE = 'redis:7-alpine'
const MAILPIT_IMAGE = 'axllent/mailpit:v1.29.2'
const SERVICES = ['proxy', 'frontend', 'backend', 'feed', 'webhook', 'tls-probe']

/**
 * Connection string of the bed database.
 *
 * @returns {string} The Postgres URL on the bed port.
 */
export function databaseUrl() {
    return `postgres://${DATABASE_USER}@127.0.0.1:${PORTS.postgres}/${DATABASE_NAME}`
}

function postgres(binary, args, options) {
    return mustRun(join(POSTGRES_BIN, binary), args, options)
}

function startPostgres() {
    const data = statePath('pg', 'data')
    if (!existsSync(data)) {
        mkdirSync(statePath('pg'), { recursive: true })
        postgres('initdb', ['-D', data, '-U', DATABASE_USER, '--auth=trust'])
    }
    if (run(join(POSTGRES_BIN, 'pg_ctl'), ['-D', data, 'status']).status !== 0) {
        const options = `-p ${PORTS.postgres} -c listen_addresses=127.0.0.1 -c unix_socket_directories=${statePath('pg')} -c fsync=off -c max_connections=100`
        postgres('pg_ctl', ['-D', data, '-o', options, '-l', statePath('logs', 'postgres.log'), '-w', 'start'])
    }
    const exists = postgres('psql', [
        '-h',
        '127.0.0.1',
        '-p',
        String(PORTS.postgres),
        '-U',
        DATABASE_USER,
        '-d',
        'postgres',
        '-tAc',
        `select 1 from pg_database where datname='${DATABASE_NAME}'`,
    ]).trim()
    if (exists !== '1') {
        postgres('createdb', ['-h', '127.0.0.1', '-p', String(PORTS.postgres), '-U', DATABASE_USER, DATABASE_NAME])
    }
}

function stopPostgres() {
    const data = statePath('pg', 'data')
    if (existsSync(data)) run(join(POSTGRES_BIN, 'pg_ctl'), ['-D', data, '-m', 'fast', 'stop'])
}

function startRedis() {
    const running = run('docker', ['ps', '-q', '--filter', `name=^${DOCKER.redis}$`]).stdout.trim()
    if (running) return
    run('docker', ['rm', '-f', DOCKER.redis])
    mustRun('docker', [
        'run',
        '-d',
        '--name',
        DOCKER.redis,
        '-p',
        `127.0.0.1:${PORTS.redis}:6379`,
        REDIS_IMAGE,
        'redis-server',
        '--save',
        '',
        '--appendonly',
        'no',
    ])
}

function startMailpit() {
    const running = run('docker', ['ps', '-q', '--filter', `name=^${DOCKER.mailpit}$`]).stdout.trim()
    if (running) return
    run('docker', ['rm', '-f', DOCKER.mailpit])
    mustRun('docker', [
        'run',
        '-d',
        '--name',
        DOCKER.mailpit,
        '-p',
        `127.0.0.1:${PORTS.mailHttp}:8025`,
        '-p',
        `127.0.0.1:${PORTS.mailSmtp}:1025`,
        MAILPIT_IMAGE,
    ])
}

function stopContainers() {
    run('docker', ['rm', '-f', DOCKER.redis, DOCKER.mailpit])
}

/**
 * Environment of the backend process. Besides the public origin of the proxy it trusts the LAN origins the test hosts
 * open the dashboard on, so the install command of each host carries an address that host can reach.
 *
 * @returns {NodeJS.ProcessEnv} The environment variables.
 */
export function backendEnvironment() {
    return {
        NODE_ENV: 'development',
        APP_ID,
        BACKEND_PORT: String(PORTS.backend),
        DATABASE_URL: databaseUrl(),
        CACHE_URL: `redis://127.0.0.1:${PORTS.redis}`,
        BETTER_AUTH_SECRET,
        BETTER_AUTH_URL: localOrigin(),
        APP_URL: localOrigin(),
        TRUSTED_ORIGINS: PUBLIC_ORIGINS.join(','),
        LOG_LEVEL: 'info',
        RATE_LIMIT_MAX_REQUESTS: '100000',
        NODESTATS_ANOMALY_SAMPLE_SECONDS: '30',
        NODESTATS_ANOMALY_RETENTION_HOURS: '6',
        NODESTATS_ANOMALY_SUBJECTS_PER_NODE: '256',
        MAIL_PROVIDER: 'smtp',
        MAIL_FROM: 'NodeStats E2E <noreply@example.test>',
        SMTP_HOST: '127.0.0.1',
        SMTP_PORT: String(PORTS.mailSmtp),
    }
}

function buildBackend() {
    const built = existsSync(join(REPOSITORY_ROOT, 'backend', 'dist', 'main.js'))
    if (!(process.env.E2E_FLEET_SKIP_BUILD && built)) {
        mustRun('pnpm', ['build:shared'], { cwd: REPOSITORY_ROOT })
        mustRun('pnpm', ['--filter', '@fullstack-starter/backend', 'build'], { cwd: REPOSITORY_ROOT })
    }
    mustRun('node', ['dist/database/migrate.js'], {
        cwd: join(REPOSITORY_ROOT, 'backend'),
        env: { ...process.env, ...backendEnvironment() },
    })
}

function buildFrontend() {
    if (process.env.E2E_FLEET_SKIP_BUILD && existsSync(join(REPOSITORY_ROOT, 'frontend', '.next', 'BUILD_ID'))) return
    mustRun('pnpm', ['--filter', '@fullstack-starter/frontend', 'exec', 'next', 'build'], {
        cwd: REPOSITORY_ROOT,
        env: {
            ...process.env,
            APP_ID,
            BACKEND_INTERNAL_URL: `http://127.0.0.1:${PORTS.backend}`,
            APP_URL: localOrigin(),
        },
    })
}

function standaloneDirectory() {
    return join(REPOSITORY_ROOT, 'frontend', '.next', 'standalone', 'frontend')
}

function prepareStandaloneFrontend() {
    const target = standaloneDirectory()
    cpSync(join(REPOSITORY_ROOT, 'frontend', '.next', 'static'), join(target, '.next', 'static'), { recursive: true })
    cpSync(join(REPOSITORY_ROOT, 'frontend', 'public'), join(target, 'public'), { recursive: true })
}

async function reachable(url) {
    const response = await fetch(url)
    return response.ok
}

/**
 * Brings the whole stack up: Postgres, Redis, backend, frontend, the reverse proxy and the helper servers.
 * Services that already run are left alone, so the call also repairs a stack of which a service died. With
 * `E2E_FLEET_SKIP_BUILD` set, existing builds are reused.
 *
 * @returns {Promise<void>} Resolves when the dashboard answers through the proxy.
 */
export async function stackUp() {
    mkdirSync(statePath('logs'), { recursive: true })
    startPostgres()
    startRedis()
    startMailpit()
    buildBackend()
    buildFrontend()
    const here = (file) => join(REPOSITORY_ROOT, 'infrastructure', 'e2e-fleet', file)
    startService('backend', 'node', ['dist/main.js'], {
        cwd: join(REPOSITORY_ROOT, 'backend'),
        env: backendEnvironment(),
    })
    await waitFor(() => reachable(`http://127.0.0.1:${PORTS.backend}/api/health`), {
        timeoutMs: HEALTH_TIMEOUT_MS,
        label: 'the backend health check',
    })
    prepareStandaloneFrontend()
    startService('frontend', 'node', ['server.js'], {
        cwd: standaloneDirectory(),
        env: {
            PORT: String(PORTS.frontend),
            HOSTNAME: '127.0.0.1',
            BACKEND_INTERNAL_URL: `http://127.0.0.1:${PORTS.backend}`,
            APP_URL: localOrigin(),
            NODE_ENV: 'production',
        },
    })
    startService('proxy', 'node', [here('proxy.mjs')])
    startService('feed', 'node', [here('feed-server.mjs')])
    startService('webhook', 'node', [here('webhook-sink.mjs')])
    startService('tls-probe', 'node', [here('tls-probe.mjs')])
    await waitFor(() => reachable(`${localOrigin()}/api/health`), {
        timeoutMs: HEALTH_TIMEOUT_MS,
        label: 'the proxy health check',
    })
    await waitFor(() => reachable(`${localOrigin()}/`), { timeoutMs: HEALTH_TIMEOUT_MS, label: 'the dashboard' })
}

/**
 * Stops every service of the bed and optionally deletes everything it wrote.
 *
 * @param {{ purge?: boolean }} [options] `purge` removes the whole state directory including the database.
 * @returns {Promise<void>} Resolves when everything is stopped.
 */
export async function stackDown({ purge = false } = {}) {
    for (const name of SERVICES) await stopService(name)
    stopContainers()
    stopPostgres()
    if (purge) rmSync(STATE_DIRECTORY, { recursive: true, force: true })
}
