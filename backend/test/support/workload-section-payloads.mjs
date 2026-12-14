const COLLECTED_AT = '2026-12-14T01:44:00Z'

/**
 * Builds the `benchmark` run report the agent keeps of its last finished run (`client/src/benchmark`): a finished CPU
 * test with a metric and a skipped disk test that says why and how the device was reached.
 */
export function benchmarkReport() {
    return {
        version: 1,
        runId: 'run-20261214-0001',
        testVersion: '1',
        status: 'completed',
        startedAt: '2026-12-14T01:00:00Z',
        finishedAt: '2026-12-14T01:00:09Z',
        host: { os: 'linux', arch: 'x86_64', logicalCores: 8 },
        settings: {
            cases: ['cpu', 'disk'],
            cpuIterations: 1000,
            threads: 2,
            memoryBytes: 1024,
            diskBytes: 4096,
            blockBytes: 512,
            randomReads: 10,
        },
        cases: [
            {
                case: 'cpu',
                status: 'ok',
                durationMs: 1200,
                metrics: [{ name: 'hashRate', value: 3.5, unit: 'MB/s' }],
            },
            {
                case: 'disk',
                status: 'skipped',
                reason: 'not enough free space',
                durationMs: 0,
                ioMode: { directIo: false, method: 'buffered', fallbackReason: 'direct io unsupported' },
            },
        ],
    }
}

/**
 * Builds the four workload sections of a host the way the agent serializes them, with the registry metadata next to the
 * payload: an exited container with its OOM exit, a claim without a mount, a cleanup candidate list with its totals,
 * an image that is behind its registry and the last benchmark run.
 *
 * @returns {Record<'workloadDeep' | 'cleanupInventory' | 'imageFreshness' | 'benchmark', object>} The raw sections by name.
 */
export function workloadSectionPayloads() {
    return {
        workloadDeep: {
            tier: 'medium',
            status: 'ok',
            collectedAt: COLLECTED_AT,
            version: 1,
            engines: { docker: 'available', kubernetes: 'unsupported' },
            complete: true,
            containers: [
                {
                    id: 'docker/local/-/container/web',
                    engine: 'docker',
                    name: 'web',
                    instance: 'a'.repeat(64),
                    state: 'exited',
                    restartCount: 2,
                    lastExit: { code: 137, reason: 'OOMKilled', oomKilled: true, finishedAt: COLLECTED_AT },
                },
            ],
            claims: [{ id: 'kubernetes/local/shop/claim/data', phase: 'Bound', usage: { state: 'notMounted' } }],
        },
        cleanupInventory: {
            tier: 'slow',
            status: 'ok',
            collectedAt: COLLECTED_AT,
            version: 1,
            engines: { docker: 'available' },
            complete: true,
            systemLog: 'denied',
            summary: [{ kind: 'image', count: 3, inUseCount: 1, reclaimableBytes: 1024 }],
            resources: [
                { id: 'sha256:' + 'b'.repeat(64), kind: 'image', estimatedBytes: 512, inUse: false, executable: true },
            ],
        },
        imageFreshness: {
            tier: 'slow',
            status: 'ok',
            collectedAt: COLLECTED_AT,
            version: 1,
            enabled: true,
            intervalSeconds: 86_400,
            complete: true,
            images: [
                {
                    reference: 'nginx:1.27',
                    state: 'outdated',
                    runningDigests: ['sha256:' + 'c'.repeat(64)],
                    registryDigest: 'sha256:' + 'd'.repeat(64),
                    checkedAt: COLLECTED_AT,
                    workloads: 1,
                },
                { reference: 'registry.example/app:latest', state: 'unknown', reason: 'authRequired', workloads: 2 },
            ],
        },
        benchmark: { tier: 'slow', status: 'ok', collectedAt: COLLECTED_AT, version: 1, lastResult: benchmarkReport() },
    }
}
