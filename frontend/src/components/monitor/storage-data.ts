import type { Reading } from './data'
import type { WorkloadTarget } from './workload-hierarchy'

export function storageVolumes(metrics: readonly Reading[]) {
    const volumes = new Map<string, string>()
    for (const reading of metrics) {
        const match = /^(storage\.[^.]+)\.(read|write|used|capacity|usage)$/.exec(reading.key)
        if (!match || match[1] === 'storage.smart' || volumes.has(match[1])) continue
        volumes.set(
            match[1],
            match[1] === 'storage.io'
                ? 'Workload block I/O'
                : reading.label.replace(/\s+(read|write|used|capacity|usage)$/i, ''),
        )
    }
    return volumes
}

export function configuredStorageRate(
    readings: ReadonlyMap<string, Reading>,
    workload: Pick<WorkloadTarget, 'id' | 'members'>,
    direction: 'read' | 'write',
) {
    const reading = readings.get(`${workload.id}.storage.${direction}`)
    if (reading || !workload.members) return reading

    const active = new Set(workload.members.filter(({ running }) => running).map(({ id }) => id))
    let represented = 0
    let total = 0
    for (const container of active) {
        const reading = readings.get(`${container}.storage.${direction}`)
        if (reading?.value == null) continue
        total += reading.value
        represented += 1
    }
    const label = direction === 'read' ? 'Read throughput' : 'Write throughput'
    return {
        key: `${workload.id}.storage.${direction}`,
        label,
        group: 'storage',
        unit: 'B/s',
        value: represented ? total : null,
        ...(represented < active.size
            ? { reason: `${represented} of ${active.size} active members reporting` }
            : { scope: 'Active workload members' }),
    } satisfies Reading
}

export function workloadStorageUsage(
    readings: ReadonlyMap<string, Reading>,
    workload: Pick<WorkloadTarget, 'id' | 'storageUsedBytes'>,
    members: readonly Pick<WorkloadTarget, 'id' | 'storageUsedBytes'>[] = [],
) {
    const key = workload.id + '.storage.used'
    const reported = readings.get(key)
    if (reported?.value != null) return reported
    if (!reported && workload.storageUsedBytes != null) {
        return {
            key,
            group: 'storage',
            unit: 'B',
            label: 'Storage used',
            value: workload.storageUsedBytes,
        } satisfies Reading
    }

    const uniqueMembers = new Map(members.map((member) => [member.id, member]))
    let total = 0
    let measured = 0
    for (const member of uniqueMembers.values()) {
        const sample = readings.get(member.id + '.storage.used')
        const value = sample ? sample.value : member.storageUsedBytes
        if (value == null) continue
        total += value
        measured++
    }

    return {
        key,
        group: 'storage',
        unit: 'B',
        label: 'Storage used',
        value: measured ? total : null,
        reason: measured
            ? `Reported member subtotal · ${measured} of ${uniqueMembers.size} shown members measured`
            : (reported?.reason ?? 'No storage usage reported for this workload.'),
    } satisfies Reading
}

export function supportsDriveHealth(
    node: { platform: string; workload?: string | null },
    metrics: readonly { key: string; value: number | null }[],
) {
    // Desktop collectors emit this capability even while the first SMART scan is pending.
    return (
        !node.workload &&
        ['macos', 'windows', 'linux'].includes(node.platform) &&
        metrics.some(({ key, value }) => key === 'storage.smart.enabled' && value === 1)
    )
}
