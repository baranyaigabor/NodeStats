'use client'

import { useCallback, useMemo, useState } from 'react'
import { toast } from 'sonner'
import { LuCircleAlert, LuGitCompareArrows, LuLink } from 'react-icons/lu'
import { usePaletteProvider } from '@/components/palette/palette-context'
import { readNodeCapabilities } from '@/components/palette/palette-availability'
import { isDesktop } from '@/lib/native/platform'
import TimeRangePicker from '../TimeRangePicker'
import { timeRangeBounds } from '../timeRange'
import { traceAppearances } from './compare-chart-model'
import { COMPARE_CHANNELS } from './compare-channels'
import { compareHref, freezeCompareWindow, targetId, type CompareState, type CompareTarget } from './compare-link'
import { buildComparePaletteProvider } from './compare-palette'
import { resolveTargets, toggleTarget } from './compare-selection'
import { groupTracesByUnit } from './compare-series'
import CompareChart from './CompareChart'
import CompareChips from './CompareChips'
import CompareSnapshotExport from './CompareSnapshotExport'
import CompareTargetPicker from './CompareTargetPicker'
import CompareTraceTable from './CompareTraceTable'
import { useCompareInventory } from './useCompareInventory'
import { useCompareLoad } from './useCompareLoad'

type Editable = Pick<CompareState, 'targets' | 'window' | 'channel'>

const MAX_NOTICES = 6

function absoluteLink(state: CompareState): string {
    const origin = isDesktop ? (process.env.NEXT_PUBLIC_APP_URL ?? window.location.origin) : window.location.origin
    return origin + compareHref(state)
}

/**
 * Body of the comparison page for a signed-in account: picker, window, channel, charts and export. It never
 * issues a request before the account's own node tree is known, and only resolved items are requested.
 * @param props.account Id of the signed-in account.
 * @param props.state Comparison restored from the link.
 * @param props.update Writes a changed comparison back to the link.
 */
