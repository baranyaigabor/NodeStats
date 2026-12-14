'use client'

import { useMemo, useState } from 'react'
import { LuSearch } from 'react-icons/lu'
import {
    DRIFT_CATEGORIES,
    InventorySectionSchema,
    type DriftBaseline,
    type DriftEvent,
    type NodeDrift,
} from '@fullstack-starter/shared'
import { parseSectionPayload } from '@/lib/monitor/sections/section-payload'
import type { SectionPanelProps } from '../sections/section-types'
import { categoryLabels as driftCategoryLabels } from '../drift-events'
import { InsightFacts, InsightNotice, InsightPill } from '../insights/InsightParts'
import { formatDate, formatTime } from '../insights/insight-format'
import { parseOption } from '../insights/options'
import { useNodeResource, type NodeResource } from '../insights/use-node-resource'
import { readNodeDrift } from './drift-client'
import {
    CHANGE_FILTERS,
    CHANGE_VIEWS,
    DEFAULT_DRIFT_RANGE,
    DRIFT_RANGES,
    NO_DRIFT_FILTER,
    SCOPE_FILTERS,
    SCOPE_LABELS,
    baselineViews,
    filterDriftEvents,
    groupByDay,
    presentCategories,
    summarizeDrift,
    uncollectedFields,
    type DriftDay,
    type DriftFilter,
    type DriftRange,
} from './drift-model'
import './drift.css'

const UNKNOWN_VALUE = 'unknown'
const NO_VALUE = '—'

function valueOf(value: string | null, fallback: string): string {
    return value === null ? fallback : value
}

function ValueChange({ event }: { event: DriftEvent }) {
    switch (event.change) {
        case 'changed':
            return (
                <span className='drift-values'>
                    <del>{valueOf(event.oldValue, UNKNOWN_VALUE)}</del>
                    <span aria-label='became'>→</span>
                    <ins>{valueOf(event.newValue, UNKNOWN_VALUE)}</ins>
                </span>
            )
        case 'added':
            return (
                <span className='drift-values'>
                    <span className='insight-muted'>{NO_VALUE}</span>
                    <span aria-label='became'>→</span>
                    <ins>{valueOf(event.newValue, UNKNOWN_VALUE)}</ins>
                </span>
            )
        case 'removed':
            return (
                <span className='drift-values'>
                    <del>{valueOf(event.oldValue, UNKNOWN_VALUE)}</del>
                    <span aria-label='became'>→</span>
                    <span className='insight-muted'>{NO_VALUE}</span>
                </span>
            )
        default: {
            const unreachable: never = event.change
            return unreachable
        }
    }
}

function DriftEventItem({ event }: { event: DriftEvent }) {
    const change = CHANGE_VIEWS[event.change]
    return (
        <li className='drift-event' data-change={event.change}>
            <time dateTime={event.detectedAt} className='insight-count'>
                {formatTime(event.detectedAt)}
            </time>
            <InsightPill tone={change.tone}>{change.label}</InsightPill>
            <div className='drift-event-body'>
                <b>
                    {driftCategoryLabels[event.category]}
                    {event.subject && <span className='insight-muted'> {event.subject}</span>}
                </b>
                <span className='insight-muted'>{event.attribute}</span>
                <ValueChange event={event} />
            </div>
            <span className='insight-count'>{SCOPE_LABELS[event.scope]}</span>
        </li>
    )
}

function DayGroup({ day }: { day: DriftDay }) {
    return (
        <section className='drift-day' aria-label={formatDate(new Date(day.atMs).toISOString())}>
            <h3 className='insight-subtitle'>{formatDate(new Date(day.atMs).toISOString())}</h3>
            <ul className='drift-events'>
                {day.events.map((event) => (
                    <DriftEventItem key={event.id} event={event} />
                ))}
            </ul>
        </section>
    )
}

function Toolbar({
    filter,
    onFilter,
    range,
    onRange,
    categories,
    shown,
    total,
}: {
    filter: DriftFilter
    onFilter: (filter: DriftFilter) => void
    range: DriftRange
    onRange: (range: DriftRange) => void
    categories: readonly (typeof DRIFT_CATEGORIES)[number][]
    shown: number
    total: number
}) {
    return (
        <div className='insight-toolbar' role='search'>
            <label className='insight-field'>
                <LuSearch aria-hidden='true' />
                <span className='sr-only'>Filter changes</span>
                <input
                    type='search'
                    value={filter.query}
                    placeholder='Subject, field or value'
                    onChange={(event) => onFilter({ ...filter, query: event.target.value })}
                />
            </label>
            <select
                className='insight-select'
                aria-label='Scope'
                value={filter.scope}
                onChange={(event) =>
                    onFilter({ ...filter, scope: parseOption(SCOPE_FILTERS, event.target.value, filter.scope) })
                }
            >
                <option value='all'>Host and workloads</option>
                <option value='host'>{SCOPE_LABELS.host}</option>
                <option value='workloads'>{SCOPE_LABELS.workloads}</option>
            </select>
            <select
                className='insight-select'
                aria-label='Kind of change'
                value={filter.change}
                onChange={(event) =>
                    onFilter({ ...filter, change: parseOption(CHANGE_FILTERS, event.target.value, filter.change) })
                }
            >
                <option value='all'>Every change</option>
                {CHANGE_FILTERS.filter((change) => change !== 'all').map((change) => (
                    <option key={change} value={change}>
                        {CHANGE_VIEWS[change].label}
                    </option>
                ))}
            </select>
            <select
                className='insight-select'
                aria-label='Category'
                value={filter.category}
                onChange={(event) =>
                    onFilter({
                        ...filter,
                        category: parseOption(['all', ...categories], event.target.value, filter.category),
                    })
                }
            >
                <option value='all'>Every category</option>
                {categories.map((category) => (
                    <option key={category} value={category}>
                        {driftCategoryLabels[category]}
                    </option>
                ))}
            </select>
            <div className='insight-seg' role='group' aria-label='History window'>
                {DRIFT_RANGES.map((option) => (
                    <button
                        key={option.id}
                        type='button'
                        aria-pressed={option.id === range.id}
                        onClick={() => onRange(option)}
                    >
                        {option.label}
                    </button>
                ))}
            </div>
            <span className='insight-toolbar-spacer' />
            <span className='insight-count' aria-live='polite'>
                {shown} of {total}
            </span>
        </div>
    )
}

