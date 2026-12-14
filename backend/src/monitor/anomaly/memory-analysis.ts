import { Injectable } from '@nestjs/common'
import type { MemoryGrowthConfig, MemorySubject } from '@fullstack-starter/shared'
import { assessMemoryGrowth, type FitParameters, type MemoryAssessment, type MemoryPoint } from './memory-fit.js'
import { fitParameters } from './memory-observation.js'
import { MemoryHistory } from './memory-history.js'
import { MemorySeriesStore } from './memory-series.store.js'

/** Verdict of one series of one node, with the points of the window it was computed from. */
export type SubjectAssessment = {
    subject: MemorySubject
    points: MemoryPoint[]
    assessment: MemoryAssessment
    parameters: FitParameters
}

/** Reads the stored series of a node and judges each of them against an account rule. */
@Injectable()
export class MemoryAnalysis {
    constructor(
        private readonly store: MemorySeriesStore,
        private readonly history: MemoryHistory,
    ) {}

    /**
     * Judges every series of a node.
     * @param nodeId Node to evaluate.
     * @param config Rule settings of the account.
     * @param now Epoch milliseconds of the evaluation.
     */
    async assessNode(nodeId: string, config: MemoryGrowthConfig, now: number): Promise<SubjectAssessment[]> {
        const parameters = fitParameters(config, this.history.policy)
        const series = await this.store.loadNode(nodeId, now - parameters.windowMs, now, this.history.policy)
        return series.map(({ subject, points }) => ({
            subject,
            points,
            parameters,
            assessment: assessMemoryGrowth(points, parameters, now),
        }))
    }
}
