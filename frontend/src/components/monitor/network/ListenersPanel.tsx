'use client'

import { useMemo, useState } from 'react'
import { LuSearch } from 'react-icons/lu'
import type { SectionPanelProps } from '../sections/section-types'
import {
    InsightFacts,
    InsightNotice,
    InsightPill,
    SectionGapNotice,
    SourceStatusNotice,
} from '../insights/InsightParts'
import { SortableHeader } from '../insights/SortableHeader'
import { explainMissingSection, readPolicyFlag } from '../insights/opt-in'
import { localAgentOf } from './local-agent'
import { parseOption } from '../insights/options'
import { nextSort } from '../insights/sorting'
import {
    DEFAULT_LISTENER_SORT,
    EXPOSURE_VIEWS,
    FAMILY_FILTERS,
    NO_LISTENER_FILTER,
    PROTOCOL_FILTERS,
    UNKNOWN_OWNER_KEY,
    describeCoverage,
    filterListeners,
    groupByProcess,
    ownerLabel,
    sortListeners,
    summarizeListeners,
    toListenerRows,
    unlistedCount,
    type ListenerFilter,
    type ListenerRow,
    type ListenerSort,
    type ListenerSortKey,
    type OwnerView,
    type ProcessGroup,
} from './listeners-model'
import { readListeners, type ListenersReading } from './network-sections'

const COLUMNS: readonly { key: ListenerSortKey; label: string }[] = [
    { key: 'port', label: 'Port' },
    { key: 'protocol', label: 'Protocol' },
    { key: 'address', label: 'Bind address' },
    { key: 'exposure', label: 'Reachable from' },
    { key: 'owner', label: 'Process' },
]
const COLUMN_COUNT = COLUMNS.length

function OwnerCell({ row }: { row: ListenerRow }) {
    if (row.owners.length === 0) {
        return (
            <span className='insight-unknown' title='The agent could not attribute this socket to a process.'>
                Owner not visible
            </span>
        )
    }
    return (
        <>
            {row.owners.map((owner, index) => (
                <span key={owner.key}>
                    {index > 0 && ', '}
                    <OwnerName owner={owner} />
                </span>
            ))}
            {row.ownersTruncated && <span className='insight-muted'> and more</span>}
        </>
    )
}

function OwnerName({ owner }: { owner: OwnerView }) {
    const title = owner.started ? `Process start identity ${owner.started}` : 'Start identity not reported'
    return <span title={title}>{ownerLabel(owner)}</span>
}

function ListenerRowView({ row }: { row: ListenerRow }) {
    const exposure = EXPOSURE_VIEWS[row.exposure]
    return (
        <tr data-tone={row.exposure === 'all-interfaces' ? 'warn' : undefined}>
            <td className='insight-num'>{row.port}</td>
            <td>
                {row.protocol.toUpperCase()}{' '}
                <span className='insight-muted'>{row.family === 'ipv4' ? 'IPv4' : 'IPv6'}</span>
            </td>
            <td className='insight-num'>{row.address}</td>
            <td>
                <InsightPill tone={exposure.tone} title={exposure.detail}>
                    {exposure.label}
                </InsightPill>
            </td>
            <td className='insight-cell-wide'>
                <OwnerCell row={row} />
            </td>
        </tr>
    )
}

function GroupHeader({ group }: { group: ProcessGroup }) {
    return (
        <tr className='insight-group-row'>
            <th scope='colgroup' colSpan={COLUMN_COUNT} data-unknown={group.unknownOwner || undefined}>
                {group.label}
                <span className='insight-count'> · {group.rows.length}</span>
            </th>
        </tr>
    )
}

function ListenerTable({
    rows,
    grouped,
    sort,
    onSort,
}: {
    rows: readonly ListenerRow[]
    grouped: boolean
    sort: ListenerSort
    onSort: (key: ListenerSortKey) => void
}) {
    const groups = useMemo(() => (grouped ? groupByProcess(rows) : []), [grouped, rows])
    return (
        <div className='insight-table-wrap'>
            <table className='insight-table' aria-label='Listening ports'>
                <thead>
                    <tr>
                        {COLUMNS.map(({ key, label }) => (
                            <SortableHeader
                                key={key}
                                label={label}
                                direction={sort.key === key ? sort.direction : undefined}
                                onSort={() => onSort(key)}
                            />
                        ))}
                    </tr>
                </thead>
                {grouped ? (
                    groups.map((group) => (
                        <tbody key={group.key} data-group={group.key === UNKNOWN_OWNER_KEY ? 'unknown' : 'process'}>
                            <GroupHeader group={group} />
                            {group.rows.map((row) => (
                                <ListenerRowView key={`${group.key}/${row.key}`} row={row} />
                            ))}
                        </tbody>
                    ))
                ) : (
                    <tbody>
                        {rows.map((row) => (
                            <ListenerRowView key={row.key} row={row} />
                        ))}
                    </tbody>
                )}
            </table>
        </div>
    )
}

