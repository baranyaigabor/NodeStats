'use client'

import { useMemo, useState } from 'react'
import { describeHistoryResolution } from '@fullstack-starter/shared'
import { clock, fmt } from '../data'
import { formatTimeTick, MS_PER_DAY, timeTicks } from '../compare/compare-chart-model'
import { useElementWidth } from '../compare/useElementWidth'
import { coreNumber } from './core-topology'
import type { CoreHistory } from './core-history'
import type { CoreHistoryState } from './useCoreHistory'
import HeatmapCanvas, { type HoverTarget } from './HeatmapCanvas'
import { heatGradient, HEAT_MAX, HEAT_MIN } from './heatmap-color'
import { LABEL_WIDTH, plotWidthFor, RIGHT_PADDING } from './heatmap-layout'
import { cellAt, type HeatRow } from './heatmap-model'
import type { HeatmapPlan } from './heatmap-plan'
import { buildHeatmapGroups, describeCore, noteText, type HeatmapGroupView } from './heatmap-view-model'
import type { CoreInfo } from './core-topology'

const AXIS_TICKS = 5
const FIRST_PAGE = 0

interface HoverState {
    readonly groupId: string
    readonly target: HoverTarget
}

function hoverText(
    view: HeatmapGroupView,
    target: HoverTarget,
    live: ReadonlySet<number>,
    failed: ReadonlySet<number>,
    duration: number,
) {
    const cell = cellAt(view.heatmap, target.row, target.column)
    if (!cell) return null
    const row: HeatRow = view.heatmap.rows[target.row]
    const note = noteText(describeCore(row, live.has(row.id), failed.has(row.id)))
    const withDate = duration >= MS_PER_DAY
    return {
        title: `Core ${coreNumber(cell.id)}${view.group.label ? ` · ${view.group.label}` : ''}`,
        time: `${clock(cell.from, withDate)} – ${clock(cell.to, withDate)}`,
        value: cell.value === null ? 'No data' : fmt(cell.value, '%'),
        note,
    }
}

function Legend() {
    return (
        <div className='core-heatmap-legend' aria-hidden='true'>
            <span>{HEAT_MIN} %</span>
            <i style={{ background: heatGradient() }} />
            <span>{HEAT_MAX} %</span>
            <i className='core-no-data core-legend-swatch' />
            <span>No data</span>
        </div>
    )
}

function Pager({ plan, onPage }: { plan: HeatmapPlan; onPage: (page: number) => void }) {
    if (plan.pages <= 1) return null
    const first = plan.page * plan.pageSize + 1
    return (
        <div className='core-heatmap-pager'>
            <span>
                Cores {first}–{first + plan.ids.length - 1} of {plan.total}
            </span>
            <button
                type='button'
                className='outline-btn'
                disabled={plan.page === 0}
                onClick={() => onPage(plan.page - 1)}
            >
                Previous
            </button>
            <button
                type='button'
                className='outline-btn'
                disabled={plan.page >= plan.pages - 1}
                onClick={() => onPage(plan.page + 1)}
            >
                Next
            </button>
        </div>
    )
}

