'use client'

import {
    useEffect,
    useId,
    useMemo,
    useRef,
    useState,
    useSyncExternalStore,
    type KeyboardEvent as ReactKeyboardEvent,
} from 'react'
import type { IconType } from 'react-icons'
import {
    LuActivity,
    LuBellOff,
    LuChartLine,
    LuContainer,
    LuDownload,
    LuGitCompareArrows,
    LuHardDrive,
    LuLayoutDashboard,
    LuLayoutGrid,
    LuLink,
    LuListTree,
    LuLock,
    LuMonitor,
    LuOctagonX,
    LuPlay,
    LuPlus,
    LuRotateCw,
    LuSearch,
    LuServer,
    LuSlidersHorizontal,
    LuSquare,
    LuTerminal,
    LuUserRound,
} from 'react-icons/lu'
import { Dialog } from 'radix-ui'
import { toast } from 'sonner'
import { activateEntry, isMacPlatform, isPaletteShortcut, nextActiveIndex, shortcutLabel } from './palette-keyboard'
import type { PaletteRegistry } from './palette-registry'
import { createSearchIndex, defaultSections, searchEntries, type PaletteSection } from './palette-search'
import type { PaletteAvailability, PaletteEntry, PaletteEntryKind, PaletteIconKey } from './palette-types'
import './palette.css'

const ICONS: Record<PaletteIconKey, IconType> = {
    workspace: LuLayoutDashboard,
    fleet: LuLayoutGrid,
    prometheus: LuChartLine,
    compare: LuGitCompareArrows,
    link: LuLink,
    download: LuDownload,
    settings: LuSlidersHorizontal,
    profile: LuUserRound,
    connect: LuPlus,
    node: LuServer,
    'local-node': LuMonitor,
    workload: LuContainer,
    workloads: LuContainer,
    events: LuListTree,
    storage: LuHardDrive,
    tasks: LuActivity,
    'force-quit': LuOctagonX,
    start: LuPlay,
    stop: LuSquare,
    restart: LuRotateCw,
    logs: LuTerminal,
    snooze: LuBellOff,
}

const KIND_LABELS: Record<PaletteEntryKind, string> = {
    view: 'View',
    node: 'Node',
    workload: 'Workload',
    action: 'Action',
}

/**
 * Elements that handle Command+K or Control+K themselves, for example a text editor with its own
 * binding, opt out of the palette shortcut by carrying this attribute on themselves or an ancestor.
 */
export const SHORTCUT_OPT_OUT_SELECTOR = '[data-palette-shortcut="ignore"]'

const OTHER_MODAL_SELECTOR =
    '[role="dialog"][data-state="open"]:not([data-palette]), [role="alertdialog"][data-state="open"]'
const NO_ENTRIES: readonly PaletteEntry[] = []
const NO_IDS: readonly string[] = []
const SEARCH_PLACEHOLDER = 'Search nodes, workloads, views and actions…'

interface PaletteRow {
    readonly entry: PaletteEntry
    readonly availability: PaletteAvailability
    readonly index: number
}

interface PaletteGroup {
    readonly section: PaletteSection
    readonly rows: readonly PaletteRow[]
}

function subscribeNever(): () => void {
    return () => {}
}

function readMacPlatform(): boolean {
    return isMacPlatform(navigator.platform || navigator.userAgent)
}

function readServerPlatform(): boolean {
    return false
}

function isShortcutOptedOut(target: EventTarget | null): boolean {
    return target instanceof Element && target.closest(SHORTCUT_OPT_OUT_SELECTOR) !== null
}

function isAnotherModalOpen(): boolean {
    return document.querySelector(OTHER_MODAL_SELECTOR) !== null
}

function layoutGroups(sections: readonly PaletteSection[]): PaletteGroup[] {
    let index = 0
    return sections.map((section) => ({
        section,
        rows: section.entries.map((entry) => ({ entry, availability: entry.availability(), index: index++ })),
    }))
}

function resultsAnnouncement(query: string, count: number): string {
    if (!query) return ''
    if (count === 0) return 'No results'
    return `${count} ${count === 1 ? 'result' : 'results'}`
}

