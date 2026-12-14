import { readFileSync } from 'node:fs'

const goldenDirectory = new URL('../../../client/src/hardware/golden/', import.meta.url)

/**
 * Reads a payload the agent produces for a hardware section, as the Rust golden tests pin it.
 * @param {string} name File name without extension, for example `gpu-details-two-adapters`.
 * @returns {any} The payload as the agent sends it.
 */
export function golden(name) {
    return JSON.parse(readFileSync(new URL(`${name}.json`, goldenDirectory), 'utf8'))
}

/** Memory breakdown of a Linux host, as written in `docs/spec/sections/host.md`. */
export const linuxMemoryBreakdown = {
    basis: 'linuxMeminfo',
    physicalBytes: 16777216000,
    availableBytes: 9437184000,
    parts: [
        { key: 'used', bytes: 4194304000 },
        { key: 'cache', bytes: 5242880000 },
        { key: 'kernel', bytes: 838860800 },
        { key: 'free', bytes: 6501171200 },
    ],
    processes: {
        accounting: 'rss',
        summable: false,
        excludedContainerProcesses: 3,
        items: [
            { pid: 812, name: 'postgres', bytes: 734003200 },
            { pid: 1204, name: 'node', bytes: 402653184 },
        ],
    },
    containers: {
        accounting: 'cgroupWorkingSet',
        items: [
            { id: '4be1c0ffee00aabbccddeeff', runtime: 'docker', bytes: 268435456 },
            { id: '9a8b7c6d5e4f00112233', runtime: 'podman', bytes: 134217728 },
        ],
    },
}

/** Memory breakdown of a Windows host: used and available only, the other parts are missing. */
export const windowsMemoryBreakdown = {
    basis: 'windowsPhysical',
    physicalBytes: 17179869184,
    availableBytes: 8589934592,
    parts: [{ key: 'used', bytes: 8589934592 }],
    missing: ['cache', 'free', 'kernel'],
}

/**
 * OS limits of a Linux host, as the agent serializes them. The documentation example also carries the 64 bit
 * maximum as `limit` of an unlimited table, which the shared schema rejects, so the fixture leaves it out like
 * the agent does.
 */
export const linuxOsLimits = {
    inodes: {
        state: 'ok',
        filesystems: [
            {
                mount: '/',
                id: '3f2a91c0',
                fsType: 'ext4',
                state: 'ok',
                total: 6553600,
                used: 410233,
                free: 6143367,
                percent: 6.26,
            },
            { mount: '/boot/efi', id: '9a01bc44', fsType: 'vfat', state: 'unsupported', reason: 'noInodeAccounting' },
            {
                mount: '/var/lib/data',
                id: '77aa00bb',
                fsType: 'ext4',
                state: 'ok',
                total: 1000000,
                used: 940000,
                free: 60000,
                percent: 94,
            },
        ],
    },
    fileDescriptors: {
        state: 'ok',
        system: { used: 5120, unlimited: true },
        processes: [
            { pid: 812, name: 'postgres', used: 900, limit: 1024, percent: 87.89 },
            { pid: 31, name: 'sshd', used: 40 },
            { pid: 77, name: 'nginx', used: 12, limit: 65536, percent: 0.02 },
        ],
        scanned: 214,
        unreadable: 12,
    },
}

/** Failed services of a systemd host, as written in `docs/spec/sections/host.md`. */
export const systemdFailedServices = {
    manager: 'systemd',
    total: 2,
    units: [
        {
            name: 'nginx.service',
            state: 'failed',
            result: 'exit-code',
            exitCode: 1,
            since: '2026-12-14T08:12:03+00:00',
        },
        { name: 'backup.service', state: 'restarting', result: 'signal', signal: 11 },
    ],
}

/** Failed services of a Windows host with services that were left out on purpose. */
export const windowsFailedServices = {
    manager: 'windowsServices',
    total: 1,
    units: [{ name: 'Spooler', displayName: 'Print Spooler', state: 'failed', exitCode: 1 }],
    excluded: { triggerStart: 3, benignExitCode: 1 },
}

/** Power sources of a laptop, as written in `docs/spec/sections/host.md`. */
export const overlappingPowerSources = {
    counterEpoch: '19b2c3d4e5f-1a2b',
    observedAt: '2026-12-14T09:00:00+00:00',
    designated: {
        key: 'power.system.load',
        kind: 'system',
        label: 'System load',
        coverage: 'system',
        watts: 11.4,
        energyWh: 3.62,
    },
    sources: [
        { key: 'power.system.load', kind: 'system', label: 'System load', watts: 11.4, overlap: true },
        { key: 'power.soc.a1b2c3d4', kind: 'package', label: 'Package Power', watts: 7.9, overlap: true },
    ],
}

/** Builds a section as the section hooks hand it to a panel. */
export function section(name, payload, overrides = {}) {
    return {
        name,
        freshness: 'current',
        partial: false,
        collectedAt: '2026-12-14T12:00:00.000Z',
        payload,
        ...overrides,
    }
}