function ListenerToolbar({
    filter,
    onFilter,
    grouped,
    onGrouped,
    shown,
    total,
}: {
    filter: ListenerFilter
    onFilter: (filter: ListenerFilter) => void
    grouped: boolean
    onGrouped: (grouped: boolean) => void
    shown: number
    total: number
}) {
    return (
        <div className='insight-toolbar' role='search'>
            <label className='insight-field'>
                <LuSearch aria-hidden='true' />
                <span className='sr-only'>Filter listening ports</span>
                <input
                    type='search'
                    value={filter.query}
                    placeholder='Port, address or process'
                    onChange={(event) => onFilter({ ...filter, query: event.target.value })}
                />
            </label>
            <select
                className='insight-select'
                aria-label='Protocol'
                value={filter.protocol}
                onChange={(event) =>
                    onFilter({
                        ...filter,
                        protocol: parseOption(PROTOCOL_FILTERS, event.target.value, filter.protocol),
                    })
                }
            >
                <option value='all'>TCP and UDP</option>
                <option value='tcp'>TCP</option>
                <option value='udp'>UDP</option>
            </select>
            <select
                className='insight-select'
                aria-label='IP family'
                value={filter.family}
                onChange={(event) =>
                    onFilter({ ...filter, family: parseOption(FAMILY_FILTERS, event.target.value, filter.family) })
                }
            >
                <option value='all'>IPv4 and IPv6</option>
                <option value='ipv4'>IPv4</option>
                <option value='ipv6'>IPv6</option>
            </select>
            <label className='insight-check'>
                <input
                    type='checkbox'
                    checked={filter.wildcardOnly}
                    onChange={(event) => onFilter({ ...filter, wildcardOnly: event.target.checked })}
                />
                All interfaces only
            </label>
            <label className='insight-check'>
                <input type='checkbox' checked={grouped} onChange={(event) => onGrouped(event.target.checked)} />
                Group by process
            </label>
            <span className='insight-toolbar-spacer' />
            <span className='insight-count' aria-live='polite'>
                {shown} of {total}
            </span>
        </div>
    )
}

function ListenerNotes({ reading }: { reading: ListenersReading }) {
    const unlisted = unlistedCount(reading)
    return (
        <>
            <SourceStatusNotice status={reading.availability} subject='The socket table' />
            {describeCoverage(reading).map((sentence) => (
                <InsightNotice key={sentence} tone='warn' title='Partial list'>
                    {sentence}
                </InsightNotice>
            ))}
            {unlisted > 0 && (
                <InsightNotice tone='info' title={`${unlisted} more listeners are not in this list`}>
                    The agent bounds the list. The total it counted is {reading.total}.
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

function ListenersContent({ reading }: { reading: ListenersReading }) {
    const [filter, setFilter] = useState<ListenerFilter>(NO_LISTENER_FILTER)
    const [sort, setSort] = useState<ListenerSort>(DEFAULT_LISTENER_SORT)
    const [grouped, setGrouped] = useState(false)
    const all = useMemo(() => toListenerRows(reading.listeners), [reading.listeners])
    const visible = useMemo(() => sortListeners(filterListeners(all, filter), sort), [all, filter, sort])
    const summary = useMemo(() => summarizeListeners(all), [all])
    const hasRows = all.length > 0
    return (
        <div className='insight-stack'>
            <InsightFacts
                facts={[
                    { label: 'Listeners', value: reading.total ?? summary.total },
                    { label: 'TCP', value: summary.tcp },
                    { label: 'UDP', value: summary.udp },
                    { label: 'IPv4', value: summary.ipv4 },
                    { label: 'IPv6', value: summary.ipv6 },
                    { label: 'On all interfaces', value: summary.allInterfaces },
                    { label: 'Owner not visible', value: summary.unknownOwner },
                ]}
            />
            <ListenerNotes reading={reading} />
            {hasRows && (
                <ListenerToolbar
                    filter={filter}
                    onFilter={setFilter}
                    grouped={grouped}
                    onGrouped={setGrouped}
                    shown={visible.length}
                    total={all.length}
                />
            )}
            {hasRows && visible.length > 0 && (
                <ListenerTable
                    rows={visible}
                    grouped={grouped}
                    sort={sort}
                    onSort={(key) => setSort((current) => nextSort(current, key))}
                />
            )}
            {hasRows && visible.length === 0 && <InsightNotice tone='info' title='No listener matches the filter' />}
            {!hasRows && reading.availability === 'ok' && (
                <InsightNotice tone='info' title='No listening sockets'>
                    The agent read the socket table and found none.
                </InsightNotice>
            )}
        </div>
    )
}

/**
 * The listening ports of a node: every socket with protocol, family, bind address, how far it is reachable and the
 * process that owns it. IPv4 and IPv6 are separate rows, a wildcard bind is marked, and a socket whose owner the
 * agent cannot see says so. The inventory is opt-in, so a host that has it switched off gets the setting to change
 * and not an empty table.
 * @param props.sections The `listeners` section of the node.
 * @param props.capabilities Capability view of the node, which tells the `allow_network_inventory` policy flag apart from a host that never reported.
 */
export default function ListenersPanel({ sections, capabilities, local }: SectionPanelProps) {
    const reading = readListeners(sections.listeners)
    const gap = explainMissingSection({
        section: sections.listeners,
        capability: 'networkInventory',
        flag: readPolicyFlag(capabilities, 'networkInventory'),
        subject: 'Listener inventory',
        deniedHint: 'The agent is not allowed to read the socket table of this host. Run it with the access it needs.',
        unsupportedHint: 'This platform has no socket table the agent can read.',
        localAgent: localAgentOf(local),
    })
    if (gap) return <SectionGapNotice explanation={gap} />
    if (reading === undefined) {
        return (
            <InsightNotice tone='warn' title='The listener report could not be read'>
                The host sent data that does not match the contract of the section.
            </InsightNotice>
        )
    }
    return <ListenersContent reading={reading} />
}