function PaletteOption({
    row,
    id,
    active,
    onHover,
    onRun,
}: {
    row: PaletteRow
    id: string
    active: boolean
    onHover: () => void
    onRun: () => void
}) {
    const { entry, availability } = row
    const Icon = ICONS[entry.icon]
    return (
        <div
            id={id}
            role='option'
            aria-selected={active}
            aria-disabled={!availability.enabled || undefined}
            data-active={active}
            data-disabled={!availability.enabled || undefined}
            className='palette-option'
            onMouseMove={onHover}
            onClick={onRun}
        >
            <Icon className='palette-option-icon' aria-hidden='true' />
            <span className='palette-option-text'>
                <span className='palette-option-title'>{entry.title}</span>
                {entry.subtitle && <small className='palette-option-subtitle'>{entry.subtitle}</small>}
                {!availability.enabled && (
                    <small className='palette-option-reason'>
                        <LuLock aria-hidden='true' />
                        {availability.reason}
                    </small>
                )}
            </span>
            <span className='palette-option-badge'>{entry.badge ?? KIND_LABELS[entry.kind]}</span>
        </div>
    )
}

function PaletteContent({
    entries,
    recentIds,
    mac,
    onRan,
}: {
    entries: readonly PaletteEntry[]
    recentIds: readonly string[]
    mac: boolean
    onRan: (entry: PaletteEntry) => void
}) {
    const baseId = useId()
    const listboxId = `${baseId}-listbox`
    const listRef = useRef<HTMLDivElement>(null)
    const [query, setQuery] = useState('')
    const [activeIndex, setActiveIndex] = useState(0)
    const [blockedReason, setBlockedReason] = useState('')
    const index = useMemo(() => createSearchIndex(entries), [entries])
    const sections = useMemo<PaletteSection[]>(() => {
        if (!query.trim()) return defaultSections(entries, recentIds)
        const matches = searchEntries(index, query).map(({ entry }) => entry)
        return [{ id: 'results', label: 'Results', entries: matches }]
    }, [entries, index, query, recentIds])
    const groups = layoutGroups(sections)
    const rows = groups.flatMap((group) => group.rows)
    const active = Math.min(activeIndex, rows.length - 1)
    const optionId = (position: number) => `${baseId}-option-${position}`

    useEffect(() => {
        const list = listRef.current
        if (!list) return
        if (active <= 0) list.scrollTop = 0
        else list.querySelector('[data-active="true"]')?.scrollIntoView({ block: 'nearest' })
    }, [active, rows.length])

    function run(row: PaletteRow | undefined) {
        if (!row) return
        const result = activateEntry(row.entry)
        switch (result.status) {
            case 'ran':
                onRan(row.entry)
                return
            case 'blocked':
                setBlockedReason(result.reason)
                return
            case 'failed':
                toast.error(`Could not run “${row.entry.title}”.`)
                return
            default: {
                const unreachable: never = result
                return unreachable
            }
        }
    }

    function onKeyDown(event: ReactKeyboardEvent<HTMLInputElement>) {
        if (event.key === 'Tab') {
            event.preventDefault()
            return
        }
        if (event.key === 'Enter') {
            if (event.nativeEvent.isComposing) return
            event.preventDefault()
            run(rows[active])
            return
        }
        const next = nextActiveIndex(event.key, active, rows.length)
        if (next === null) return
        event.preventDefault()
        setActiveIndex(Math.max(0, next))
    }

    return (
        <>
            <div className='palette-search'>
                <LuSearch aria-hidden='true' />
                <input
                    role='combobox'
                    aria-label='Search commands'
                    aria-expanded='true'
                    aria-haspopup='listbox'
                    aria-controls={listboxId}
                    aria-autocomplete='list'
                    aria-activedescendant={rows.length > 0 ? optionId(active) : undefined}
                    autoComplete='off'
                    autoCorrect='off'
                    autoCapitalize='off'
                    spellCheck={false}
                    placeholder={SEARCH_PLACEHOLDER}
                    value={query}
                    onChange={(event) => {
                        setQuery(event.target.value)
                        setActiveIndex(0)
                        setBlockedReason('')
                    }}
                    onKeyDown={onKeyDown}
                />
            </div>
            <div
                id={listboxId}
                ref={listRef}
                role='listbox'
                aria-label='Commands'
                className='palette-list'
                onMouseDown={(event) => event.preventDefault()}
            >
                {groups.map(({ section, rows: groupRows }) => (
                    <div key={section.id} role='group' aria-labelledby={`${baseId}-${section.id}`}>
                        <div id={`${baseId}-${section.id}`} role='presentation' className='palette-heading'>
                            {section.label}
                        </div>
                        {groupRows.map((row) => (
                            <PaletteOption
                                key={row.entry.id}
                                row={row}
                                id={optionId(row.index)}
                                active={row.index === active}
                                onHover={() => setActiveIndex(row.index)}
                                onRun={() => run(row)}
                            />
                        ))}
                    </div>
                ))}
                {rows.length === 0 && (
                    <p className='palette-empty'>
                        {query.trim()
                            ? 'No matching commands.'
                            : 'Nothing to show yet. Open a workspace to search its nodes, workloads and actions.'}
                    </p>
                )}
            </div>
            <div className='palette-foot' aria-hidden='true'>
                <span>
                    <kbd>↑</kbd>
                    <kbd>↓</kbd> Navigate
                </span>
                <span>
                    <kbd>↵</kbd> Run
                </span>
                <span>
                    <kbd>Esc</kbd> Close
                </span>
                <span className='palette-foot-end'>
                    <kbd>{shortcutLabel(mac)}</kbd> Toggle
                </span>
            </div>
            <div role='status' aria-live='polite' className='sr-only'>
                {blockedReason || resultsAnnouncement(query.trim(), rows.length)}
            </div>
        </>
    )
}

