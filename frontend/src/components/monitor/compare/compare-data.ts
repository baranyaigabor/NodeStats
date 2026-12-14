/**
 * Loads the traces of a comparison. All network access goes through an injected {@link CompareIo}, and only
 * targets that were resolved against the signed-in account's own inventory are ever requested.
 * @module
 */
import type { MonitorSeries } from '@fullstack-starter/shared'
import { historyKeyBatches } from '../monitor-queries'
import { channelKeys, type CompareChannelId } from './compare-channels'
import type { CompareWindow } from './compare-link'
import type { ResolvedTarget } from './compare-selection'
import { buildTrace, type CompareTrace } from './compare-series'

/** Identity of one metric as the node reported it in its latest sample. */
export interface ReadingInfo {
    readonly key: string
    readonly label: string
    readonly unit: string
}

/** Network operations of a comparison. The page binds them to the monitor API. */
export interface CompareIo {
    /** Latest reported metrics of a node. They provide units and labels and are not history. */
    readings(nodeId: string, signal: AbortSignal): Promise<readonly ReadingInfo[]>
    /** One `history/batch` request for at most 24 keys of the fixed window. */
    history(nodeId: string, window: CompareWindow, keys: readonly string[], signal: AbortSignal): Promise<MonitorSeries>
}

/** Why a requested series is missing from the result. Both reasons differ from "the value was zero". */
export type CompareNoticeKind = 'not-reported' | 'failed'

/** Explains a series that could not be plotted. */
export interface CompareNotice {
    readonly kind: CompareNoticeKind
    readonly targetId: string
    readonly targetName: string
    /** Metric key the notice is about. */
    readonly key: string
    readonly message: string
}

/** Traces and the reasons why some expected series are missing. */
export interface CompareLoad {
    readonly traces: readonly CompareTrace[]
    readonly notices: readonly CompareNotice[]
}

/** Inputs of {@link loadCompare}. */
export interface CompareRequest {
    readonly targets: readonly ResolvedTarget[]
    readonly channels: readonly CompareChannelId[]
    readonly window: CompareWindow
    readonly io: CompareIo
    readonly signal: AbortSignal
}

interface PlannedSeries {
    readonly target: ResolvedTarget
    readonly key: string
}

interface Batch {
    readonly keys: string[]
    readonly planned: PlannedSeries[]
}

function failureMessage(failure: unknown): string {
    return failure instanceof Error && failure.message ? failure.message : 'The history could not be loaded.'
}

async function readReadings(
    io: CompareIo,
    nodeId: string,
    signal: AbortSignal,
): Promise<Map<string, ReadingInfo> | null> {
    try {
        const readings = await io.readings(nodeId, signal)
        return new Map(readings.map((reading) => [reading.key, reading]))
    } catch (failure) {
        if (signal.aborted) throw failure
        return null
    }
}

function planNode(
    targets: readonly ResolvedTarget[],
    channels: readonly CompareChannelId[],
    readings: ReadonlyMap<string, ReadingInfo> | null,
    notices: CompareNotice[],
): Batch[] {
    const planned = { node: [] as PlannedSeries[], workload: [] as PlannedSeries[] }
    for (const target of targets) {
        for (const key of channelKeys(channels, target.workloadId)) {
            if (target.kind === 'node' && readings && !readings.has(key)) {
                notices.push({
                    kind: 'not-reported',
                    targetId: target.id,
                    targetName: target.name,
                    key,
                    message: `${target.name} does not report ${key}.`,
                })
                continue
            }
            planned[target.kind].push({ target, key })
        }
    }
    return [planned.node, planned.workload].flatMap((series) =>
        historyKeyBatches([...new Set(series.map(({ key }) => key))]).map((keys) => ({
            keys,
            planned: series.filter(({ key }) => keys.includes(key)),
        })),
    )
}

function failedNotice(target: ResolvedTarget, key: string, reason: string): CompareNotice {
    return { kind: 'failed', targetId: target.id, targetName: target.name, key, message: `${target.name}: ${reason}` }
}

async function loadBatch(
    request: CompareRequest,
    nodeId: string,
    batch: Batch,
    readings: ReadonlyMap<string, ReadingInfo> | null,
): Promise<{ traces: CompareTrace[]; notices: CompareNotice[] }> {
    const { io, signal, window } = request
    try {
        const series = await io.history(nodeId, window, batch.keys, signal)
        const bounds = { start: Date.parse(window.from), end: Date.parse(window.to) }
        const traces: CompareTrace[] = []
        const notices: CompareNotice[] = []
        for (const { target, key } of batch.planned) {
            const reading = readings?.get(key)
            const trace = buildTrace({
                target,
                key,
                label: reading?.label ?? key,
                unit: reading ? reading.unit : null,
                series,
                window: bounds,
            })
            if (trace) traces.push(trace)
            else notices.push(failedNotice(target, key, 'The server returned no series for this key.'))
        }
        return { traces, notices }
    } catch (failure) {
        if (signal.aborted) throw failure
        return {
            traces: [],
            notices: batch.planned.map(({ target, key }) => failedNotice(target, key, failureMessage(failure))),
        }
    }
}

async function loadNode(
    request: CompareRequest,
    nodeId: string,
    targets: readonly ResolvedTarget[],
): Promise<CompareLoad> {
    const readings = await readReadings(request.io, nodeId, request.signal)
    const notices: CompareNotice[] = []
    const batches = planNode(targets, request.channels, readings, notices)
    const loaded = await Promise.all(batches.map((batch) => loadBatch(request, nodeId, batch, readings)))
    return {
        traces: loaded.flatMap((entry) => entry.traces),
        notices: [...notices, ...loaded.flatMap((entry) => entry.notices)],
    }
}

function inTargetOrder(traces: readonly CompareTrace[], targets: readonly ResolvedTarget[]): CompareTrace[] {
    const order = new Map(targets.map((target, index) => [target.id, index]))
    return [...traces].sort((left, right) => (order.get(left.targetId) ?? 0) - (order.get(right.targetId) ?? 0))
}

/**
 * Loads every requested series of a comparison. A node that fails to answer produces a notice and does not
 * hide the other nodes. Requests for different nodes run in parallel; the target limit of a comparison keeps
 * their number small.
 * @param request Targets, channels, the fixed window and the I/O adapter.
 * @throws The abort reason when the signal is aborted.
 */
export async function loadCompare(request: CompareRequest): Promise<CompareLoad> {
    const byNode = new Map<string, ResolvedTarget[]>()
    for (const target of request.targets) byNode.set(target.nodeId, [...(byNode.get(target.nodeId) ?? []), target])
    const loaded = await Promise.all([...byNode].map(([nodeId, targets]) => loadNode(request, nodeId, targets)))
    return {
        traces: inTargetOrder(
            loaded.flatMap((entry) => entry.traces),
            request.targets,
        ),
        notices: loaded.flatMap((entry) => entry.notices),
    }
}
