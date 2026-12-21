'use client'

import { useMemo, useState } from 'react'
import type { NodeAuditEvents } from '@fullstack-starter/shared'
import type { SectionPanelProps } from '../sections/section-types'
import {
    InsightFacts,
    InsightNotice,
    InsightPill,
    SectionGapNotice,
    SourceStatusNotice,
} from '../insights/InsightParts'
import { formatDateTime, formatSeconds, formatSince } from '../insights/insight-format'
import { AgentSettingsLink } from '@/components/desktop/AgentSettingsLink'
import { explainMissingSection, readPolicyFlag } from '../insights/opt-in'
import { localAgentOf } from './local-agent'
import { useNodeResource, type NodeResource } from '../insights/use-node-resource'
import { MISSING_VALUE } from '../sections/section-status-model'
import AuditRulesBlock from './AuditRulesBlock'
import AuditTimeline from './AuditTimeline'
import { readAuditHistory } from './audit-client'
import {
    AUDIT_RANGES,
    AUDIT_SERVICE_OPTIONS,
    DEFAULT_AUDIT_RANGE,
    EVERY_SERVICE,
    buildTimeline,
    countersUnconfirmed,
    coverageView,
    deliversCounters,
    eventsReasonView,
    filterByService,
    kindView,
    parseServiceFilter,
    remoteSessionCount,
    topSources,
    totalsByKind,
    windowOf,
    type AuditCounter,
    type AuditRange,
    type AuditServiceFilter,
    type CounterSource,
} from './audit-model'
import {
    readAuthEvents,
    type AuthEventsReading,
    type AuthSessionReading,
    type AuthSessionsReading,
} from './network-sections'
import './network.css'

const MS_PER_MINUTE = 60_000

type CounterOrigin = 'server' | 'agent'

interface CounterSet {
    readonly origin: CounterOrigin
    readonly counters: readonly AuditCounter[]
    readonly truncated: boolean
}

function chooseCounters(
    history: NodeResource<NodeAuditEvents>,
    reading: AuthEventsReading,
    service: AuditServiceFilter,
): CounterSet {
    const stored = history.value
    if (stored !== undefined && stored.state !== null) {
        return { origin: 'server', counters: stored.buckets, truncated: stored.truncated }
    }
    return { origin: 'agent', counters: filterByService(reading.events, service), truncated: false }
}

function agentSource(reading: AuthEventsReading): CounterSource {
    return { status: reading.eventsStatus, reason: reading.eventsReason }
}

function storedSource(history: NodeResource<NodeAuditEvents>): CounterSource | undefined {
    const state = history.value?.state
    return state ? { status: state.eventsStatus, reason: state.eventsReason } : undefined
}

function isUnconfirmed(reading: AuthEventsReading, history: NodeResource<NodeAuditEvents>): boolean {
    const stored = storedSource(history)
    return countersUnconfirmed(agentSource(reading)) || (stored !== undefined && countersUnconfirmed(stored))
}

function windowLabel(reading: AuthEventsReading): string {
    return reading.windowSeconds === undefined ? 'the report' : formatSeconds(reading.windowSeconds)
}

function countedEvents(reading: AuthEventsReading): number {
    return reading.events.reduce((sum, event) => sum + event.count, 0)
}

function SourceBar({ reading, nowMs }: { reading: AuthEventsReading; nowMs: number }) {
    const coverage = coverageView(reading.coverage)
    return (
        <div className='insight-toolbar'>
            <InsightPill tone={reading.coverage === 'none' ? 'danger' : 'ok'} title={coverage.detail}>
                Source: {coverage.label}
            </InsightPill>
            {Object.entries(reading.sourceStatus).map(([source, status]) => (
                <InsightPill
                    key={source}
                    tone={status === 'ok' ? 'ok' : 'warn'}
                    title={`State of the ${source} source`}
                >
                    {source}: {status}
                </InsightPill>
            ))}
            {reading.lastOkAt && (
                <span className='insight-count'>last good read {formatSince(reading.lastOkAt, nowMs)}</span>
            )}
        </div>
    )
}

function RangePicker({ range, onChange }: { range: AuditRange; onChange: (range: AuditRange) => void }) {
    return (
        <div className='insight-seg' role='group' aria-label='History window'>
            {AUDIT_RANGES.map((option) => (
                <button
                    key={option.id}
                    type='button'
                    aria-pressed={option.id === range.id}
                    onClick={() => onChange(option)}
                >
                    {option.label}
                </button>
            ))}
        </div>
    )
}