/**
 * The command palette. Command+K (macOS) or Control+K (Windows, Linux, web) toggles it from anywhere
 * in the application.
 *
 * Keyboard use: type to search, Arrow Up and Arrow Down move (wrapping around), Home and End jump to the
 * first and last result, Page Up and Page Down move by eight, Enter runs the highlighted entry,
 * Escape closes and returns focus to the previously focused element. Tab is intentionally inert: focus
 * stays in the search field so Enter always applies to the highlighted entry. Disabled entries stay
 * reachable so their reason can be read; Enter on them announces the reason instead of running.
 *
 * Running an entry starts the existing flow of the application, which keeps its own confirmation
 * dialog, and does not return focus to the previous element because the started flow owns focus.
 * @param props.account Account of the current session; the catalog and the recent entries are scoped to it.
 * @param props.registry Registry that holds the providers.
 */
export default function CommandPalette({ account, registry }: { account: string | null; registry: PaletteRegistry }) {
    const [open, setOpen] = useState(false)
    const restoreFocus = useRef(true)
    const mac = useSyncExternalStore(subscribeNever, readMacPlatform, readServerPlatform)
    const entries = useSyncExternalStore(
        registry.subscribe,
        () => registry.entriesFor(account),
        () => NO_ENTRIES,
    )
    const recentIds = useSyncExternalStore(
        registry.subscribe,
        () => registry.recentIdsFor(account),
        () => NO_IDS,
    )

    useEffect(() => {
        function onKeyDown(event: KeyboardEvent) {
            if (!isPaletteShortcut(event, mac) || isShortcutOptedOut(event.target)) return
            if (!open && isAnotherModalOpen()) return
            event.preventDefault()
            restoreFocus.current = true
            setOpen(!open)
        }
        window.addEventListener('keydown', onKeyDown, { capture: true })
        return () => window.removeEventListener('keydown', onKeyDown, { capture: true })
    }, [mac, open])

    function onRan(entry: PaletteEntry) {
        registry.recordRecent(account, entry.id)
        restoreFocus.current = false
        setOpen(false)
    }

    return (
        <Dialog.Root open={open} onOpenChange={setOpen}>
            <Dialog.Portal>
                <Dialog.Overlay className='dialog-shade' />
                <Dialog.Content
                    className='palette'
                    data-palette=''
                    onKeyDown={(event) => event.nativeEvent.stopPropagation()}
                    onCloseAutoFocus={(event) => {
                        if (!restoreFocus.current) event.preventDefault()
                    }}
                >
                    <Dialog.Title className='sr-only'>Command palette</Dialog.Title>
                    <Dialog.Description className='sr-only'>
                        Search nodes, workloads, views and actions. Use the arrow keys to move, Enter to run and Escape
                        to close.
                    </Dialog.Description>
                    <PaletteContent entries={entries} recentIds={recentIds} mac={mac} onRan={onRan} />
                </Dialog.Content>
            </Dialog.Portal>
        </Dialog.Root>
    )
}
