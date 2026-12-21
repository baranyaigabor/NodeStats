'use client'

import { Fragment, useId, useMemo, useState } from 'react'
import { LuChevronDown, LuChevronRight } from 'react-icons/lu'
import type { UptimeEvent } from '@fullstack-starter/shared'
import type { SectionPanelProps } from '../sections/section-types'
import { InsightFacts, InsightNotice, InsightPill } from '../insights/InsightParts'
import { formatDateTime, formatLatency, formatSeconds, formatSince } from '../insights/insight-format'
import { useNodeResource, type NodeResource } from '../insights/use-node-resource'
import { MISSING_VALUE, SERVER_REQUIRED_DETAIL } from '../sections/section-status-model'
import CertificateRuleAction from './CertificateRuleAction'
import DisabledCertificateRuleAction from './DisabledCertificateRuleAction'
import UptimeSparkline from './UptimeSparkline'
import { readCheckHistory, readNodeUptime, readUptimeEvents, readUptimeRules } from './uptime-client'
import {
    EVENT_VIEWS,
    HEALTH_VIEWS,
    buildRows,
    summarizeRows,
    toHistoryPoints,
    type RulesReading,
    type UptimeRow,
} from './uptime-model'
import { readUptimeChecks, type UptimeChecksReading } from './uptime-section'
import './uptime.css'
import { agentSettingsHref } from '@/lib/native/agent-settings'

/**
 * Target of the link to the uptime editor of the desktop agent settings. The local machine is only shown by the desktop
 * app, whose bundled renderer always ships with the settings page.
 */
export const UPTIME_SETTINGS_HREF = agentSettingsHref('uptime')

const HISTORY_WINDOW_MS = 86_400_000
const COLUMN_COUNT = 8

function HealthPill({ row }: { row: UptimeRow }) {
    const view = HEALTH_VIEWS[row.health]
    const detail =
        row.health === 'stale' ? `${view.detail} The agent last judged it ${row.reportedState}.` : view.detail
    return (
        <InsightPill tone={view.tone} title={detail}>
            {view.label}
        </InsightPill>
    )
}

function CertificateCell({ row }: { row: UptimeRow }) {
    const { certificate } = row
    if (certificate === undefined) {
        return <span className='insight-muted'>{row.hasCertificate ? 'Not reported' : MISSING_VALUE}</span>
    }
    const title = [
        certificate.notAfter ? `Expires ${formatDateTime(certificate.notAfter)}` : undefined,
        certificate.error,
    ]
        .filter(Boolean)
        .join('. ')
    return (
        <InsightPill tone={certificate.tone} title={title || undefined}>
            {certificate.label}
        </InsightPill>
    )
}

function CheckDetails({
    nodeId,
    row,
    nowMs,
    active,
    local,
}: {
    nodeId: string
    row: UptimeRow
    nowMs: number
    active: boolean
    local: boolean
}) {
    const { serverId } = row
    const history = useNodeResource(
        ['uptime-history', nodeId, serverId ?? ''],
        (signal) => readCheckHistory(nodeId, serverId ?? '', Date.now(), signal),
        { enabled: active && serverId !== undefined },
    )
    const points = useMemo(() => toHistoryPoints(history.value?.results ?? []), [history.value])
    return (
        <div className='insight-stack'>
            <InsightFacts
                facts={[
                    {
                        label: 'Interval',
                        value: row.intervalSeconds ? formatSeconds(row.intervalSeconds) : MISSING_VALUE,
                    },
                    { label: 'Timeout', value: row.timeoutSeconds ? formatSeconds(row.timeoutSeconds) : MISSING_VALUE },
                    { label: 'Failure threshold', value: row.failureThreshold ?? MISSING_VALUE },
                    { label: 'Consecutive failures', value: row.consecutiveFailures ?? MISSING_VALUE },
                ]}
            />
            {row.error && (
                <InsightNotice tone='warn' title='Last failure'>
                    {row.error}
                </InsightNotice>
            )}
            {serverId === undefined && (
                <InsightNotice tone='info' title={local ? 'No stored history' : 'No stored history yet'}>
                    {local
                        ? 'The server keeps no history of this machine, so only the report of the agent is available.'
                        : 'The server has not stored this check yet, so only the live result is available.'}
                </InsightNotice>
            )}
            {serverId !== undefined && history.status === 'error' && (
                <InsightNotice tone='warn' title='The history could not be read'>
                    {history.error}
                </InsightNotice>
            )}
            {serverId !== undefined && history.status === 'ready' && points.length === 0 && (
                <InsightNotice tone='info' title='No probes in the last day' />
            )}
            {points.length > 0 && (
                <UptimeSparkline points={points} fromMs={nowMs - HISTORY_WINDOW_MS} toMs={nowMs} name={row.name} />
            )}
        </div>
    )
}

