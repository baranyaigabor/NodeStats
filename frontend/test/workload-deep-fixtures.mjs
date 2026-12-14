const NOW_ISO = '2026-12-14T12:00:00.000Z'
const minutesAgo = (minutes) => new Date(Date.parse(NOW_ISO) - minutes * 60_000).toISOString()

export const FIXTURE_NOW = Date.parse(NOW_ISO)

export const workloadDeepPayload = {
    version: 1,
    engines: { docker: 'available', kubernetes: 'available' },
    complete: true,
    containers: [
        {
            id: 'kubernetes/prod/shop/pod/api-7d9/api',
            engine: 'kubernetes',
            namespace: 'shop',
            name: 'api-7d9/api',
            instance: 'uid-api-1',
            state: 'waiting',
            restartCount: 12,
            startedAt: minutesAgo(90),
            waiting: { reason: 'CrashLoopBackOff', message: 'back-off 5m0s restarting failed container' },
            lastExit: { code: 137, reason: 'OOMKilled', oomKilled: true, signal: 9, finishedAt: minutesAgo(3) },
        },
        {
            id: 'kubernetes/prod/shop/pod/worker-5b4/worker',
            engine: 'kubernetes',
            namespace: 'shop',
            name: 'worker-5b4/worker',
            instance: 'uid-worker-1',
            state: 'waiting',
            restartCount: 4,
            startedAt: minutesAgo(40),
            waiting: { reason: 'CrashLoopBackOff' },
            lastExit: { code: 1, reason: 'Error', oomKilled: false, finishedAt: minutesAgo(2) },
        },
        {
            id: 'kubernetes/prod/shop/pod/web-1c2/web',
            engine: 'kubernetes',
            namespace: 'shop',
            name: 'web-1c2/web',
            instance: 'uid-web-1',
            state: 'waiting',
            restartCount: 0,
            waiting: { reason: 'ImagePullBackOff', message: 'Back-off pulling image "web:9"' },
        },
        {
            id: 'kubernetes/prod/shop/pod/cache-9aa/cache',
            engine: 'kubernetes',
            namespace: 'shop',
            name: 'cache-9aa/cache',
            instance: 'uid-cache-1',
            state: 'running',
            restartCount: 2,
            startedAt: minutesAgo(20),
            lastExit: { code: 137, reason: 'OOMKilled', oomKilled: true, finishedAt: minutesAgo(25) },
        },
        {
            id: 'docker/local/_/container/redis',
            engine: 'docker',
            name: 'redis',
            instance: 'c0ffee000001',
            state: 'running',
            restartCount: 0,
            startedAt: minutesAgo(600),
        },
        {
            id: 'docker/local/_/container/redis',
            engine: 'docker',
            name: 'redis',
            instance: 'c0ffee000002',
            state: 'running',
            restartCount: 0,
            startedAt: minutesAgo(5),
        },
        {
            id: 'docker/local/_/container/migrate',
            engine: 'docker',
            name: 'migrate',
            instance: 'c0ffee000003',
            state: 'exited',
            restartCount: 0,
            lastExit: { code: 0, reason: 'Completed', oomKilled: false, finishedAt: minutesAgo(50) },
        },
    ],
    claims: [
        {
            id: 'kubernetes/prod/shop/pvc/data-api',
            namespace: 'shop',
            name: 'data-api',
            phase: 'Bound',
            mounted: true,
            storageClass: 'fast',
            requestedBytes: 10_737_418_240,
            provisionedBytes: 10_737_418_240,
            usage: {
                state: 'measured',
                usedBytes: 9_663_676_416,
                capacityBytes: 10_737_418_240,
                availableBytes: 1_073_741_824,
                percent: 90,
            },
        },
        {
            id: 'kubernetes/prod/shop/pvc/data-cold',
            namespace: 'shop',
            name: 'data-cold',
            phase: 'Bound',
            mounted: false,
            storageClass: 'cold',
            requestedBytes: 107_374_182_400,
            usage: { state: 'notMounted' },
        },
        {
            id: 'kubernetes/prod/shop/pvc/data-new',
            namespace: 'shop',
            name: 'data-new',
            phase: 'Pending',
            mounted: true,
            requestedBytes: 5_368_709_120,
            usage: { state: 'unavailable' },
        },
        {
            id: 'kubernetes/prod/other/pvc/elsewhere',
            namespace: 'other',
            name: 'elsewhere',
            phase: 'Bound',
            mounted: true,
            usage: { state: 'measured', usedBytes: 1, capacityBytes: 100, availableBytes: 99, percent: 1 },
        },
    ],
}

export const imageFreshnessPayload = {
    version: 1,
    enabled: true,
    intervalSeconds: 21_600,
    complete: true,
    images: [
        {
            reference: 'docker.io/library/redis:7',
            state: 'current',
            checkedAt: minutesAgo(30),
            runningDigests: ['sha256:aa'],
            registryDigest: 'sha256:aa',
            workloads: 1,
        },
        { reference: 'registry.example.com/shop/api:1.4', state: 'outdated', checkedAt: minutesAgo(30), workloads: 2 },
        {
            reference: 'registry.example.com/shop/web:9',
            state: 'unknown',
            reason: 'authRequired',
            checkedAt: minutesAgo(30),
        },
        { reference: 'docker.io/library/nginx:latest', state: 'unknown', reason: 'registryUnreachable' },
    ],
}

export const workloadInventoryPayload = {
    complete: true,
    deployments: [
        {
            cluster: 'prod',
            namespace: 'shop',
            name: 'api',
            containers: [{ name: 'api', image: 'registry.example.com/shop/api', tag: '1.4' }],
        },
        {
            cluster: 'prod',
            namespace: 'shop',
            name: 'web',
            containers: [{ name: 'web', image: 'registry.example.com/shop/web', tag: '9' }],
        },
    ],
    containers: [{ engine: 'docker', name: 'redis', image: 'redis', tag: '7' }],
}

export const section = (name, payload, overrides = {}) => ({
    name,
    freshness: 'current',
    partial: false,
    payload,
    ...overrides,
})

export const workload = (name, overrides = {}) => ({
    id: `docker.${name}`,
    kind: 'docker',
    name,
    running: true,
    ...overrides,
})