function LocalHistoryNote() {
    return (
        <span className='insight-count'>
            The server keeps no history of this machine. Showing the last report of the agent.
        </span>
    )
}

function ServicePicker({
    service,
    onChange,
}: {
    service: AuditServiceFilter
    onChange: (service: AuditServiceFilter) => void
}) {
    return (
        <label className='audit-service-filter'>
            Service
            <select
                className='insight-select'
                aria-label='Service'
                value={service}
                onChange={(event) => onChange(parseServiceFilter(event.target.value))}
            >
                {AUDIT_SERVICE_OPTIONS.map(({ value, label }) => (
                    <option key={value} value={value}>
                        {label}
                    </option>
                ))}
            </select>
        </label>
    )
}

function Legend({ kinds }: { kinds: readonly string[] }) {
    return (
        <ul className='audit-legend' aria-label='Event kinds'>
            {kinds.map((kind) => (
                <li key={kind}>
                    <span className='audit-swatch' style={{ background: kindView(kind).color }} aria-hidden='true' />
                    {kindView(kind).label}
                </li>
            ))}
        </ul>
    )
}

function UnconfirmedPill() {
    return (
        <InsightPill
            tone='warn'
            title='The agent does not vouch for these counts. A source that is not ok or a reading position that cannot be saved can make them incomplete.'
        >
            Unconfirmed counts
        </InsightPill>
    )
}

function TotalsTable({ counters, unconfirmed }: { counters: readonly AuditCounter[]; unconfirmed: boolean }) {
    const totals = useMemo(() => totalsByKind(counters), [counters])
    if (totals.length === 0) return null
    return (
        <div className='insight-table-wrap'>
            <table
                className='insight-table'
                aria-label={unconfirmed ? 'Events by kind, unconfirmed counts' : 'Events by kind'}
                data-unconfirmed={unconfirmed ? '' : undefined}
            >
                <thead>
                    <tr>
                        <th scope='col'>Event</th>
                        <th scope='col'>Total</th>
                        <th scope='col'>By service</th>
                    </tr>
                </thead>
                <tbody>
                    {totals.map(({ kind, total, services }) => {
                        const view = kindView(kind)
                        return (
                            <tr
                                key={kind}
                                data-tone={view.tone === 'danger' || view.tone === 'warn' ? view.tone : undefined}
                            >
                                <td>{view.label}</td>
                                <td className='insight-num'>{total}</td>
                                <td className='insight-muted'>
                                    {services.map(({ service, count }) => `${service} ${count}`).join(' · ')}
                                </td>
                            </tr>
                        )
                    })}
                </tbody>
            </table>
        </div>
    )
}

function SessionRow({ session, nowMs }: { session: AuthSessionReading; nowMs: number }) {
    return (
        <tr>
            <td className='insight-num'>{session.id}</td>
            <td>{session.user ?? <span className='insight-unknown'>not shared</span>}</td>
            <td>{session.type ?? MISSING_VALUE}</td>
            <td>
                {session.remote === undefined ? MISSING_VALUE : session.remote ? 'Remote' : 'Local'}
                {session.remoteHost && <span className='insight-muted'> {session.remoteHost}</span>}
            </td>
            <td>{session.service ?? MISSING_VALUE}</td>
            <td>{session.state ?? MISSING_VALUE}</td>
            <td title={formatDateTime(session.startedAt)}>{formatSince(session.startedAt, nowMs)}</td>
        </tr>
    )
}

function SessionsBlock({ sessions, nowMs }: { sessions: AuthSessionsReading; nowMs: number }) {
    const listed = sessions.items.length
    const unlisted = Math.max(0, (sessions.total ?? listed) - listed)
    return (
        <div className='insight-stack'>
            <h3 className='insight-subtitle'>Active sessions</h3>
            <SourceStatusNotice status={sessions.status} subject='Sessions' />
            {listed > 0 && (
                <div className='insight-table-wrap'>
                    <table className='insight-table' aria-label='Active sessions'>
                        <thead>
                            <tr>
                                <th scope='col'>Session</th>
                                <th scope='col'>User</th>
                                <th scope='col'>Type</th>
                                <th scope='col'>From</th>
                                <th scope='col'>Service</th>
                                <th scope='col'>State</th>
                                <th scope='col'>Since</th>
                            </tr>
                        </thead>
                        <tbody>
                            {sessions.items.map((session) => (
                                <SessionRow key={session.id} session={session} nowMs={nowMs} />
                            ))}
                        </tbody>
                    </table>
                </div>
            )}
            {listed === 0 && sessions.status === 'ok' && (
                <InsightNotice tone='info' title='No active sessions'>
                    The host reports no logged in session{sessions.source ? ` (${sessions.source})` : ''}.
                </InsightNotice>
            )}
            {unlisted > 0 && (
                <InsightNotice tone='info' title={`${unlisted} more sessions are not in this list`}>
                    The agent bounds the list. The total it counted is {sessions.total}.
                </InsightNotice>
            )}
        </div>
    )
}

