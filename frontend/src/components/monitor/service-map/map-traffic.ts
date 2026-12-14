/**
 * The observed traffic of the `serviceMap` section: the summary of the established TCP connections the agent read,
 * the access it had to them and the connection count of every observed edge. The sample is opt-in, so a map without it
 * says why: the policy is off, the platform has no source or the agent may not read the connections. An empty window
 * is a measurement, an unreadable source is not, and the two are never worded alike.
 * @module
 */
import {
    WorkloadServiceMapEdgeSchema,
    WorkloadServiceMapSectionSchema,
    type TrafficSummary,
    type WorkloadAccess,
} from '@fullstack-starter/shared'
import { parseSectionPayload } from '@/lib/monitor/sections/section-payload'
import type { NodeSection } from '@/lib/monitor/sections/section-model'
import { OPT_IN_CONFIG_KEYS, type PolicyFlag } from '../insights/opt-in'
import { parseEntries } from '../insights/tolerant'
import { edgeKey } from './graph-layout'

/** What the live `serviceMap` section says about observed traffic. */
export interface TrafficReading {
    /** Whether the agent could read the connections, `undefined` for an agent that does not say. */
    readonly access: WorkloadAccess | undefined
    readonly summary: TrafficSummary | undefined
    /** Established connections per observed edge, keyed by the identity of the edge. */
    readonly connections: ReadonlyMap<string, number>
    /** Whether the report is older than the current one. A stale sample is not shown as the present one. */
    readonly stale: boolean
}

/** A reading without any observed traffic, for a map that has none. */
export const NO_CONNECTIONS: ReadonlyMap<string, number> = new Map()

/**
 * Reads the traffic fields of the live `serviceMap` section.
 * @param section The section of the node, or `undefined` while it loads.
 * @returns The reading, or `undefined` when the section carries no data.
 */
export function readTraffic(section: NodeSection | undefined): TrafficReading | undefined {
    const wire = parseSectionPayload(section, WorkloadServiceMapSectionSchema)
    if (section === undefined || wire === undefined) return undefined
    const connections = new Map<string, number>()
    for (const edge of parseEntries(WorkloadServiceMapEdgeSchema, wire.edges).entries) {
        if (edge.type === 'observed' && edge.connections !== undefined) connections.set(edgeKey(edge), edge.connections)
    }
    return {
        access: wire.trafficAccess,
        summary: wire.traffic,
        connections,
        stale: section.freshness !== 'current',
    }
}

/** A sentence about the observed traffic with the weight it deserves. */
export interface TrafficNote {
    readonly tone: 'info' | 'warn' | 'danger'
    readonly title: string
    readonly detail: string
}

/** What the note needs to know about the map and the policy. */
export interface TrafficNoteInput {
    readonly traffic: TrafficReading | undefined
    readonly flag: PolicyFlag
    readonly hasObserved: boolean
    readonly hasEdges: boolean
}

const STALE_SENTENCE = ' This is the last report of the agent, which is stale.'
const SAMPLE_SENTENCE =
    'Edges come from the TCP connections that were established at the moment of the read. A connection that opened and closed between two reads is not in it, and the counts are connections, never requests, errors or bytes.'

function describeUnavailable(flag: PolicyFlag, hasConfiguredOnly: boolean): TrafficNote | undefined {
    switch (flag) {
        case 'off':
            return {
                tone: 'info',
                title: 'Observed edges are switched off',
                detail: `Reading established connections is opt-in and the policy of this host does not allow it, so every edge is configured. Set ${OPT_IN_CONFIG_KEYS.trafficSummary} = true in the config.toml of the agent (policy capability trafficSummary) and restart it.`,
            }
        case 'on':
            return {
                tone: 'info',
                title: 'No connection source on this platform',
                detail: 'The policy allows observed edges, but the agent has no source of established connections here, so every edge is configured.',
            }
        case 'unreported':
            return hasConfiguredOnly
                ? {
                      tone: 'info',
                      title: 'Configured connections only',
                      detail: 'No measured traffic source reported, so no edge carries counts.',
                  }
                : undefined
        default: {
            const unreachable: never = flag
            return unreachable
        }
    }
}