function AlertCell({
    row,
    nodeId,
    rules,
    onRuleCreated,
    local,
    noteId,
}: {
    row: UptimeRow
    nodeId: string
    rules: RulesReading
    onRuleCreated: () => void
    local: boolean
    noteId: string
}) {
    if (!row.hasCertificate) return <span className='insight-muted'>{MISSING_VALUE}</span>
    if (local) return <DisabledCertificateRuleAction describedBy={noteId} />
    return <CertificateRuleAction nodeId={nodeId} checkName={row.name} rules={rules} onCreated={onRuleCreated} />
}

function CheckRow({
    nodeId,
    row,
    nowMs,
    active,
    expanded,
    onToggle,
    rules,
    onRuleCreated,
    local,
    noteId,
}: {
    nodeId: string
    row: UptimeRow
    nowMs: number
    active: boolean
    expanded: boolean
    onToggle: () => void
    rules: RulesReading
    onRuleCreated: () => void
    local: boolean
    noteId: string
}) {
    const Chevron = expanded ? LuChevronDown : LuChevronRight
    return (
        <Fragment>
            <tr data-tone={row.health === 'down' ? 'danger' : row.health === 'stale' ? 'warn' : undefined}>
                <td className='insight-cell-wide'>
                    <button type='button' className='insight-sort' aria-expanded={expanded} onClick={onToggle}>
                        <Chevron aria-hidden='true' />
                        {row.name}
                    </button>
                    <div className='insight-muted insight-mono uptime-target'>{row.target ?? MISSING_VALUE}</div>
                </td>
                <td>
                    <HealthPill row={row} />
                </td>
                <td title={formatDateTime(row.since)}>{formatSince(row.since, nowMs)}</td>
                <td className='insight-num'>{formatLatency(row.latencyMs)}</td>
                <td className='insight-num'>{row.httpStatus ?? MISSING_VALUE}</td>
                <td>
                    <CertificateCell row={row} />
                </td>
                <td title={formatDateTime(row.checkedAt)}>{formatSince(row.checkedAt, nowMs)}</td>
                <td>
                    <AlertCell
                        row={row}
                        nodeId={nodeId}
                        rules={rules}
                        onRuleCreated={onRuleCreated}
                        local={local}
                        noteId={noteId}
                    />
                </td>
            </tr>
            {expanded && (
                <tr className='uptime-details'>
                    <td colSpan={COLUMN_COUNT}>
                        <CheckDetails nodeId={nodeId} row={row} nowMs={nowMs} active={active} local={local} />
                    </td>
                </tr>
            )}
        </Fragment>
    )
}

function EventList({ events }: { events: NodeResource<{ events: readonly UptimeEvent[] }> }) {
    const list = events.value?.events ?? []
    if (list.length === 0) return null
    return (
        <div className='insight-stack'>
            <h3 className='insight-subtitle'>Recent changes</h3>
            <ul className='uptime-events'>
                {list.map((event) => {
                    const view = EVENT_VIEWS[event.kind]
                    return (
                        <li key={event.id}>
                            <InsightPill tone={view.tone}>{view.label}</InsightPill>
                            <b>{event.checkName}</b>
                            {event.detail && <span className='insight-muted'>{event.detail}</span>}
                            <span className='insight-count' title={formatDateTime(event.at)}>
                                {formatDateTime(event.at)}
                            </span>
                        </li>
                    )
                })}
            </ul>
        </div>
    )
}

function Notes({ reading }: { reading: UptimeChecksReading }) {
    return (
        <>
            {reading.rejected.length > 0 && (
                <InsightNotice tone='warn' title={`${reading.rejected.length} configured checks cannot run`}>
                    {reading.rejected.map(({ name, reason }) => `${name}: ${reason ?? 'no reason given'}`).join('. ')}
                </InsightNotice>
            )}
            {reading.skipped > 0 && (
                <InsightNotice tone='warn' title={`${reading.skipped} entries could not be read`}>
                    These entries did not match the contract and are left out.
                </InsightNotice>
            )}
        </>
    )
}

function NoChecks({ local }: { local: boolean }) {
    return (
        <InsightNotice tone='info' title='No checks configured'>
            {local ? (
                <>
                    This machine probes nothing yet.{' '}
                    <a href={UPTIME_SETTINGS_HREF}>Add a check in the agent settings</a> to probe an HTTP or TCP target.
                </>
            ) : (
                'Add a check to the uptime table of config.toml on the host to probe an HTTP or TCP target.'
            )}
        </InsightNotice>
    )
}

