'use client'

import { useState } from 'react'
import type { MonitorHistoryRange } from '@fullstack-starter/shared'
import { Combobox } from '@/components/ui/combobox'
import { clock, fmt, type Reading, type Sample } from './data'
import DiskQueueLatency from './io/DiskQueueLatency'
import MetricIcon from './MetricIcon'
import Timeline, { type Batch } from './Timeline'
import { isLiveRange } from './timeRange'
import { configuredStorageRate, storageVolumes, workloadStorageUsage } from './storage-data'
import type { WorkloadTarget } from './workload-hierarchy'

const directions = [
    { field: 'read', label: 'Read throughput' },
    { field: 'write', label: 'Write throughput' },
] as const

function emptyRate(key: string, label: string, reason: string): Reading {
    return { key, label, value: null, unit: 'B/s', group: 'storage', reason }
}

function liveReading(reading: Reading, current: boolean): Reading {
    return current ? reading : { ...reading, value: null, reason: 'Waiting for a fresh sample.' }
}

function displayValue(reading: Reading) {
    if (reading.key.endsWith('.health') && reading.value != null) {
        return reading.value === 1 ? 'Passed' : 'Failed'
    }
    return fmt(reading.value, reading.unit)
}

function StorageRows({ readings, current }: { readings: Reading[]; current: boolean }) {
    return (
        <dl className='divide-y divide-border rounded-lg border border-border'>
            {readings.map((reading) => {
                const shown = liveReading(reading, current)
                return (
                    <div key={shown.key} className='flex flex-wrap items-baseline justify-between gap-2 px-3 py-2'>
                        <dt className='min-w-0 break-words text-sm'>{shown.label}</dt>
                        <dd className='text-right font-mono text-xs'>{displayValue(shown)}</dd>
                        {shown.reason && <dd className='w-full text-xs text-muted-foreground'>{shown.reason}</dd>}
                    </div>
                )
            })}
        </dl>
    )
}

