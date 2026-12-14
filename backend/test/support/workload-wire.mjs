const HEX_ID = 'a'.repeat(64)
const sha = (digit) => `sha256:${digit.repeat(64)}`
const NETWORK = 'docker/local/-/network/ns-net'
const CONTAINER = 'docker/local/-/container/web'
const SERVICE = 'kubernetes/local/shop/service/web'
const POD = 'kubernetes/local/shop/pod/web-1'

/**
 * Builds a `serviceMap` section as the agent serializes it (`client/src/service_map`): camel case, the extras of the
 * agent next to the fields the server reads, configured edges only and `trafficAccess` unsupported.
 * @param overrides Fields that replace the default report.
 */
export function serviceMapWire(overrides = {}) {
    return {
        tier: 'slow',
        status: 'ok',
        collectedAt: '2026-12-14T01:44:00Z',
        version: 1,
        engines: [
            { engine: 'docker', cluster: 'local', status: 'ok' },
            { engine: 'kubernetes', cluster: 'local', status: 'ok' },
        ],
        trafficAccess: 'unsupported',
        complete: true,
        nodes: [
            {
                id: NETWORK,
                kind: 'network',
                engine: 'docker',
                cluster: 'local',
                namespace: '-',
                name: 'ns-net',
                driver: 'bridge',
                subnets: ['172.18.0.0/16'],
            },
            {
                id: CONTAINER,
                kind: 'container',
                engine: 'docker',
                cluster: 'local',
                namespace: '-',
                name: 'web',
                instances: [HEX_ID],
                addresses: [{ network: 'ns-net', address: '172.18.0.2' }],
                state: 'running',
            },
            {
                id: SERVICE,
                kind: 'service',
                engine: 'kubernetes',
                cluster: 'local',
                namespace: 'shop',
                name: 'web',
                serviceType: 'ClusterIP',
                unresolvedEndpoints: 2,
            },
            {
                id: POD,
                kind: 'pod',
                engine: 'kubernetes',
                cluster: 'local',
                namespace: 'shop',
                name: 'web-1',
                instances: ['6f1d0c52-0b0e-4f55-9e6b-2d8f0c7f9a11'],
                addresses: [{ network: 'local', address: '10.1.0.5' }],
                state: 'Running',
            },
        ],
        edges: [
            {
                id: `${NETWORK}>member>${CONTAINER}`,
                from: NETWORK,
                to: CONTAINER,
                type: 'configured',
                relation: 'member',
            },
            {
                id: `${SERVICE}>serves>${POD}:tcp/8080`,
                from: SERVICE,
                to: POD,
                type: 'configured',
                relation: 'serves',
                protocol: 'tcp',
                port: 8080,
                ready: true,
            },
        ],
        ...overrides,
    }
}

/**
 * Builds a `workloadInventory` section as the agent serializes it (`client/src/workload_inventory`): a list is present
 * exactly when its engine was read, and the container name is the identity of a container.
 * @param overrides Fields that replace the default report.
 */
export function workloadInventoryWire(overrides = {}) {
    return {
        tier: 'slow',
        status: 'ok',
        collectedAt: '2026-12-14T01:44:00Z',
        version: 1,
        engines: { docker: 'available', kubernetes: 'available' },
        complete: true,
        deployments: [
            {
                id: 'kubernetes/local/shop/deployment/web',
                kind: 'deployment',
                cluster: 'local',
                namespace: 'shop',
                name: 'web',
                containers: [{ name: 'app', image: 'ghcr.io/acme/web', tag: '1.4.2', digest: sha('1') }],
            },
        ],
        containers: [
            {
                id: 'docker/local/-/container/ns-sleep',
                engine: 'docker',
                name: 'ns-sleep',
                image: 'docker.io/library/node',
                tag: '22.23.2-alpine',
                digest: sha('9'),
            },
            { id: 'docker/local/-/container/idle', engine: 'docker', name: 'idle', image: sha('b') },
        ],
        ...overrides,
    }
}