function UptimeContent({
    nodeId,
    reading,
    nowMs,
    active,
    local,
}: {
    nodeId: string
    reading: UptimeChecksReading
    nowMs: number
    active: boolean
    local: boolean
}) {
    const [expanded, setExpanded] = useState<string | undefined>(undefined)
    const noteId = useId()
    const reads = active && !local
    const stored = useNodeResource(['uptime', nodeId], (signal) => readNodeUptime(nodeId, signal), { enabled: reads })
    const events = useNodeResource(['uptime-events', nodeId], (signal) => readUptimeEvents(nodeId, signal), {
        enabled: reads,
    })
    const ruleResource = useNodeResource(['uptime-rules'], (signal) => readUptimeRules(signal), { enabled: reads })
    const rules: RulesReading = { status: ruleResource.status, rules: ruleResource.value, error: ruleResource.error }
    const rows = useMemo(
        () => buildRows(reading.checks, stored.value?.checks, nowMs),
        [reading.checks, stored.value, nowMs],
    )
    const summary = summarizeRows(rows)
    return (
        <div className='insight-stack'>
            <InsightFacts
                facts={[
                    { label: 'Checks', value: summary.total },
                    { label: 'Up', value: summary.up },
                    { label: 'Down', value: summary.down },
                    { label: 'Unknown', value: summary.unknown },
                    { label: 'Stale', value: summary.stale },
                    { label: 'Certificate warnings', value: summary.certificateWarnings },
                ]}
            />
            <Notes reading={reading} />
            {local && rows.some((row) => row.hasCertificate) && (
                <div id={noteId}>
                    <InsightNotice tone='info' title='Alert rules need a server'>
                        {SERVER_REQUIRED_DETAIL}
                    </InsightNotice>
                </div>
            )}
            {rows.length === 0 && <NoChecks local={local} />}
            {rows.length > 0 && (
                <div className='insight-table-wrap'>
                    <table className='insight-table' aria-label='Uptime checks'>
                        <thead>
                            <tr>
                                <th scope='col'>Check</th>
                                <th scope='col'>State</th>
                                <th scope='col'>Since</th>
                                <th scope='col'>Latency</th>
                                <th scope='col'>HTTP</th>
                                <th scope='col'>Certificate</th>
                                <th scope='col'>Last probe</th>
                                <th scope='col'>Alert</th>
                            </tr>
                        </thead>
                        <tbody>
                            {rows.map((row) => (
                                <CheckRow
                                    key={row.name}
                                    nodeId={nodeId}
                                    row={row}
                                    nowMs={nowMs}
                                    active={active}
                                    expanded={expanded === row.name}
                                    onToggle={() =>
                                        setExpanded((current) => (current === row.name ? undefined : row.name))
                                    }
                                    rules={rules}
                                    onRuleCreated={ruleResource.reload}
                                    local={local}
                                    noteId={noteId}
                                />
                            ))}
                        </tbody>
                    </table>
                </div>
            )}
            <EventList events={events} />
        </div>
    )
}

/**
 * Uptime and certificate checks of a node: the latest result of every probe the administrator configured, the
 * state with its age, the latency, the certificate expiry in days and, per check, the history of the last day. A
 * check that stopped reporting is shown as stale and never as up. A certificate that expires soon offers the 14 day
 * alert rule of the server template, once the existing rules are known and none covers the check. The local desktop
 * machine is not a node of a server, so there the panel shows the report of the agent only: it reads nothing from
 * the server and the rule action is disabled and says what it requires.
 * @param props.sections The `uptimeChecks` section of the node.
 * @param props.nodeId Node the panel belongs to.
 * @param props.nowMs Time of this render, for the ages and the certificate days.
 * @param props.active Whether the workspace is visible, the server data is read only then.
 * @param props.local Whether the node is the local desktop machine.
 */
export default function UptimePanel({ sections, nodeId, nowMs, active, local }: SectionPanelProps) {
    const reading = readUptimeChecks(sections.uptimeChecks)
    if (reading === undefined) {
        return (
            <InsightNotice tone='warn' title='The uptime report could not be read'>
                The host sent data that does not match the contract of the section.
            </InsightNotice>
        )
    }
    return <UptimeContent nodeId={nodeId} reading={reading} nowMs={nowMs} active={active} local={Boolean(local)} />
}
