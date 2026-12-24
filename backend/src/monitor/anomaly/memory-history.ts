import { Injectable, Logger } from '@nestjs/common'
import { sectionIsCurrent, type MonitorSample } from '@fullstack-starter/shared'
import { bucketStart, memoryHistoryPolicyFromEnvironment, type MemoryHistoryPolicy } from './memory-history-policy.js'
import {
    sampleProcessMemoryReadings,
    sampleProcesses,
    workloadMemoryReadings,
    type MemoryReading,
} from './memory-readings.js'
import { MemorySeriesStore } from './memory-series.store.js'

/** Most nodes whose last recorded slot is remembered, so the throttle never grows without bound. */
export const MAX_THROTTLED_NODES = 10_000

/**
 * Ingest hook that keeps the bounded memory history. It takes at most one point per series and sample slot, however
 * often a node reports, and a failed write never affects the ingest of the sample.
 */
@Injectable()
export class MemoryHistory {
    readonly policy: MemoryHistoryPolicy = memoryHistoryPolicyFromEnvironment(process.env)
    private readonly logger = new Logger(MemoryHistory.name)
    private readonly slots = new Map<string, number>()

    constructor(private readonly store: MemorySeriesStore) {}

    /**
     * Records the memory readings of a sample unless its slot was already recorded for the node.
     * @param nodeId Node that reported the sample.
     * @param sample Validated sample.
     */
    async record(nodeId: string, sample: MonitorSample): Promise<void> {
        const at = new Date(sample.at).getTime()
        const slot = bucketStart(at, this.policy)
        if (!this.claimSlot(nodeId, slot)) return
        try {
            const readings = await this.readingsOf(nodeId, sample)
            await this.store.record(nodeId, at, readings, this.policy)
        } catch (error) {
            this.slots.delete(nodeId)
            throw error
        }
    }

    /**
     * Records the readings of a sample from the ingest path. A failure is logged and never thrown, so the history can
     * never make a node sample fail.
     * @param nodeId Node that reported the sample.
     * @param sample Validated sample.
     */
    async track(nodeId: string, sample: MonitorSample): Promise<void> {
        try {
            await this.record(nodeId, sample)
        } catch (error) {
            this.logger.warn('Recording the memory history failed. ' + (error instanceof Error ? error.message : ''))
        }
    }

    private claimSlot(nodeId: string, slot: number): boolean {
        if ((this.slots.get(nodeId) ?? Number.NEGATIVE_INFINITY) >= slot) return false
        this.slots.delete(nodeId)
        this.slots.set(nodeId, slot)
        if (this.slots.size > MAX_THROTTLED_NODES) this.slots.delete(this.slots.keys().next().value as string)
        return true
    }

    private async readingsOf(nodeId: string, sample: MonitorSample): Promise<MemoryReading[]> {
        const workloads = workloadMemoryReadings(sample.metrics, this.policy.maxSubjectsPerNode)
        const processes = sampleProcesses(sample)
        const hasWatchedSection = Boolean(sample.watchedProcesses && sectionIsCurrent(sample.watchedProcesses))
        if (!processes.length && !hasWatchedSection) return workloads
        const watched = await this.store.watchedProcesses(nodeId)
        if (!watched.size) return workloads
        return [...workloads, ...sampleProcessMemoryReadings(sample, watched)]
    }
}