function describeAvailable(summary: TrafficSummary, stale: boolean): TrafficNote {
    const suffix = stale ? STALE_SENTENCE : ''
    if (summary.attribution === 'unsupported') {
        return {
            tone: 'info',
            title: 'Connections cannot be attributed to workloads here',
            detail: `${summary.connections} established connections of the machine were counted as unattributed (${summary.method}). Containers live in a virtual machine on this platform, so no observed edge is drawn, which is not an empty map.${suffix}`,
        }
    }
    if (summary.connections === 0) {
        return {
            tone: 'info',
            title: 'No established connection at the time of the read',
            detail: `Observed edges are empty because the window was empty, not because the source was unreadable.${suffix}`,
        }
    }
    const unplaced = summary.unattributed + summary.ambiguous
    const lowerBound = summary.truncated ? ' A limit cut the read, so the counts are a lower bound.' : ''
    const unplacedSentence =
        unplaced > 0 ? ` ${unplaced} connections could not be told to a workload and draw no edge.` : ''
    return {
        tone: summary.truncated || unplaced > 0 ? 'warn' : 'info',
        title: 'Observed edges are a sample',
        detail: `${SAMPLE_SENTENCE}${unplacedSentence}${lowerBound}${suffix}`,
    }
}

/**
 * Explains the state of the observed traffic of a map.
 * @param input The traffic reading, the policy flag of the capability and what the map shows.
 * @returns The note, or `undefined` when there is nothing to add.
 */
export function describeTraffic({ traffic, flag, hasObserved, hasEdges }: TrafficNoteInput): TrafficNote | undefined {
    const access = traffic?.access
    switch (access) {
        case 'available':
            return traffic?.summary ? describeAvailable(traffic.summary, traffic.stale) : undefined
        case 'denied':
            return {
                tone: 'danger',
                title: 'Connections are not readable',
                detail: 'The agent may not read the connection tables of this host. No observed edge is drawn, which is not an empty window.',
            }
        case 'unavailable':
            return {
                tone: 'warn',
                title: 'Connections are unavailable',
                detail: 'The agent could not reach its source of connections. No observed edge is drawn, which is not an empty window.',
            }
        case 'unknown':
            return {
                tone: 'warn',
                title: 'Connections could not be read',
                detail: 'The agent failed to read the connections for a reason it did not name. No observed edge is drawn, which is not an empty window.',
            }
        case 'unsupported':
            return describeUnavailable(flag, hasEdges && !hasObserved)
        case undefined:
            return describeUnavailable(flag === 'on' ? 'unreported' : flag, hasEdges && !hasObserved)
        default: {
            const unreachable: never = access
            return unreachable
        }
    }
}

/** One number of the traffic summary. */
export interface TrafficOutcome {
    readonly label: string
    readonly value: number
}

/**
 * How the established connections of the sample ended up. Every connection is in exactly one of the five outcomes.
 * @param summary The traffic summary of the agent.
 */
export function trafficOutcomes(summary: TrafficSummary): TrafficOutcome[] {
    return [
        { label: 'Connections read', value: summary.connections },
        { label: 'Attributed', value: summary.attributed },
        { label: 'Inbound', value: summary.inbound },
        { label: 'Internal', value: summary.internal },
        { label: 'Unattributed', value: summary.unattributed },
        { label: 'Ambiguous', value: summary.ambiguous },
        { label: 'Workloads not readable', value: summary.unobserved },
    ]
}

/**
 * The connection count of an observed edge as text.
 * @param count Established connections the edge was seen with.
 */
export function connectionsLabel(count: number): string {
    return `${count} ${count === 1 ? 'connection' : 'connections'} sampled`
}