export default function StorageView({
    active = true,
    nodeId,
    local,
    metrics,
    liveSample,
    current,
    workload,
    members,
    storageMembers,
    onSelectMember,
    onSelectHost,
    physicalDriveHealth,
    refreshIntervalMs,
    range,
    onRangeChange,
    onZoom,
    onZoomOut,
}: {
    active?: boolean
    nodeId: string
    local: boolean
    metrics: Reading[]
    liveSample?: Sample | null
    current: boolean
    workload?: WorkloadTarget
    members?: { item: WorkloadTarget; label: string }[]
    storageMembers?: WorkloadTarget[]
    onSelectMember?: (item: WorkloadTarget) => void
    onSelectHost?: () => void
    physicalDriveHealth?: boolean
    refreshIntervalMs?: number
    range: MonitorHistoryRange
    onRangeChange: (range: MonitorHistoryRange) => void
    onZoom: (range: { from: string; to: string }) => void
    onZoomOut?: () => void
}) {
    const [volume, setVolume] = useState('')
    const [selected, setSelected] = useState('')
    const [history, setHistory] = useState<Batch | null>(null)
    const byKey = new Map(metrics.map((reading) => [reading.key, reading]))
    const volumes = storageVolumes(metrics)
    const options = Array.from(volumes, ([value, label]) => ({ value, label }))
    const activeVolume = volumes.has(volume) ? volume : volumes.has('storage.io') ? 'storage.io' : options[0]?.value
    const prefix = workload ? `${workload.id}.storage` : activeVolume
    const rate = (field: (typeof directions)[number]['field'], label: string) => {
        if (!prefix) return undefined
        const key = `${prefix}.${field}`
        const value = workload ? configuredStorageRate(byKey, workload, field) : byKey.get(key)
        const reason = workload
            ? 'This collector does not report workload disk I/O.'
            : 'Disk throughput is unavailable for this volume.'
        return liveReading(value ?? emptyRate(key, label, reason), current)
    }
    const rates = directions.flatMap(({ field, label }) => rate(field, label) ?? [])
    const plotted = rates.find(({ key }) => key === selected) ?? rates[0]
    const live = isLiveRange(range)
    const represented = prefix && current ? byKey.get(prefix + '.coverage.represented')?.value : undefined
    const expected = prefix && current ? byKey.get(prefix + '.coverage.expected')?.value : undefined
    const partial = represented != null && expected != null && represented < expected
    const capacity = prefix
        ? ['used', 'capacity', 'usage'].flatMap((field) => {
              if (workload && field === 'used') return [workloadStorageUsage(byKey, workload, storageMembers)]
              const key = prefix + '.' + field
              const reading = byKey.get(key)
              if (!reading && workload?.storageCapacityBytes != null && field === 'capacity') {
                  return [
                      {
                          key,
                          group: 'storage',
                          unit: 'B',
                          label: 'Storage capacity',
                          value: workload.storageCapacityBytes,
                      } satisfies Reading,
                  ]
              }
              return reading ? [reading] : []
          })
        : []
    const smartReadings = physicalDriveHealth
        ? metrics.filter(({ key }) => /^storage\.smart\.[^.]+\.[^.]+$/.test(key))
        : []
    const smartEnabled = byKey.get('storage.smart.enabled')
    const smartStatus = byKey.get('storage.smart.status')
    const smartObserved = byKey.get('storage.smart.observed_at')?.value
    const scanTime = smartObserved != null ? new Date(smartObserved * 1000) : undefined
    return (
        <div className='grid gap-4'>
            <section aria-label='Disk activity' className='grid gap-3'>
                <div className='overview-title !mb-0'>
                    <h2>Disk activity</h2>
                </div>
                {options.length > 1 && !workload && activeVolume && (
                    <div className='w-full max-w-xs'>
                        <Combobox label='Volume' options={options} value={activeVolume} onChange={setVolume} />
                    </div>
                )}
                {partial && (
                    <p className='text-sm text-muted-foreground'>
                        Partial coverage · {represented} of {expected} workload members reporting disk I/O
                    </p>
                )}
                {workload?.members ? (
                    <>
                        <StorageRows readings={rates} current={current} />
                        <p className='text-sm text-muted-foreground'>
                            Update the collector to record history for this resource.
                        </p>
                    </>
                ) : plotted ? (
                    <>
                        <div className='grid grid-cols-2 gap-2' role='group' aria-label='Throughput direction'>
                            {rates.map((reading, index) => (
                                <button
                                    key={reading.key}
                                    type='button'
                                    aria-pressed={plotted.key === reading.key}
                                    className='grid gap-1 rounded-lg border border-border p-3 text-left hover:bg-accent aria-pressed:border-primary'
                                    onClick={() => setSelected(reading.key)}
                                >
                                    <span className='flex items-center gap-2 text-sm'>
                                        <MetricIcon group='storage' compact /> {directions[index].label}
                                    </span>
                                    <strong>
                                        {fmt(
                                            live ? reading.value : history?.series[reading.key]?.at(-1)?.value,
                                            reading.unit,
                                        )}
                                    </strong>
                                    <span className='text-xs text-muted-foreground'>
                                        {live
                                            ? (reading.reason ?? reading.scope ?? 'Current throughput')
                                            : 'Last reading in selected range'}
                                    </span>
                                </button>
                            ))}
                        </div>
                        <Timeline
                            active={active}
                            nodeId={nodeId}
                            local={local}
                            metric={plotted}
                            metrics={rates}
                            seriesReadings={rates}
                            refreshIntervalMs={refreshIntervalMs}
                            liveSample={current ? liveSample : null}
                            onSeries={setHistory}
                            range={range}
                            onRangeChange={onRangeChange}
                            onZoom={onZoom}
                            onZoomOut={onZoomOut}
                            onMetricChange={setSelected}
                        />
                    </>
                ) : (
                    <div className='waiting-panel' role='status'>
                        <MetricIcon group='storage' />
                        <h2>Disk activity unavailable</h2>
                        <p>
                            {workload
                                ? 'Update the collector to record disk history for this resource.'
                                : 'This node has not reported any storage readings.'}
                        </p>
                    </div>
                )}
            </section>
            {!workload && prefix && (
                <DiskQueueLatency
                    active={active}
                    nodeId={nodeId}
                    local={local}
                    prefix={prefix}
                    metrics={metrics}
                    current={current}
                    liveSample={liveSample}
                    refreshIntervalMs={refreshIntervalMs}
                    range={range}
                    onRangeChange={onRangeChange}
                    onZoom={onZoom}
                    onZoomOut={onZoomOut}
                />
            )}
            {Boolean(members?.length) && (
                <section className='grid gap-2' aria-label='Workload members'>
                    <div className='overview-title !mb-0'>
                        <h2>Workload members</h2>
                    </div>
                    <ul className='divide-y divide-border rounded-lg border border-border'>
                        {members?.map(({ item, label }) => {
                            const read = current ? configuredStorageRate(byKey, item, 'read') : undefined
                            const write = current ? configuredStorageRate(byKey, item, 'write') : undefined
                            const used = current ? workloadStorageUsage(byKey, item).value : undefined
                            const reason = read?.reason ?? write?.reason
                            return (
                                <li
                                    key={item.id}
                                    className='flex flex-wrap items-baseline justify-between gap-2 px-3 py-2'
                                >
                                    {onSelectMember ? (
                                        <button
                                            className='text-left text-sm break-words hover:underline'
                                            type='button'
                                            onClick={() => onSelectMember(item)}
                                        >
                                            {label}
                                        </button>
                                    ) : (
                                        <span className='min-w-0 text-sm break-words'>{label}</span>
                                    )}
                                    <span className='font-mono text-xs text-muted-foreground'>
                                        Used {fmt(used, 'B')} · Read {fmt(read?.value, 'B/s')} · Write{' '}
                                        {fmt(write?.value, 'B/s')}
                                    </span>
                                    {reason && <span className='w-full text-xs text-muted-foreground'>{reason}</span>}
                                </li>
                            )
                        })}
                    </ul>
                </section>
            )}
            {capacity.length > 0 && (
                <section className='grid gap-2' aria-label='Capacity'>
                    <div className='overview-title !mb-0'>
                        <h2>Capacity</h2>
                    </div>
                    <StorageRows readings={capacity} current={current} />
                </section>
            )}
            {physicalDriveHealth && (
                <section className='grid gap-2' aria-label='Drive health'>
                    <div className='overview-title !mb-0'>
                        <h2>Drive health</h2>
                        {scanTime && Number.isFinite(scanTime.getTime()) && (
                            <span>Last SMART scan {clock(scanTime.toISOString())}</span>
                        )}
                    </div>
                    {smartReadings.length ? (
                        <>
                            {smartStatus?.reason && (
                                <p className='text-sm text-muted-foreground'>{smartStatus.reason}</p>
                            )}
                            <StorageRows readings={smartReadings} current={current} />
                        </>
                    ) : (
                        <p className='text-sm text-muted-foreground'>
                            {smartEnabled?.value === 0
                                ? 'SMART collection is disabled on this node.'
                                : (smartStatus?.reason ?? 'No SMART readings have been reported by this node.')}
                        </p>
                    )}
                </section>
            )}
            {onSelectHost && (
                <button className='back-link justify-self-start' type='button' onClick={onSelectHost}>
                    View node storage
                </button>
            )}
        </div>
    )
}
