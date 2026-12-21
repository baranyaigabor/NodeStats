'use client'

import { useMemo, useState } from 'react'
import type { MonitorHistoryRange, WorkloadActions, WorkloadOperation } from '@fullstack-starter/shared'
import { fmt, type NodeInfo, type Reading, type Sample } from './data'
import MetricIcon from './MetricIcon'
import Timeline, { type Batch } from './Timeline'
import { workloadGroups } from './WorkloadTree'
import { dockerService } from './docker-service'
import { isMovingRange } from './timeRange'
import { workloadStorageUsage } from './storage-data'
import { useNodeSection } from '@/lib/monitor/sections/use-node-sections'
import { readWorkloadDeep } from './workload-deep/deep-sections'
import { containerOfWorkload, workloadStatus } from './workload-status'
import { storageDetails } from './workload-storage-card'
import { describeNetworkCard, workloadNetwork } from './workload-network'
import WorkloadControls from './WorkloadControls'
import { MemoryGrowthBadge } from './anomaly/MemoryGrowthChip'
import dynamic from 'next/dynamic'
const WorkloadCharts = dynamic(() => import('./WorkloadCharts'))
const StorageView = dynamic(() => import('./StorageView'))
import {
    canManageWorkload,
    collectWorkloadLeaves,
    findWorkloadBranch,
    isWorkloadSummary,
    workloadHierarchy,
    type WorkloadTarget,
} from './workload-hierarchy'

const scopes = [
    { key: 'allocated', label: 'Workload allocation', dot: 'bg-primary' },
    { key: 'host', label: 'Host capacity', dot: 'bg-blue-400' },
] as const

const resources = [
    { group: 'cpu', label: 'CPU', unit: 'cores' },
    { group: 'memory', label: 'Memory', unit: 'B' },
] as const

