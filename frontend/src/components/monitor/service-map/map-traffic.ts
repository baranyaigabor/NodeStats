/**
 * The observed traffic of a service map: the summary of the established TCP connections the agent read,
 * the access it had to them and the connection count of every observed edge. The sample is opt-in, so a map without it
 * says why: the policy is off, the platform has no source or the agent may not read the connections. An empty window
 * is a measurement, an unreadable source is not, and the two are never worded alike.
 * @module
 */
import type { NodeServiceMap, ServiceMapAccess, TrafficSummary } from '@fullstack-starter/shared'
import type { AgentSettingsGroupId } from '@/lib/native/agent-settings'
import { OPT_IN_CONFIG_KEYS, OPT_IN_SETTINGS_GROUPS, type PolicyFlag } from '../insights/opt-in'
import { isCurrentMap } from './map-model'

/** What the graph of a map says about observed traffic. */
export interface TrafficReading {
    /** Whether the agent could read the connections, `null` for a graph that does not say. */
    readonly access: ServiceMapAccess | null
    readonly summary: TrafficSummary | null
    /** Whether the graph is not the current one. A stale sample is not shown as the present one. */
    readonly stale: boolean
}

/**
 * Reads the traffic fields of the graph of a map. The server keeps them with the graph, so the canonical map and the
 * live report of the agent say the same thing.
 * @param map The map of the node.
 * @returns The reading, or `undefined` for a map without a graph.
 */
export function readTraffic(map: NodeServiceMap): TrafficReading | undefined {
    if (map.graph === null) return undefined
    return { access: map.graph.trafficAccess, summary: map.graph.traffic, stale: !isCurrentMap(map) }
}

/** A sentence about the observed traffic with the weight it deserves. */
export interface TrafficNote {
    readonly tone: 'info' | 'warn' | 'danger'
    readonly title: string
    readonly detail: string
    /** Group of the desktop agent settings that switches the reading on. Set only for the local desktop machine. */
    readonly settings?: AgentSettingsGroupId
}

/** What the note needs to know about the map and the policy. */
export interface TrafficNoteInput {
    readonly traffic: TrafficReading | undefined
    readonly flag: PolicyFlag
    readonly hasObserved: boolean
    readonly hasEdges: boolean
    /** Whether the map is the one of the local desktop machine, whose agent has settings in the app. */
    readonly local?: boolean
}

const STALE_SENTENCE = ' This is the last report of the agent, which is stale.'
const SAMPLE_SENTENCE =
    'Edges come from the TCP connections that were established at the moment of the read. A connection that opened and closed between two reads is not in it, and the counts are connections, never requests, errors or bytes.'

function describeUnavailable(flag: PolicyFlag, hasConfiguredOnly: boolean, local: boolean): TrafficNote | undefined {
    switch (flag) {
        case 'off':
            return {
                tone: 'info',
                title: 'Observed edges are switched off',
                detail: `Reading established connections is opt-in and the policy of this host does not allow it, so every edge is configured. Set ${OPT_IN_CONFIG_KEYS.trafficSummary} = true in the config.toml of the agent (policy capability trafficSummary). The agent reads the file again within seconds, so it needs no restart.`,
                ...(local ? { settings: OPT_IN_SETTINGS_GROUPS.trafficSummary } : {}),
            }
        case 'on':
            return {
                tone: 'info',
                title: 'No connection source on this platform',
                detail: 'The policy allows observed edges, but the agent has no source of established connections here, so every edge is configured.',
            }
        case 'unreported':
        case 'legacy':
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
export function describeTraffic({
    traffic,
    flag,
    hasObserved,
    hasEdges,
    local = false,
}: TrafficNoteInput): TrafficNote | undefined {
    const access = traffic?.access ?? null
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
            return describeUnavailable(flag, hasEdges && !hasObserved, local)
        case null:
            return describeUnavailable(flag === 'on' ? 'unreported' : flag, hasEdges && !hasObserved, local)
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