function InventoryNotice({ sections }: Pick<SectionPanelProps, 'sections'>) {
    const inventory = parseSectionPayload(sections.inventory, InventorySectionSchema)
    if (inventory?.complete !== false) return null
    const fields = uncollectedFields(inventory.uncollected)
    return (
        <InsightNotice tone='warn' title='The latest host inventory is partial'>
            {fields.length > 0 ? `These fields could not be collected: ${fields.join(', ')}. ` : ''}A field a partial
            inventory leaves out is unknown, not removed, so no removal is recorded for it.
        </InsightNotice>
    )
}

function ResourceStatus({ drift }: { drift: NodeResource<NodeDrift> }) {
    return (
        <>
            {drift.status === 'loading' && (
                <p className='insight-muted' role='status'>
                    Loading the drift log…
                </p>
            )}
            {drift.status === 'error' && (
                <InsightNotice tone='danger' title='The drift log could not be read'>
                    {drift.error}
                </InsightNotice>
            )}
            {drift.failure && (
                <InsightNotice tone='warn' title='The drift log could not be refreshed'>
                    {drift.failure} Showing the last answer.
                </InsightNotice>
            )}
        </>
    )
}

function Baselines({ baselines }: { baselines: readonly DriftBaseline[] | undefined }) {
    if (baselines === undefined) return null
    const views = baselineViews(baselines)
    return (
        <>
            <div className='drift-baselines'>
                {views.map((baseline) => (
                    <InsightPill key={baseline.scope} tone={baseline.tone} title={baseline.detail}>
                        {SCOPE_LABELS[baseline.scope]}: {baseline.label}
                    </InsightPill>
                ))}
            </div>
            {views
                .filter((baseline) => baseline.tone !== 'ok')
                .map((baseline) => (
                    <InsightNotice
                        key={baseline.scope}
                        tone={baseline.tone === 'warn' ? 'warn' : 'info'}
                        title={`${SCOPE_LABELS[baseline.scope]}: ${baseline.label.toLowerCase()}`}
                    >
                        {baseline.detail}
                    </InsightNotice>
                ))}
        </>
    )
}

function Results({
    drift,
    events,
    visible,
    range,
}: {
    drift: NodeDrift
    events: readonly DriftEvent[]
    visible: readonly DriftEvent[]
    range: DriftRange
}) {
    const days = useMemo(() => groupByDay(visible), [visible])
    return (
        <>
            {drift.truncated && (
                <InsightNotice tone='info' title='The list is cut'>
                    The server returns the newest changes first and a bounded number of them. Pick a shorter window to
                    see the older ones.
                </InsightNotice>
            )}
            {events.length === 0 && (
                <InsightNotice tone='info' title={`No change in the last ${range.label}`}>
                    The inventory did not differ from the baseline in this window.
                </InsightNotice>
            )}
            {events.length > 0 && visible.length === 0 && (
                <InsightNotice tone='info' title='No change matches the filter' />
            )}
            {days.map((day) => (
                <DayGroup key={day.day} day={day} />
            ))}
        </>
    )
}

/**
 * The drift log of a node: every recorded change of the host inventory (kernel, CPU, memory, disks, engines, OS)
 * and of the workload inventory (image tags and digests), grouped by day, with the old and the new value. It also
 * says whether a baseline exists, because a change is only detected against a complete first inventory, and it
 * names the fields a partial inventory could not collect, because those are unknown and not removed.
 * @param props.sections The `inventory` and `workloadInventory` sections of the node.
 * @param props.nodeId Node the panel belongs to.
 * @param props.active Whether the workspace is visible, the log is read only then.
 */
export default function DriftPanel({ sections, nodeId, active }: SectionPanelProps) {
    const [filter, setFilter] = useState<DriftFilter>(NO_DRIFT_FILTER)
    const [range, setRange] = useState<DriftRange>(DEFAULT_DRIFT_RANGE)
    const drift = useNodeResource(
        ['drift', nodeId, range.id],
        (signal) => readNodeDrift(nodeId, range, Date.now(), signal),
        { enabled: active },
    )
    const events = useMemo(() => drift.value?.events ?? [], [drift.value])
    const visible = useMemo(() => filterDriftEvents(events, filter), [events, filter])
    const categories = useMemo(() => presentCategories(events, DRIFT_CATEGORIES), [events])
    const summary = summarizeDrift(events)
    return (
        <div className='insight-stack'>
            <ResourceStatus drift={drift} />
            <Baselines baselines={drift.value?.baselines} />
            <InventoryNotice sections={sections} />
            <InsightFacts
                facts={[
                    { label: 'Changes', value: summary.total },
                    { label: 'Changed', value: summary.changed },
                    { label: 'Added', value: summary.added },
                    { label: 'Removed', value: summary.removed },
                ]}
            />
            <Toolbar
                filter={filter}
                onFilter={setFilter}
                range={range}
                onRange={setRange}
                categories={categories}
                shown={visible.length}
                total={events.length}
            />
            {drift.value && <Results drift={drift.value} events={events} visible={visible} range={range} />}
        </div>
    )
}