export default function WorkloadView({
    active = true,
    node,
    item,
    local,
    metrics,
    current,
    openWorkload,
    showStorage = false,
    openNodeStorage,
    managementHostId,
    signedIn,
    workloadActionsEnabled,
    refreshIntervalMs,
    liveSample,
    onObservedJob,
    quickAction,
    range,
    onRangeChange,
    onZoom,
    onZoomOut,
}: {
    active?: boolean
    node: NodeInfo
    item: WorkloadTarget
    local: boolean
    metrics: Reading[]
    current: boolean
    openWorkload: (item: WorkloadTarget) => void
    showStorage?: boolean
    openNodeStorage?: () => void
    managementHostId?: string
    signedIn: boolean
    workloadActionsEnabled: boolean
    refreshIntervalMs?: number
    liveSample?: Sample | null
    onObservedJob?: (job: NonNullable<WorkloadActions['job']>, name: string) => void
    quickAction?: { operation: WorkloadOperation }
    range: MonitorHistoryRange
    onRangeChange: (range: MonitorHistoryRange) => void
    onZoom: (range: { from: string; to: string }) => void
    onZoomOut?: () => void
}) {
    const [scope, setScope] = useState<(typeof scopes)[number]['key']>('allocated')
    const [resource, setResource] = useState<(typeof resources)[number]['group'] | 'storage' | 'network'>('cpu')
    const [networkDirection, setNetworkDirection] = useState<'rx' | 'tx'>('rx')
    const [history, setHistory] = useState<Batch | null>(null)
    const aggregate = isWorkloadSummary(item)
    const byKey = new Map(metrics.map((metric) => [metric.key, metric]))
    const detected = byKey.get(item.id + '.present')
    const legacy = item.members
    const deepSection = useNodeSection(node.id, 'workloadDeep', {
        enabled: active && !aggregate,
        refreshMs: refreshIntervalMs,
        local,
    })
    const deepReading = useMemo(() => readWorkloadDeep(deepSection.section), [deepSection.section])
    const status = workloadStatus({
        current,
        aggregate,
        present: detected ? detected.value === 1 : undefined,
        hasMembers: Boolean(legacy),
        running: item.running,
        container: !aggregate && deepReading ? containerOfWorkload(item, deepReading.containers) : undefined,
    })
    const available = status.online
    const storage = storageDetails(item)

    const groupName = workloadGroups.find(({ kind }) => kind === item.kind)?.name
    const service = !aggregate ? dockerService(item) : undefined
    const readings = resources.map(({ group, label, unit }) => {
        const key = item.id + '.' + group + (aggregate ? '.used' : '.' + scope)
        const reading = byKey.get(key)
        const used = byKey.get(item.id + '.' + group + '.used')?.value
        const activeMembers = legacy?.filter(({ id }) => byKey.get(id + '.present')?.value === 1)
        const legacyTotal = activeMembers?.reduce<number | null>((total, member) => {
            const value = byKey.get(member.id + '.' + group + '.used')?.value
            return total == null || value == null ? null : total + value
        }, 0)
        const total = aggregate
            ? undefined
            : scope === 'allocated'
              ? byKey.get(item.id + '.' + group + '.limit')?.value
              : group === 'cpu'
                ? metrics.filter((metric) => /^cpu\.core\.\d+$/.test(metric.key)).length || undefined
                : byKey.get('memory.total')?.value
        return {
            reading: {
                key,
                group,
                unit: aggregate ? unit : '%',
                label: aggregate
                    ? label + ' in use'
                    : scope === 'host'
                      ? label + ' share of host'
                      : label + ' utilization',
                value: available ? (reading?.value ?? legacyTotal ?? null) : null,
                reason: reading?.reason,
            },
            used: available ? used : null,
            total,
            label,
            unit,
        }
    })
    const moving = isMovingRange(range)
    const hierarchy = workloadHierarchy(node.workloads ?? [])
    const branch = findWorkloadBranch(hierarchy, item.id)
    const directChildren = (branch?.children ?? []).map((child) => ({
        id: child.item.id,
        label: child.label ?? child.item.name,
        item: child.item,
    }))
    const leafChildren = branch?.children?.length
        ? collectWorkloadLeaves(branch).map((leaf) => ({
              id: leaf.item.id,
              label: leaf.label,
              item: leaf.item,
          }))
        : []
    // Container writable layers can be summed for Docker. Kubernetes rollups
    // use pod totals so pod volumes and container layers are never counted twice.
    const storageMembers =
        item.kind === 'docker'
            ? leafChildren.map(({ item }) => item)
            : directChildren.map(({ item }) => item).filter(({ level, deployment }) => !level && !deployment)
    const usage = workloadStorageUsage(byKey, item, storageMembers)
    const capacityReading = byKey.get(item.id + '.storage.capacity')
    const storageCapacity = current ? (capacityReading ? capacityReading.value : item.storageCapacityBytes) : undefined
    const storageReading: Reading = { ...usage, value: current ? usage.value : null }
    const network = workloadNetwork(byKey, item, current)
    const chartReadings: Reading[] = [
        ...readings.map(({ reading }) => reading),
        storageReading,
        ...(network ? [network.rx, network.tx] : []),
    ]
    const plotted =
        resource === 'network' && network
            ? network[networkDirection]
            : (chartReadings.find(({ group }) => group === resource) ?? chartReadings[0])
    const networkCards = network
        ? [
              { name: 'Receive', reading: network.rx },
              { name: 'Send', reading: network.tx },
          ]
        : undefined
    const networkLatest = (reading: Reading) =>
        moving || legacy ? reading.value : history?.series[reading.key]?.at(-1)?.value
    const storageValue = moving || legacy ? storageReading.value : history?.series[storageReading.key]?.at(-1)?.value
    const showStorageCapacity = storage.capacity && (moving || legacy) && storageCapacity != null
    return (
        <>
            <div className='crumb'>
                {node.name}
                <span aria-hidden='true'>›</span>
                {item.level ?? groupName}
                {service && (
                    <>
                        <span aria-hidden='true'>›</span>
                        <span title={service.inferred ? 'Service inferred from container name' : undefined}>
                            {service.label}
                        </span>
                    </>
                )}
            </div>
            <div className='node-heading'>
                <h1 className='min-w-0 break-words'>{item.name}</h1>
                <span className='live-state workload-availability'>
                    <span className={'status-dot ' + (available ? 'online' : 'offline')} aria-hidden='true' />
                    {status.label}
                </span>
            </div>
            {signedIn && !local && <MemoryGrowthBadge nodeId={node.id} workloadId={item.id} />}
            {canManageWorkload(item) && (
                <WorkloadControls
                    hostId={managementHostId}
                    signedIn={signedIn}
                    actionsEnabled={workloadActionsEnabled}
                    local={local}
                    item={item}
                    running={detected ? detected.value === 1 : item.running}
                    refreshIntervalMs={refreshIntervalMs}
                    onObservedJob={onObservedJob}
                    quickAction={quickAction}
                />
            )}
            {showStorage ? (
                <StorageView
                    active={active}
                    nodeId={node.id}
                    local={local}
                    metrics={metrics}
                    liveSample={liveSample}
                    current={available}
                    workload={item}
                    members={directChildren}
                    storageMembers={storageMembers}
                    onSelectMember={openWorkload}
                    onSelectHost={openNodeStorage}
                    refreshIntervalMs={refreshIntervalMs}
                    range={range}
                    onRangeChange={onRangeChange}
                    onZoom={onZoom}
                    onZoomOut={onZoomOut}
                />
            ) : (
                <>
                    <section className='mb-4 grid gap-3' aria-label='Workload resource usage'>
                        {aggregate ? (
                            <p className='text-sm text-muted-foreground'>
                                {item.kind === 'docker'
                                    ? 'Total usage across reported containers in this view.'
                                    : 'Total usage across reported pods in this view. Pods can belong to more than one Service.'}
                            </p>
                        ) : (
                            <div className='flex flex-wrap items-center gap-2.5'>
                                <span className='text-sm text-muted-foreground'>Compare against</span>
                                <div
                                    role='group'
                                    aria-label='Compare usage against'
                                    className='inline-flex max-w-full gap-0.5 rounded-[6px] border border-border bg-secondary p-1'
                                >
                                    {scopes.map(({ key, label, dot }) => (
                                        <button
                                            key={key}
                                            type='button'
                                            aria-pressed={scope === key}
                                            className='inline-flex min-h-8 items-center gap-2 rounded-[4px] px-3 text-left text-sm leading-tight font-medium text-muted-foreground hover:text-foreground aria-pressed:bg-background aria-pressed:text-foreground aria-pressed:ring-1 aria-pressed:ring-border'
                                            onClick={() => setScope(key)}
                                        >
                                            <span
                                                aria-hidden='true'
                                                className={`size-2 shrink-0 rounded-full ${dot}`}
                                            />
                                            {label}
                                        </button>
                                    ))}
                                </div>
                            </div>
                        )}
                        <div className='grid grid-cols-[repeat(auto-fit,minmax(min(100%,12rem),1fr))] gap-2'>
                            {readings.map(({ reading, label, used, total, unit }) => {
                                const stats =
                                    moving || legacy ? reading.value : history?.series[reading.key]?.at(-1)?.value
                                return (
                                    <button
                                        key={label}
                                        type='button'
                                        aria-pressed={plotted.group === reading.group}
                                        className='grid gap-1 rounded-lg border border-border p-3 text-left hover:bg-accent aria-pressed:border-primary'
                                        onClick={() => setResource(reading.group)}
                                    >
                                        <span className='flex items-center gap-2 text-sm'>
                                            <MetricIcon group={reading.group} compact /> {label}
                                        </span>
                                        <strong>{fmt(stats, reading.unit)}</strong>
                                        <span className='text-xs text-muted-foreground'>
                                            {aggregate
                                                ? moving || legacy
                                                    ? 'Current usage'
                                                    : 'Last reading in selected range'
                                                : !moving
                                                  ? 'Last reading in selected range'
                                                  : total == null && scope === 'allocated'
                                                    ? `${fmt(used, unit)} used · allocation unavailable`
                                                    : `${fmt(used, unit)} used / ${fmt(total, unit)} capacity`}
                                        </span>
                                    </button>
                                )
                            })}
                            <button
                                type='button'
                                aria-pressed={plotted.group === 'storage'}
                                className='grid gap-1 rounded-lg border border-border p-3 text-left hover:bg-accent aria-pressed:border-primary'
                                title={storage.description}
                                onClick={() => setResource('storage')}
                            >
                                <span className='flex items-center gap-2 text-sm'>
                                    <MetricIcon group='storage' compact /> {storage.label}
                                </span>
                                <strong>
                                    {fmt(storageValue, 'B')}
                                    {showStorageCapacity && ` / ${fmt(storageCapacity, 'B')}`}
                                </strong>
                                <span className='text-xs text-muted-foreground'>
                                    {!moving && !legacy
                                        ? 'Last reading in selected range'
                                        : !current
                                          ? 'Waiting for a fresh sample'
                                          : (storageReading.reason ??
                                            (showStorageCapacity ? 'Current usage / capacity' : 'Current usage'))}
                                </span>
                            </button>
                            {network && (
                                <button
                                    type='button'
                                    aria-pressed={plotted.group === 'network'}
                                    className='grid gap-1 rounded-lg border border-border p-3 text-left hover:bg-accent aria-pressed:border-primary'
                                    title={network.note}
                                    onClick={() => setResource('network')}
                                >
                                    <span className='flex items-center gap-2 text-sm'>
                                        <MetricIcon group='network' compact /> Network
                                    </span>
                                    <strong>
                                        {describeNetworkCard(
                                            networkLatest(network.rx),
                                            networkLatest(network.tx),
                                            (value) => fmt(value, 'B/s'),
                                        )}
                                    </strong>
                                    <span className='text-xs text-muted-foreground'>
                                        {network.note ??
                                            (!moving && !legacy
                                                ? 'Last reading in selected range'
                                                : 'Receive and send rate')}
                                    </span>
                                </button>
                            )}
                        </div>
                    </section>
                    {legacy ? (
                        <p className='text-sm text-muted-foreground'>
                            Update the agent to record history for this view.
                        </p>
                    ) : (
                        <Timeline
                            active={active}
                            nodeId={node.id}
                            local={local}
                            metric={plotted}
                            metrics={chartReadings}
                            seriesReadings={chartReadings}
                            refreshIntervalMs={refreshIntervalMs}
                            liveSample={liveSample}
                            range={range}
                            onRangeChange={onRangeChange}
                            onZoom={onZoom}
                            onZoomOut={onZoomOut}
                            networkCards={networkCards}
                            onSeries={setHistory}
                            onMetricChange={(key) => {
                                if (network?.rx.key === key) setNetworkDirection('rx')
                                else if (network?.tx.key === key) setNetworkDirection('tx')
                            }}
                        />
                    )}
                    {directChildren.length > 0 && (
                        <WorkloadCharts
                            active={active}
                            openWorkload={openWorkload}
                            key={`${node.id}:${item.id}`}
                            nodeId={node.id}
                            enclosingId={item.id}
                            enclosingName={item.name}
                            local={local}
                            directChildren={directChildren}
                            leafChildren={leafChildren}
                            refreshIntervalMs={refreshIntervalMs}
                            liveSample={liveSample}
                            range={range}
                            onRangeChange={onRangeChange}
                            onZoom={onZoom}
                            onZoomOut={onZoomOut}
                        />
                    )}
                </>
            )}
        </>
    )
}
