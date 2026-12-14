import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DOCKER } from './config.mjs'
import { mustRun, run } from './process-tools.mjs'

const COMPOSE_PROJECT = 'e2efleet'
const NODE_IMAGE = 'node:22.23.2-alpine'
const LEAK_CHUNK_BYTES = 1024 * 1024
const LEAK_INTERVAL_MS = 10_000
const LEAK_MAX_CHUNKS = 600
const CLEANUP_IMAGE = 'e2e-fleet-cleanup-victim:1'
const CLEANUP_PAYLOAD_BYTES = 4 * 1024 * 1024

const LEAK_SCRIPT = `const held = []
setInterval(() => {
  if (held.length < ${LEAK_MAX_CHUNKS}) held.push(Buffer.alloc(${LEAK_CHUNK_BYTES}, 1))
}, ${LEAK_INTERVAL_MS})`

const API_SCRIPT = `const net = require('node:net')
const http = require('node:http')
setInterval(() => {
  const cache = net.connect(6379, 'cache', () => cache.end('PING\\r\\n'))
  cache.on('error', () => {})
  http.get('http://web/', (response) => response.resume()).on('error', () => {})
}, 1000)
http.createServer((_, response) => response.end('ok')).listen(3000)`

/**
 * The workloads of the Docker test set. All of them carry the bed label so cleanup removes exactly these.
 * The `api` service declares its dependencies the way Compose does, which gives the service map configured edges.
 */
const WORKLOADS = [
    { service: 'cache', image: 'redis:7-alpine', command: ['redis-server', '--save', '', '--appendonly', 'no'] },
    { service: 'web', image: 'nginx:1.30.4-alpine', command: [] },
    {
        service: 'api',
        image: NODE_IMAGE,
        command: ['node', '-e', API_SCRIPT],
        dependsOn: 'cache:service_started:false,web:service_started:false',
    },
    { service: 'leak', image: NODE_IMAGE, command: ['node', '-e', LEAK_SCRIPT], memory: '1g' },
]

/**
 * Name of the container that belongs to a service of the test set.
 *
 * @param {string} service Compose service name.
 * @returns {string} The container name.
 */
export function containerName(service) {
    return `e2e-fleet-${service}`
}

/**
 * Reads one field of the inspected container of a service.
 *
 * @param {string} service Compose service name.
 * @param {string} format Go template applied to the inspect result.
 * @returns {string} The trimmed field value.
 */
function inspectField(service, format) {
    return mustRun('docker', ['inspect', '--format', format, containerName(service)]).trim()
}

/**
 * Full id of the container of a service.
 *
 * @param {string} service Compose service name.
 * @returns {string} The 64 character container id.
 */
export function containerId(service) {
    return inspectField(service, '{{.Id}}')
}

/**
 * Time the container of a service was last started, which changes with every restart.
 *
 * @param {string} service Compose service name.
 * @returns {string} The start timestamp reported by Docker.
 */
export function containerStartedAt(service) {
    return inspectField(service, '{{.State.StartedAt}}')
}

function runWorkload({ service, image, command, dependsOn, memory }) {
    const labels = [
        DOCKER.workloadLabel,
        `com.docker.compose.project=${COMPOSE_PROJECT}`,
        `com.docker.compose.service=${service}`,
        'com.docker.compose.container-number=1',
        ...(dependsOn ? [`com.docker.compose.depends_on=${dependsOn}`] : []),
    ].flatMap((label) => ['--label', label])
    const limit = memory ? ['--memory', memory] : []
    mustRun('docker', [
        'run',
        '-d',
        '--name',
        containerName(service),
        '--network',
        DOCKER.network,
        '--network-alias',
        service,
        ...labels,
        ...limit,
        image,
        ...command,
    ])
}

/** Reference of the image the cleanup flow removes. Nothing else uses it. */
export const CLEANUP_VICTIM_IMAGE = CLEANUP_IMAGE

/**
 * Builds a small labeled image that no container uses, so the cleanup inventory of the host lists it as unused.
 *
 * @returns {void}
 */
export function createCleanupVictim() {
    const context = mkdtempSync(join(tmpdir(), 'e2e-fleet-victim-'))
    try {
        writeFileSync(join(context, 'payload'), Buffer.alloc(CLEANUP_PAYLOAD_BYTES, 7))
        writeFileSync(
            join(context, 'Dockerfile'),
            `FROM scratch\nLABEL ${DOCKER.workloadLabel}\nCOPY payload /payload\n`,
        )
        mustRun('docker', ['build', '--quiet', '-t', CLEANUP_IMAGE, context])
    } finally {
        rmSync(context, { recursive: true, force: true })
    }
}

/**
 * Reports whether the image of the cleanup flow still exists.
 *
 * @returns {boolean} True while the image is in the local image store.
 */
export function cleanupVictimExists() {
    return run('docker', ['image', 'inspect', CLEANUP_IMAGE]).status === 0
}

/**
 * Replaces the container of a service with a new one that runs another image, which is what a deployment of a new
 * image tag does. Without an image the service goes back to the image of the test set.
 *
 * @param {string} service Compose service name.
 * @param {string} [image] Image reference to run instead of the one of the test set.
 * @returns {void}
 */
export function recreateWorkload(service, image) {
    const workload = WORKLOADS.find((entry) => entry.service === service)
    if (!workload) throw new Error(`Unknown workload ${service}`)
    run('docker', ['rm', '-f', containerName(service)])
    runWorkload({ ...workload, image: image ?? workload.image })
}

/**
 * Creates the network and starts the labeled workloads that are not running yet.
 *
 * @param {string[]} [only] Services to start, all of them by default.
 * @returns {void}
 */
export function workloadsUp(only = WORKLOADS.map((workload) => workload.service)) {
    if (run('docker', ['network', 'inspect', DOCKER.network]).status !== 0) {
        mustRun('docker', [
            'network',
            'create',
            '--subnet',
            DOCKER.subnet,
            '--label',
            DOCKER.workloadLabel,
            DOCKER.network,
        ])
    }
    for (const workload of WORKLOADS.filter((entry) => only.includes(entry.service))) {
        const running = run('docker', ['ps', '-q', '--filter', `name=^${containerName(workload.service)}$`]).stdout
        if (running.trim()) continue
        run('docker', ['rm', '-f', containerName(workload.service)])
        runWorkload(workload)
    }
}

/**
 * Removes every labeled workload and the network of the test set.
 *
 * @returns {void}
 */
export function workloadsDown() {
    const ids = run('docker', ['ps', '-aq', '--filter', `label=${DOCKER.workloadLabel}`])
        .stdout.trim()
        .split('\n')
    const existing = ids.filter(Boolean)
    if (existing.length) run('docker', ['rm', '-f', ...existing])
    run('docker', ['network', 'rm', DOCKER.network])
    run('docker', ['rmi', CLEANUP_IMAGE])
}