function TopSourcesBlock({ reading, local }: { reading: AuthEventsReading; local: boolean }) {
    const { users, addresses } = useMemo(() => topSources(reading), [reading])
    if (!reading.includeSources) {
        return (
            <InsightNotice tone='info' title='User names and addresses are not shared'>
                By default only the kind, the service, the time and the count leave the host. The administrator of the
                host can set include_sources in the audit table of config.toml to see who is behind failed logins.
                {local && (
                    <>
                        {' '}
                        <AgentSettingsLink group='audit' />
                    </>
                )}
            </InsightNotice>
        )
    }
    if (users.length === 0 && addresses.length === 0) return null
    return (
        <div className='insight-stack'>
            <h3 className='insight-subtitle'>Behind failed logins (agent report)</h3>
            <InsightFacts
                facts={[
                    ...users.map(({ name, count }) => ({ label: `user ${name}`, value: count })),
                    ...addresses.map(({ name, count }) => ({ label: `from ${name}`, value: count })),
                ]}
            />
        </div>
    )
}

function HistoryNotes({ history, set }: { history: NodeResource<NodeAuditEvents>; set: CounterSet }) {
    return (
        <>
            {history.status === 'error' && (
                <InsightNotice tone='warn' title='The stored history could not be read'>
                    {history.error} Showing the last 24 hours the agent reported.
                </InsightNotice>
            )}
            {history.value?.state?.stale && (
                <InsightNotice tone='warn' title='The stored history is stale'>
                    The server has not received a report from this host for a while, so the newest hours are missing.
                </InsightNotice>
            )}
            {set.truncated && (
                <InsightNotice tone='info' title='The list is cut'>
                    The server returns a bounded number of rows. Pick a shorter window to see every bar.
                </InsightNotice>
            )}
        </>
    )
}

function Events({
    reading,
    history,
    range,
    service,
    nowMs,
    awaitingHistory,
}: {
    reading: AuthEventsReading
    history: NodeResource<NodeAuditEvents>
    range: AuditRange
    service: AuditServiceFilter
    nowMs: number
    awaitingHistory: boolean
}) {
    const set = chooseCounters(history, reading, service)
    const unconfirmed = isUnconfirmed(reading, history)
    const minute = Math.floor(nowMs / MS_PER_MINUTE)
    const timeline = useMemo(
        () => buildTimeline(set.counters, range, windowOf(range, minute * MS_PER_MINUTE)),
        [set.counters, range, minute],
    )
    return (
        <>
            <HistoryNotes history={history} set={set} />
            {set.counters.length === 0 && awaitingHistory && (
                <p className='insight-muted' role='status'>
                    Loading the stored history…
                </p>
            )}
            {set.counters.length === 0 && !awaitingHistory && (
                <InsightNotice
                    tone='info'
                    title={
                        service === EVERY_SERVICE
                            ? 'No authentication events in this window'
                            : `No authentication events of ${service} in this window`
                    }
                >
                    The source is readable and counted nothing
                    {service === EVERY_SERVICE ? '' : ' for this service'}. This is a real zero.
                </InsightNotice>
            )}
            {set.counters.length > 0 && (
                <>
                    {unconfirmed && <UnconfirmedPill />}
                    <AuditTimeline timeline={timeline} />
                    <Legend kinds={timeline.kinds} />
                    <TotalsTable counters={set.counters} unconfirmed={unconfirmed} />
                </>
            )}
        </>
    )
}

function EventsReasonNotice({ reason }: { reason: string }) {
    const view = eventsReasonView(reason)
    return (
        <InsightNotice tone='warn' title={view.title}>
            {view.detail}
        </InsightNotice>
    )
}

