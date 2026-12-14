import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/** Root of the repository the bed is started from. */
export const REPOSITORY_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')

/** Everything the bed writes lives here. The directory is created on demand and removed by `down --purge`. */
export const STATE_DIRECTORY = process.env.E2E_FLEET_HOME ?? join(homedir(), '.cache', 'nodestats-e2e-fleet')

/** Cargo target directory of the bed, kept apart from every other worker. */
export const CARGO_TARGET_DIRECTORY =
    process.env.CARGO_TARGET_DIR ?? join(homedir(), '.cache', 'nodestats-targets', 'enroll-update')

/** The only port range the bed may use. */
export const PORT_RANGE = { first: 41800, last: 41899 }

/** Ports of every service of the bed. */
export const PORTS = {
    proxy: 41800,
    backend: 41801,
    frontend: 41802,
    postgres: 41803,
    redis: 41804,
    feed: 41805,
    webhook: 41806,
    tlsProbe: 41807,
    httpProbe: 41808,
    mailHttp: 41809,
    mailSmtp: 41810,
}

/** Names of the containers and the network the bed creates in Docker. */
export const DOCKER = {
    redis: 'e2e-fleet-redis',
    mailpit: 'e2e-fleet-mailpit',
    network: 'e2e-fleet-net',
    subnet: '10.247.41.0/28',
    workloadLabel: 'e2e-fleet=workload',
}

/** Test hosts the agents run on. Remote hosts reach the bed through ssh reverse tunnels onto their own loopback. */
export const HOSTS = {
    mac: { platform: 'macos-arm64' },
    debian: { platform: 'linux-arm64', ssh: 'root@192.168.68.251', directory: '/tmp/enroll-update' },
    ubuntu: { platform: 'linux-x64', ssh: 'boss@10.1.3.23', directory: '/tmp/enroll-update' },
    windows: { platform: 'windows-x64', ssh: 'baran@192.168.68.250', directory: 'C:\\Users\\baran\\np\\enroll-update' },
}

/** Address the browser and the Mac agent use. The LAN address is also accepted as a trusted origin. */
export const PUBLIC_ORIGINS = ['http://127.0.0.1', 'http://192.168.68.1', 'http://10.1.3.28'].map(
    (origin) => `${origin}:${PORTS.proxy}`,
)

/** Account of the throw-away user. The password never leaves the state directory of the bed. */
export const TEST_ACCOUNT = { email: 'e2e-fleet@example.test', name: 'E2E Fleet' }

/**
 * Builds a path inside the state directory.
 *
 * @param {...string} segments Path segments below the state directory.
 * @returns {string} The absolute path.
 */
export function statePath(...segments) {
    return join(STATE_DIRECTORY, ...segments)
}

/**
 * Builds the base URL of the proxy as seen from the Mac.
 *
 * @returns {string} The local origin of the bed.
 */
export function localOrigin() {
    return `http://127.0.0.1:${PORTS.proxy}`
}
