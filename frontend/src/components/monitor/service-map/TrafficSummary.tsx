import type { TrafficSummary as TrafficSummaryData } from '@fullstack-starter/shared'
import { InsightFacts, InsightPill } from '../insights/InsightParts'
import { trafficOutcomes } from './map-traffic'

/**
 * How the established connections of one sample ended up: read, attributed to an observed edge, inbound, internal,
 * not attributable and ambiguous. A lower bound is marked, because a limit cut the read.
 * @param props.summary The traffic summary of the agent.
 */
export default function TrafficSummary({ summary }: { summary: TrafficSummaryData }) {
    return (
        <div className='insight-stack' role='group' aria-label='Connection sample'>
            <div className='insight-toolbar'>
                <InsightPill tone='muted' title='Where the connections were read from'>
                    Source: {summary.method}
                </InsightPill>
                <InsightPill
                    tone={summary.attribution === 'supported' ? 'ok' : 'muted'}
                    title='Whether a connection can be told to a workload on this platform'
                >
                    Attribution: {summary.attribution}
                </InsightPill>
                {summary.truncated && (
                    <InsightPill tone='warn' title='A limit cut the read, so the counts are a lower bound.'>
                        Lower bound
                    </InsightPill>
                )}
            </div>
            <InsightFacts facts={trafficOutcomes(summary)} />
        </div>
    )
}