function AuditContent({
    nodeId,
    reading,
    nowMs,
    active,
    local,
}: {
    nodeId: string
    reading: AuthEventsReading
    nowMs: number
    active: boolean
    local: boolean
}) {
    const [range, setRange] = useState<AuditRange>(DEFAULT_AUDIT_RANGE)
    const [service, setService] = useState<AuditServiceFilter>(EVERY_SERVICE)
    const history = useNodeResource(
        ['audit-events', nodeId, range.id, service],
        (signal) => readAuditHistory(nodeId, range, Date.now(), service, signal),
        { enabled: active && !local },
    )
    const delivers = deliversCounters(agentSource(reading))
    const unconfirmed = isUnconfirmed(reading, history)
    const remote = remoteSessionCount(reading)
    return (
        <div className='insight-stack'>
            <SourceBar reading={reading} nowMs={nowMs} />
            <SourceStatusNotice status={reading.eventsStatus} subject='Login events' />
            {reading.eventsReason && <EventsReasonNotice reason={reading.eventsReason} />}
            <InsightFacts
                facts={[
                    { label: 'Sessions', value: reading.sessions?.total ?? MISSING_VALUE },
                    { label: 'Remote sessions', value: remote ?? MISSING_VALUE },
                    {
                        label: `Counted in ${windowLabel(reading)}${delivers && unconfirmed ? ' (unconfirmed)' : ''}`,
                        value: delivers ? countedEvents(reading) : MISSING_VALUE,
                    },
                    { label: 'Older buckets dropped', value: reading.eventsDropped ?? MISSING_VALUE },
                ]}
            />
            {delivers && reading.coverage !== 'none' && (
                <>
                    <div className='insight-toolbar'>
                        {local ? <LocalHistoryNote /> : <RangePicker range={range} onChange={setRange} />}
                        <ServicePicker service={service} onChange={setService} />
                    </div>
                    <Events
                        reading={reading}
                        history={history}
                        range={range}
                        service={service}
                        nowMs={nowMs}
                        awaitingHistory={!local && history.status === 'loading'}
                    />
                </>
            )}
            {reading.sessions && <SessionsBlock sessions={reading.sessions} nowMs={nowMs} />}
            <TopSourcesBlock reading={reading} local={local} />
            <AuditRulesBlock
                nodeId={nodeId}
                source={agentSource(reading)}
                coverage={reading.coverage}
                active={active}
                local={local}
            />
            {reading.skippedEvents > 0 && (
                <InsightNotice tone='warn' title={`${reading.skippedEvents} counters could not be read`}>
                    These entries did not match the contract and are left out.
                </InsightNotice>
            )}
        </div>
    )
}

/**
 * Login and audit events of a node on Linux, macOS or Windows: where the events come from, the aggregated counters
 * over time from the history the server keeps, for every service or for one such as `rdp`, and the active sessions. A
 * source the agent may not read is shown as not readable and never as an empty result, and a cleared event log stands
 * out. The failed login rules that cover the node can be added, changed, switched off and deleted. User names and
 * addresses appear only when the host opted in to share them. The inventory is opt-in, so a host that has it switched
 * off gets the setting to change.
 * @param props.sections The `authEvents` section of the node.
 * @param props.capabilities Capability view of the node, which tells the `allow_audit_events` policy flag apart from a host that never reported.
 * @param props.nodeId Node the panel belongs to.
 * @param props.nowMs Time of this render, for the ages and the window.
 * @param props.active Whether the workspace is visible, the history and the rules are read only then.
 * @param props.local Whether the node is the local desktop machine. The server keeps no history of it and holds no
 * rules for it, so the panel shows the report of the agent and the rules block says what it requires.
 */
export default function AuditEventsPanel({ sections, nodeId, nowMs, active, local, capabilities }: SectionPanelProps) {
    const reading = readAuthEvents(sections.authEvents)
    const gap = explainMissingSection({
        section: sections.authEvents,
        capability: 'auditEvents',
        flag: readPolicyFlag(capabilities, 'auditEvents'),
        subject: 'Audit events',
        deniedHint:
            'The agent is not allowed to read the login sources of this host. On Linux give it access to the journal, on Windows run nodestats setup --audit-log-access or add its account to Event Log Readers, on macOS run it as an administrator.',
        unsupportedHint: 'The agent has no event source it can use on this host.',
        localAgent: localAgentOf(local),
    })
    if (gap) return <SectionGapNotice explanation={gap} />
    if (reading === undefined) {
        return (
            <InsightNotice tone='warn' title='The audit report could not be read'>
                The host sent data that does not match the contract of the section.
            </InsightNotice>
        )
    }
    return <AuditContent nodeId={nodeId} reading={reading} nowMs={nowMs} active={active} local={Boolean(local)} />
}