function HeatmapBody({
    history,
    groups,
    liveIds,
    width,
    plan,
    onPage,
    onPick,
}: {
    history: CoreHistory
    groups: readonly HeatmapGroupView[]
    liveIds: readonly number[]
    width: number
    plan: HeatmapPlan
    onPage: (page: number) => void
    onPick: (id: number) => void
}) {
    const [hover, setHover] = useState<HoverState | null>(null)
    const duration = history.window.end - history.window.start
    const live = new Set(liveIds)
    const failed = new Set(history.failedIds)
    const active = hover && groups.find(({ group }) => group.id === hover.groupId)
    const text = hover && active ? hoverText(active, hover.target, live, failed, duration) : null

    return (
        <>
            {groups.map((view) => (
                <section key={view.group.id} aria-label={view.group.label ?? 'All cores'}>
                    {view.group.label && (
                        <h3 className='core-group-title'>
                            {view.group.label} <small>{view.heatmap.rows.length} cores</small>
                        </h3>
                    )}
                    <HeatmapCanvas
                        heatmap={view.heatmap}
                        width={width}
                        label={`CPU load of ${view.heatmap.rows.length} cores over time. Hover a cell for its value.`}
                        onHover={(target) => setHover(target ? { groupId: view.group.id, target } : null)}
                        onPick={onPick}
                    />
                </section>
            ))}
            {groups.every(({ heatmap }) => heatmap.rows.length === 0) && (
                <div className='waiting-panel'>No core history in this window.</div>
            )}
            <div className='core-heatmap-axis' style={{ paddingLeft: LABEL_WIDTH, paddingRight: RIGHT_PADDING }}>
                {timeTicks(history.window, AXIS_TICKS).map((tick) => (
                    <span key={tick}>{formatTimeTick(tick, duration)}</span>
                ))}
            </div>
            <Legend />
            <p className='compare-muted'>
                {describeHistoryResolution(history.resolutionSeconds, history.tier)}. Striped cells have no data; they
                are not 0 %.
            </p>
            {history.failedIds.length > 0 && (
                <p className='compare-notice' role='status'>
                    History for {history.failedIds.length} cores could not be loaded.
                </p>
            )}
            <Pager plan={plan} onPage={(page) => onPage(Math.max(FIRST_PAGE, page))} />
            {text && hover && (
                <div
                    className='chart-tip core-heatmap-tip'
                    role='status'
                    style={{ left: Math.min(hover.target.x + 14, width - 190), top: hover.target.y + 18 }}
                >
                    <small>{text.title}</small>
                    <div>
                        <span>{text.time}</span>
                        <b>{text.value}</b>
                    </div>
                    {text.note && <small>{text.note}</small>}
                </div>
            )}
        </>
    )
}

/**
 * History heatmap of the CPU cores: time runs left to right, one row per logical CPU, color follows the load on
 * a fixed 0-100 percent scale. Cores are grouped by class when the node reports its topology.
 * @param props.state Load state of the history.
 * @param props.plan Page of cores that is shown.
 * @param props.liveIds Cores that report a load right now.
 * @param props.topology Optional core classes.
 * @param props.onPage Switches the page of cores.
 * @param props.onPick Reports the core of a clicked row.
 */
export default function CoreHeatmapChart({
    state,
    plan,
    liveIds,
    topology,
    onPage,
    onPick,
}: {
    state: CoreHistoryState
    plan: HeatmapPlan
    liveIds: readonly number[]
    topology?: readonly CoreInfo[]
    onPage: (page: number) => void
    onPick: (id: number) => void
}) {
    const [ref, width] = useElementWidth<HTMLDivElement>()
    const pageLive = useMemo(() => {
        const onPage = new Set(plan.ids)
        return liveIds.filter((id) => onPage.has(id))
    }, [liveIds, plan.ids])
    const groups = useMemo(
        () =>
            state.status === 'ready'
                ? buildHeatmapGroups({
                      history: state.history,
                      liveIds: pageLive,
                      topology,
                      plotWidth: plotWidthFor(width),
                  })
                : [],
        [state, pageLive, topology, width],
    )

    return (
        <div ref={ref} className='core-heatmap' data-testid='core-heatmap'>
            {state.status === 'loading' && (
                <div className='waiting-panel' role='status'>
                    Loading core history…
                </div>
            )}
            {state.status === 'error' && (
                <div className='waiting-panel' role='alert'>
                    {state.message}
                </div>
            )}
            {state.status === 'ready' && (
                <HeatmapBody
                    history={state.history}
                    groups={groups}
                    liveIds={pageLive}
                    width={width}
                    plan={plan}
                    onPage={onPage}
                    onPick={onPick}
                />
            )}
        </div>
    )
}
