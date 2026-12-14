const ENABLED = { enabled: true }

/**
 * Builds a palette entry that records how often it ran.
 * @param {string} id Entry id.
 * @param {string} title Entry title.
 * @param {Partial<import('../src/components/palette/palette-types.ts').PaletteEntry>} extra Overrides.
 */
export function entry(id, title, extra = {}) {
    const calls = { run: 0 }
    return {
        id,
        kind: 'action',
        title,
        icon: 'node',
        availability: () => ENABLED,
        run: () => {
            calls.run++
        },
        calls,
        ...extra,
    }
}

/** Builds a workload as the monitor schema reports it. */
export function workload(id, name, extra = {}) {
    return { id, kind: 'docker', name, running: true, ...extra }
}

/** Builds a monitored node. */
export function node(id, name, extra = {}) {
    return {
        id,
        name,
        platform: 'linux',
        folderId: null,
        position: 0,
        lastSeen: '2026-01-01T00:00:00.000Z',
        ...extra,
    }
}

/** Builds a flat hierarchy of branches from workloads. */
export function branches(...items) {
    return items.map((item) => ({ item }))
}

/** Operations offered by the existing action catalog for a running Docker container. */
export const dockerSupport = {
    operations: (item) => (item.kind === 'vm' ? [] : ['stop', 'restart', 'logs']),
    label: (operation) => ({ start: 'Start', stop: 'Stop', restart: 'Restart', logs: 'Get logs' })[operation],
}

/** Navigation that records every call. */
export function recordingNavigation() {
    const calls = []
    const record =
        (name) =>
        (...args) =>
            calls.push([name, ...args])
    return {
        calls,
        openNode: record('openNode'),
        openNodeView: record('openNodeView'),
        openWorkload: record('openWorkload'),
        runWorkloadAction: record('runWorkloadAction'),
        openTaskManager: record('openTaskManager'),
        openFleet: record('openFleet'),
        connectNode: record('connectNode'),
    }
}