export default function CompareWorkspace({
    account,
    state,
    update,
}: {
    account: string
    state: CompareState
    update: (patch: Partial<Editable>) => void
}) {
    const { inventory, reload } = useCompareInventory(account)
    const [exportOpen, setExportOpen] = useState(false)
    const nodes = inventory.status === 'ready' ? inventory.nodes : null
    const resolution = useMemo(() => (nodes ? resolveTargets(state.targets, nodes) : null), [nodes, state.targets])
    const resolved = resolution?.resolved ?? null
    const load = useCompareLoad(resolved, state.channel, state.window.from, state.window.to)
    const bounds = useMemo(
        () => ({ start: Date.parse(state.window.from), end: Date.parse(state.window.to) }),
        [state.window.from, state.window.to],
    )
    const targetOrder = useMemo(() => state.targets.map(targetId), [state.targets])
    const groups = useMemo(() => (load.status === 'ready' ? groupTracesByUnit(load.load.traces) : []), [load])
    const notices = useMemo(
        () => [...new Set(load.status === 'ready' ? load.load.notices.map(({ message }) => message) : [])],
        [load],
    )
    const unavailable = resolution?.unavailable ?? []

    const copyLink = useCallback(async () => {
        try {
            await navigator.clipboard.writeText(absoluteLink({ ...state, account }))
            toast.success('Comparison link copied.')
        } catch {
            toast.error('The link could not be copied. Copy it from the address bar.')
        }
    }, [state, account])
    const palette = useMemo(
        () =>
            buildComparePaletteProvider({
                account,
                hasTargets: Boolean(resolved?.length),
                copyLink: () => void copyLink(),
                exportSnapshot: () => setExportOpen(true),
            }),
        [account, resolved, copyLink],
    )
    usePaletteProvider(palette)

    const logPolicy = useCallback(
        (nodeId: string) => readNodeCapabilities(nodes?.find(({ id }) => id === nodeId))?.effective?.logRead,
        [nodes],
    )
    const toggle = (target: CompareTarget) => {
        const next = toggleTarget(state.targets, target)
        if (next.full) toast.error('A comparison holds at most 8 items.')
        else update({ targets: next.targets })
    }
    const changeWindow = (range: Parameters<typeof timeRangeBounds>[0]) => {
        const { start, end } = timeRangeBounds(range)
        if (Number.isFinite(start) && Number.isFinite(end) && end > start)
            update({ window: freezeCompareWindow(start, end) })
    }

    return (
        <div className='compare-body'>
            <div className='compare-toolbar'>
                <TimeRangePicker value={state.window} onChange={changeWindow} />
                <button
                    type='button'
                    className='outline-btn'
                    onClick={() => void copyLink()}
                    disabled={!state.targets.length}
                >
                    <LuLink aria-hidden='true' />
                    Copy link
                </button>
                <CompareSnapshotExport
                    targets={resolved ?? []}
                    window={state.window}
                    logPolicy={logPolicy}
                    open={exportOpen}
                    setOpen={setExportOpen}
                />
            </div>
            <p className='compare-muted'>
                The time window is fixed when you choose it, so reloading or sharing the link shows the same data.
            </p>
            {inventory.status === 'error' && (
                <p className='inline-error' role='alert'>
                    {inventory.message}{' '}
                    <button type='button' className='compare-link-button' onClick={reload}>
                        Try again
                    </button>
                </p>
            )}
            {inventory.status === 'loading' && <div className='loading-pane'>Loading nodes…</div>}
            {nodes && <CompareTargetPicker nodes={nodes} targets={state.targets} onToggle={toggle} />}
            {unavailable.length > 0 && (
                <p className='inline-error' role='alert'>
                    <LuCircleAlert aria-hidden='true' /> {unavailable.length} item{unavailable.length === 1 ? '' : 's'}{' '}
                    in this link {unavailable.length === 1 ? 'is' : 'are'} not available in your account and{' '}
                    {unavailable.length === 1 ? 'was' : 'were'} not requested.{' '}
                    <button
                        type='button'
                        className='compare-link-button'
                        onClick={() =>
                            update({
                                targets: state.targets.filter(
                                    (target) => !unavailable.some((item) => targetId(item) === targetId(target)),
                                ),
                            })
                        }
                    >
                        Remove them
                    </button>
                </p>
            )}
            {resolved && resolved.length > 0 && (
                <CompareChips targets={resolved} order={targetOrder} onRemove={toggle} />
            )}
            <nav aria-label='Metric channel' className='host-view-nav'>
                {COMPARE_CHANNELS.map((channel) => (
                    <button
                        key={channel.id}
                        type='button'
                        aria-pressed={state.channel === channel.id}
                        onClick={() => update({ channel: channel.id })}
                    >
                        {channel.label}
                    </button>
                ))}
            </nav>
            {notices.slice(0, MAX_NOTICES).map((message) => (
                <p key={message} className='compare-notice' role='status'>
                    {message}
                </p>
            ))}
            {notices.length > MAX_NOTICES && (
                <p className='compare-notice'>
                    and {notices.length - MAX_NOTICES} more series that could not be shown.
                </p>
            )}
            {load.status === 'idle' && (
                <div className='plot-empty' role='status'>
                    <LuGitCompareArrows aria-hidden='true' />
                    <p>Select nodes or workloads to compare them side by side.</p>
                </div>
            )}
            {load.status === 'loading' && <div className='loading-pane'>Loading history…</div>}
            {load.status === 'error' && (
                <p className='inline-error' role='alert'>
                    {load.message}
                </p>
            )}
            {load.status === 'ready' && groups.length === 0 && (
                <div className='plot-empty' role='status'>
                    <LuGitCompareArrows aria-hidden='true' />
                    <p>No series are available for this channel and selection.</p>
                </div>
            )}
            {groups.map((group) => {
                const appearances = traceAppearances(group.traces, targetOrder)
                return (
                    <section key={group.id} className='plot-panel chart-card compare-group' data-unit-group={group.id}>
                        <div className='plot-heading flex-wrap'>
                            <div>
                                <div className='plot-kicker'>
                                    {COMPARE_CHANNELS.find(({ id }) => id === state.channel)?.label}
                                </div>
                                <h2>{group.title}</h2>
                            </div>
                        </div>
                        <CompareChart group={group} window={bounds} appearances={appearances} />
                        <CompareTraceTable group={group} appearances={appearances} />
                        <footer className='plot-foot'>
                            <span>Hatched lane segments mark gaps: the line is never drawn through missing data.</span>
                        </footer>
                    </section>
                )
            })}
        </div>
    )
}
