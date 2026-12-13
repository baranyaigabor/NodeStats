'use client'

import { useEffect, useRef, useState, type SubmitEvent } from 'react'
import { Dialog, Popover } from 'radix-ui'
import {
    LuCalendarDays,
    LuCheck,
    LuChevronDown,
    LuChevronLeft,
    LuChevronRight,
    LuClock3,
    LuGlobe,
    LuSearch,
    LuX,
    LuZoomOut,
} from 'react-icons/lu'
import { MonitorHistoryWindowSchema, MonitorRangeSchema, type MonitorHistoryRange } from '@fullstack-starter/shared'
import { Button } from '@/components/ui/button'
import {
    QUICK_RANGES,
    formatPresetLabel,
    formatUtcOffset,
    isTimeExpression,
    localTimestamp,
    parseTime,
    rangesEqual,
    shiftTimeRange,
    zoomOutTimeRange,
} from './timeRange'

const weekdays = ['Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa', 'Su']
const shortTime = new Intl.DateTimeFormat(undefined, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
})
type FixedRange = Exclude<MonitorHistoryRange, string>
type Endpoint = keyof FixedRange

function displayTime(value: string, full = false) {
    if (isTimeExpression(value)) return value
    if (full) return localTimestamp(new Date(value))
    return shortTime.format(new Date(value))
}

function rangeLabel(range: MonitorHistoryRange) {
    if (typeof range !== 'string') {
        const matched = QUICK_RANGES.find((option) => rangesEqual(option.range, range))
        if (matched) return matched.label
        if (isTimeExpression(range.from) || isTimeExpression(range.to))
            return `${displayTime(range.from)} – ${displayTime(range.to)}`
        return shortTime.formatRange(new Date(range.from), new Date(range.to))
    }
    return formatPresetLabel(range)
}

function startOfLocalDay(ms: number) {
    if (!Number.isFinite(ms)) return NaN
    const date = new Date(ms)
    return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime()
}

const HOURS = Array.from({ length: 24 }, (_, i) => String(i).padStart(2, '0'))
const MINUTES = Array.from({ length: 60 }, (_, i) => String(i).padStart(2, '0'))

function TimeSelector({
    value,
    label,
    container,
    onChange,
}: {
    value: string
    label: string
    container?: HTMLElement | null
    onChange: (hhmm: string) => void
}) {
    const [open, setOpen] = useState(false)
    const [draft, setDraft] = useState(value)
    const activeHourRef = useRef<HTMLButtonElement>(null)
    const activeMinuteRef = useRef<HTMLButtonElement>(null)
    const normalized = /^([01]\d|2[0-3]):[0-5]\d$/.test(value) ? value : '00:00'
    const [selectedHour, selectedMinute] = normalized.split(':')

    useEffect(() => {
        setDraft(normalized)
    }, [normalized])

    useEffect(() => {
        if (!open) return
        const frame = requestAnimationFrame(() => {
            activeHourRef.current?.scrollIntoView({ block: 'center' })
            activeMinuteRef.current?.scrollIntoView({ block: 'center' })
        })
        return () => cancelAnimationFrame(frame)
    }, [open])

    function commit(next: string) {
        const cleaned = next.trim()
        if (/^([01]\d|2[0-3]):[0-5]\d$/.test(cleaned)) {
            onChange(cleaned)
            return true
        }
        return false
    }

    function applyNow() {
        const now = new Date()
        const hhmm = String(now.getHours()).padStart(2, '0') + ':' + String(now.getMinutes()).padStart(2, '0')
        setDraft(hhmm)
        onChange(hhmm)
    }

    return (
        <Popover.Root open={open} onOpenChange={setOpen}>
            <Popover.Trigger asChild>
                <button
                    type='button'
                    aria-label={label}
                    className='inline-flex items-center gap-2 rounded-md border border-[#3a3b40] bg-[#1c1d21] px-2.5 py-1 font-mono text-xs tabular-nums text-foreground transition-colors hover:border-[#53565f] hover:bg-[#24262c] data-[state=open]:border-primary/70'
                >
                    <span>{normalized}</span>
                    <LuClock3 className='size-3.5 text-primary' aria-hidden='true' />
                </button>
            </Popover.Trigger>
            <Popover.Portal container={container ?? undefined}>
                <Popover.Content
                    align='end'
                    side='top'
                    sideOffset={6}
                    collisionPadding={10}
                    aria-label={label}
                    className='motion-popover z-[60] w-[228px] rounded-xl border border-[#3a3b40] bg-[#1a1b1f] p-2.5 text-popover-foreground shadow-2xl'
                >
                    <div className='flex items-center gap-1.5 pb-2'>
                        <input
                            type='text'
                            inputMode='numeric'
                            maxLength={5}
                            aria-label={`${label} input`}
                            placeholder='HH:MM'
                            value={draft}
                            onChange={(event) => {
                                const next = event.target.value
                                setDraft(next)
                                commit(next)
                            }}
                            onBlur={() => {
                                if (!commit(draft)) setDraft(normalized)
                            }}
                            onKeyDown={(event) => {
                                if (event.key === 'Enter') {
                                    event.preventDefault()
                                    if (commit(draft)) setOpen(false)
                                }
                            }}
                            className='min-w-0 flex-1 rounded-md border border-[#34363d] bg-[#111215] px-2 py-1 text-center font-mono text-xs tabular-nums text-foreground outline-none focus:border-primary/70'
                        />
                        <button
                            type='button'
                            className='rounded-md border border-[#34363d] bg-[#22242a] px-2 py-1 text-[11px] font-medium text-foreground transition-colors hover:border-primary/50 hover:bg-primary/15 hover:text-[#ffc5a6]'
                            onClick={applyNow}
                        >
                            Now
                        </button>
                    </div>
                    <div className='grid grid-cols-2 gap-2'>
                        <div className='grid gap-1'>
                            <span className='text-center text-[10px] font-medium uppercase tracking-wider text-muted-foreground'>
                                Hour
                            </span>
                            <div
                                role='listbox'
                                aria-label='Hour'
                                className='grid max-h-44 gap-0.5 overflow-y-auto rounded-lg border border-[#2a2c32] bg-[#121316] p-1'
                            >
                                {HOURS.map((hour) => {
                                    const active = hour === selectedHour
                                    return (
                                        <button
                                            key={hour}
                                            ref={active ? activeHourRef : undefined}
                                            type='button'
                                            role='option'
                                            aria-selected={active}
                                            className={`rounded-md py-1 text-center font-mono text-xs tabular-nums transition-colors ${
                                                active
                                                    ? 'bg-primary font-semibold text-primary-foreground'
                                                    : 'text-muted-foreground hover:bg-[#24262d] hover:text-foreground'
                                            }`}
                                            onClick={() => {
                                                const next = `${hour}:${selectedMinute}`
                                                setDraft(next)
                                                onChange(next)
                                            }}
                                        >
                                            {hour}
                                        </button>
                                    )
                                })}
                            </div>
                        </div>
                        <div className='grid gap-1'>
                            <span className='text-center text-[10px] font-medium uppercase tracking-wider text-muted-foreground'>
                                Min
                            </span>
                            <div
                                role='listbox'
                                aria-label='Minute'
                                className='grid max-h-44 gap-0.5 overflow-y-auto rounded-lg border border-[#2a2c32] bg-[#121316] p-1'
                            >
                                {MINUTES.map((minute) => {
                                    const active = minute === selectedMinute
                                    return (
                                        <button
                                            key={minute}
                                            ref={active ? activeMinuteRef : undefined}
                                            type='button'
                                            role='option'
                                            aria-selected={active}
                                            className={`rounded-md py-1 text-center font-mono text-xs tabular-nums transition-colors ${
                                                active
                                                    ? 'bg-primary font-semibold text-primary-foreground'
                                                    : 'text-muted-foreground hover:bg-[#24262d] hover:text-foreground'
                                            }`}
                                            onClick={() => {
                                                const next = `${selectedHour}:${minute}`
                                                setDraft(next)
                                                onChange(next)
                                            }}
                                        >
                                            {minute}
                                        </button>
                                    )
                                })}
                            </div>
                        </div>
                    </div>
                    <div className='mt-2 flex items-center justify-between gap-1 border-t border-[#282a30] pt-2'>
                        {(['00:00', '12:00', '23:59'] as const).map((preset) => (
                            <button
                                key={preset}
                                type='button'
                                className='flex-1 rounded px-1.5 py-0.5 font-mono text-[11px] tabular-nums text-muted-foreground transition-colors hover:bg-[#25272d] hover:text-foreground'
                                onClick={() => {
                                    setDraft(preset)
                                    onChange(preset)
                                }}
                            >
                                {preset}
                            </button>
                        ))}
                    </div>
                </Popover.Content>
            </Popover.Portal>
        </Popover.Root>
    )
}

function RangeCalendar({
    fromMs,
    toMs,
    activeEndpoint,
    timeValue,
    timePopoverContainer,
    onEndpointChange,
    onPickDay,
    onTimeChange,
    onClose,
}: {
    fromMs: number
    toMs: number
    activeEndpoint: Endpoint
    timeValue: string
    timePopoverContainer?: HTMLElement | null
    onEndpointChange: (endpoint: Endpoint) => void
    onPickDay: (day: Date) => void
    onTimeChange: (hhmm: string) => void
    onClose: () => void
}) {
    const activeMs = activeEndpoint === 'from' ? fromMs : toMs
    const [month, setMonth] = useState(() => {
        const now = Date.now()
        const date = new Date(Number.isFinite(activeMs) ? Math.min(activeMs, now) : now)
        return new Date(date.getFullYear(), date.getMonth(), 1)
    })
    const offset = (month.getDay() + 6) % 7
    const today = new Date()
    const todayDay = new Date(today.getFullYear(), today.getMonth(), today.getDate()).getTime()
    const fromDay = startOfLocalDay(fromMs)
    const toDay = startOfLocalDay(toMs)
    const rangeLow = Number.isFinite(fromDay) && Number.isFinite(toDay) ? Math.min(fromDay, toDay) : NaN
    const rangeHigh = Number.isFinite(fromDay) && Number.isFinite(toDay) ? Math.max(fromDay, toDay) : NaN
    const move = (by: number) => setMonth(new Date(month.getFullYear(), month.getMonth() + by, 1))
    const daysInMonth = new Date(month.getFullYear(), month.getMonth() + 1, 0).getDate()

    return (
        <div
            className='grid gap-2.5 rounded-lg border border-[#32343a] bg-[#141518] p-2.5'
            aria-label='Choose a date'
            role='group'
        >
            <div className='flex items-center justify-between gap-2'>
                <div className='inline-flex rounded-md border border-[#32343a] bg-[#1c1d21] p-0.5 text-[11px]'>
                    {(['from', 'to'] as const).map((endpoint) => (
                        <button
                            key={endpoint}
                            type='button'
                            aria-pressed={activeEndpoint === endpoint}
                            className='rounded px-2 py-0.5 font-medium text-muted-foreground transition-colors hover:text-foreground aria-pressed:bg-[#2a2c32] aria-pressed:text-foreground'
                            onClick={() => onEndpointChange(endpoint)}
                        >
                            {endpoint === 'from' ? 'From' : 'To'}
                        </button>
                    ))}
                </div>
                <button
                    type='button'
                    className='rounded px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-[#25272d] hover:text-foreground'
                    onClick={onClose}
                >
                    Done
                </button>
            </div>
            <div className='flex items-center justify-between gap-2 px-0.5'>
                <button
                    type='button'
                    className='rounded p-1 text-muted-foreground transition-colors hover:bg-[#25272d] hover:text-foreground'
                    onClick={() => move(-1)}
                    aria-label='Previous month'
                >
                    <LuChevronLeft className='size-3.5' aria-hidden='true' />
                </button>
                <span className='text-xs font-semibold text-foreground' aria-live='polite'>
                    {month.toLocaleDateString(undefined, { month: 'long', year: 'numeric' })}
                </span>
                <button
                    type='button'
                    className='rounded p-1 text-muted-foreground transition-colors hover:bg-[#25272d] hover:text-foreground disabled:opacity-30'
                    onClick={() => move(1)}
                    disabled={month.getFullYear() === today.getFullYear() && month.getMonth() >= today.getMonth()}
                    aria-label='Next month'
                >
                    <LuChevronRight className='size-3.5' aria-hidden='true' />
                </button>
            </div>
            <div className='grid grid-cols-7 gap-y-0.5 text-center text-xs tabular-nums'>
                {weekdays.map((day) => (
                    <span key={day} className='py-1 text-[11px] font-medium text-muted-foreground'>
                        {day}
                    </span>
                ))}
                {Array.from({ length: offset }, (_, i) => (
                    <span key={`pad-${i}`} />
                ))}
                {Array.from({ length: daysInMonth }, (_, i) => {
                    const day = new Date(month.getFullYear(), month.getMonth(), i + 1)
                    const dayMs = day.getTime()
                    const isStart = dayMs === fromDay
                    const isEnd = dayMs === toDay
                    const inSpan = Number.isFinite(rangeLow) && dayMs > rangeLow && dayMs < rangeHigh
                    const isToday = dayMs === todayDay
                    const disabled = dayMs > todayDay
                    return (
                        <button
                            key={dayMs}
                            type='button'
                            className={`rounded py-1 text-xs transition-colors disabled:cursor-default disabled:opacity-25 ${
                                isStart || isEnd
                                    ? 'bg-primary font-semibold text-primary-foreground'
                                    : inSpan
                                      ? 'bg-primary/15 text-foreground hover:bg-primary/25'
                                      : isToday
                                        ? 'font-semibold text-foreground ring-1 ring-[#4b4e57] hover:bg-[#282a30]'
                                        : 'text-muted-foreground hover:bg-[#282a30] hover:text-foreground'
                            }`}
                            aria-label={day.toLocaleDateString(undefined, { dateStyle: 'full' })}
                            aria-pressed={activeEndpoint === 'from' ? isStart : isEnd}
                            disabled={disabled}
                            onClick={() => onPickDay(day)}
                        >
                            {i + 1}
                        </button>
                    )
                })}
            </div>
            <div className='flex items-center justify-between gap-2 border-t border-[#2a2c31] pt-2 text-[11px] text-muted-foreground'>
                <span>{activeEndpoint === 'from' ? 'Start time' : 'End time'}</span>
                <TimeSelector
                    value={timeValue}
                    label={activeEndpoint === 'from' ? 'Start time' : 'End time'}
                    container={timePopoverContainer}
                    onChange={onTimeChange}
                />
            </div>
        </div>
    )
}

function RangeOptions({
    value,
    timePopoverContainer,
    apply,
}: {
    value: MonitorHistoryRange
    timePopoverContainer?: HTMLElement | null
    apply: (range: MonitorHistoryRange) => void
}) {
    const [draft, setDraft] = useState(() =>
        typeof value === 'string'
            ? { from: 'now-' + value, to: 'now' }
            : { from: displayTime(value.from, true), to: displayTime(value.to, true) },
    )
    const [search, setSearch] = useState('')
    const [error, setError] = useState('')
    const [calendar, setCalendar] = useState<Endpoint | null>(null)
    const inputs = useRef<Record<Endpoint, HTMLInputElement | null>>({ from: null, to: null })
    const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'Local'
    const utcOffset = formatUtcOffset()
    const searchText = search.trim().toLowerCase()
    const visiblePresets = QUICK_RANGES.filter(
        (option) =>
            !searchText ||
            option.label.toLowerCase().includes(searchText) ||
            (option.keywords && option.keywords.toLowerCase().includes(searchText)),
    )

    function update(endpoint: Endpoint, nextValue: string) {
        setDraft((old) => ({ ...old, [endpoint]: nextValue }))
        setError('')
    }

    function submit(event: SubmitEvent<HTMLFormElement>) {
        event.preventDefault()
        const from = draft.from.trim().replace(/^now/i, 'now')
        const to = draft.to.trim().replace(/^now/i, 'now')
        const relative = MonitorRangeSchema.safeParse(from.replace(/^now-/, '').toLowerCase())
        if (to === 'now' && relative.success && !from.includes('/')) {
            apply(relative.data)
            return
        }
        const now = Date.now()
        const start = parseTime(from, now)
        const end = parseTime(to, now)
        if (!Number.isFinite(start) || !Number.isFinite(end)) {
            setError('Enter YYYY-MM-DD HH:mm:ss or relative syntax like now-2h.')
            return
        }
        if (end > now) {
            setError('The end time must be now or earlier.')
            return
        }
        const fixed = MonitorHistoryWindowSchema.safeParse({
            from: new Date(start).toISOString(),
            to: new Date(end).toISOString(),
        })
        if (!fixed.success) {
            setError(fixed.error.issues[0].message)
            return
        }
        apply({
            from: isTimeExpression(from) ? from : fixed.data.from,
            to: isTimeExpression(to) ? to : fixed.data.to,
        })
    }

    const now = Date.now()
    const parsedFromMs = parseTime(draft.from.trim(), now)
    const parsedToMs = parseTime(draft.to.trim(), now)
    const activeCalendarMs = calendar === 'from' ? parsedFromMs : parsedToMs
    const activeTimeValue = Number.isFinite(activeCalendarMs)
        ? localTimestamp(new Date(activeCalendarMs)).slice(11, 16)
        : calendar === 'from'
          ? '00:00'
          : '23:59'

    function handlePickDay(day: Date) {
        if (!calendar) return
        const base = new Date(day.getFullYear(), day.getMonth(), day.getDate())
        if (Number.isFinite(activeCalendarMs)) {
            const current = new Date(activeCalendarMs)
            base.setHours(current.getHours(), current.getMinutes(), current.getSeconds())
        } else if (calendar === 'to') {
            base.setHours(23, 59, 59)
        }
        const clamped = new Date(Math.min(base.getTime(), Date.now()))
        update(calendar, localTimestamp(clamped))
        if (calendar === 'from') {
            setCalendar('to')
        } else {
            inputs.current.to?.focus()
            setCalendar(null)
        }
    }

    function handleTimeChange(hhmm: string) {
        if (!calendar || !/^\d{2}:\d{2}$/.test(hhmm)) return
        const [hours, minutes] = hhmm.split(':').map(Number)
        const base = new Date(Number.isFinite(activeCalendarMs) ? activeCalendarMs : Date.now())
        base.setHours(hours, minutes, calendar === 'to' ? 59 : 0)
        const clamped = new Date(Math.min(base.getTime(), Date.now()))
        update(calendar, localTimestamp(clamped))
    }

    return (
        <div className='grid'>
            <div className='grid max-h-[calc(min(90dvh,740px)-88px)] overflow-y-auto min-[560px]:grid-cols-[minmax(0,1.2fr)_minmax(0,1fr)]'>
                <div className='grid content-start gap-4 border-b border-[#2d2e33] p-4 min-[560px]:border-r min-[560px]:border-b-0'>
                    <form className='grid gap-3' onSubmit={submit}>
                        <h3 className='text-[13px] font-semibold tracking-tight text-foreground'>
                            Absolute time range
                        </h3>
                        <div className='grid gap-2.5'>
                            {(['from', 'to'] as const).map((endpoint) => {
                                const label = endpoint === 'from' ? 'From' : 'To'
                                const inputId = `time-range-${endpoint}`
                                return (
                                    <div key={endpoint} className='grid gap-1'>
                                        <label
                                            htmlFor={inputId}
                                            className='text-[11px] font-medium text-muted-foreground'
                                        >
                                            {label}
                                        </label>
                                        <div className='flex items-center overflow-hidden rounded-md border border-[#3a3b40] bg-[#141518] focus-within:border-[#6e7075]'>
                                            <input
                                                id={inputId}
                                                ref={(element) => {
                                                    inputs.current[endpoint] = element
                                                }}
                                                className='min-w-0 flex-1 bg-transparent px-2.5 py-1.5 font-mono text-xs tabular-nums text-foreground outline-none placeholder:text-muted-foreground/60'
                                                placeholder={endpoint === 'from' ? 'now-15m' : 'now'}
                                                spellCheck={false}
                                                value={draft[endpoint]}
                                                onChange={(event) => update(endpoint, event.target.value)}
                                            />
                                            <button
                                                type='button'
                                                className='flex shrink-0 items-center justify-center border-l border-[#3a3b40] px-2.5 py-1.5 text-muted-foreground transition-colors hover:bg-[#23252a] hover:text-foreground aria-expanded:bg-[#282a30] aria-expanded:text-foreground'
                                                aria-label={`Open calendar for ${label.toLowerCase()}`}
                                                aria-expanded={calendar === endpoint}
                                                onClick={() =>
                                                    setCalendar((old) => (old === endpoint ? null : endpoint))
                                                }
                                            >
                                                <LuCalendarDays className='size-3.5' aria-hidden='true' />
                                            </button>
                                        </div>
                                    </div>
                                )
                            })}
                        </div>
                        {calendar && (
                            <RangeCalendar
                                key={calendar}
                                fromMs={parsedFromMs}
                                toMs={parsedToMs}
                                activeEndpoint={calendar}
                                timeValue={activeTimeValue}
                                timePopoverContainer={timePopoverContainer}
                                onEndpointChange={setCalendar}
                                onPickDay={handlePickDay}
                                onTimeChange={handleTimeChange}
                                onClose={() => setCalendar(null)}
                            />
                        )}
                        {error && (
                            <p role='alert' className='text-xs text-destructive'>
                                {error}
                            </p>
                        )}
                        <Button className='h-8 w-full text-xs font-semibold' type='submit'>
                            Apply time range
                        </Button>
                    </form>
                </div>
                <section className='grid content-start gap-2.5 p-3' aria-label='Quick ranges'>
                    <div className='relative flex items-center rounded-md border border-[#3a3b40] bg-[#141518] focus-within:border-[#6e7075]'>
                        <LuSearch
                            className='pointer-events-none ml-2.5 size-3.5 shrink-0 text-muted-foreground'
                            aria-hidden='true'
                        />
                        <input
                            type='text'
                            className='min-w-0 flex-1 bg-transparent px-2 py-1.5 text-xs text-foreground outline-none placeholder:text-muted-foreground/70'
                            aria-label='Search quick ranges'
                            placeholder='Search quick ranges'
                            value={search}
                            onChange={(event) => setSearch(event.target.value)}
                            onKeyDown={(event) => {
                                if (event.key === 'Enter' && visiblePresets.length > 0) {
                                    event.preventDefault()
                                    apply(visiblePresets[0].range)
                                }
                            }}
                        />
                        {search && (
                            <button
                                type='button'
                                className='mr-1 rounded p-1 text-muted-foreground hover:text-foreground'
                                aria-label='Clear search'
                                onClick={() => setSearch('')}
                            >
                                <LuX className='size-3' aria-hidden='true' />
                            </button>
                        )}
                    </div>
                    <div className='grid max-h-[21.5rem] gap-0.5 overflow-y-auto pr-0.5'>
                        {visiblePresets.map((option, index) => {
                            const selected = rangesEqual(value, option.range)
                            const prev = index > 0 ? visiblePresets[index - 1] : null
                            const showGroupDivider = !searchText && prev && prev.group !== option.group
                            return (
                                <div key={option.id}>
                                    {showGroupDivider && (
                                        <div role='separator' className='my-1.5 border-t border-[#2d2e33]' />
                                    )}
                                    <button
                                        type='button'
                                        aria-pressed={selected}
                                        className={`relative flex w-full items-center justify-between gap-2 rounded-md py-1.5 pr-2.5 pl-3 text-left text-[13px] transition-colors ${
                                            selected
                                                ? 'bg-primary/12 font-medium text-foreground before:absolute before:inset-y-1.5 before:left-0 before:w-0.5 before:rounded-full before:bg-primary'
                                                : 'text-muted-foreground hover:bg-[#282a30] hover:text-foreground'
                                        }`}
                                        onClick={() => apply(option.range)}
                                    >
                                        <span>{option.label}</span>
                                        {selected && (
                                            <LuCheck className='size-3.5 shrink-0 text-primary' aria-hidden='true' />
                                        )}
                                    </button>
                                </div>
                            )
                        })}
                        {!visiblePresets.length && (
                            <p className='px-2.5 py-2 text-xs text-muted-foreground' role='status'>
                                No matching ranges.
                            </p>
                        )}
                    </div>
                </section>
            </div>
            <footer className='flex flex-wrap items-center justify-between gap-2 rounded-b-xl border-t border-[#2d2e33] bg-[#151619] px-4 py-2 text-xs'>
                <span className='inline-flex items-center gap-1.5 text-muted-foreground'>
                    <LuGlobe className='size-3.5 shrink-0' aria-hidden='true' />
                    <span>Browser Time</span>
                    <span aria-hidden='true'>·</span>
                    <span className='font-mono text-foreground'>{timeZone}</span>
                </span>
                <span className='rounded bg-[#25272d] px-1.5 py-0.5 font-mono text-[11px] tabular-nums text-muted-foreground'>
                    {utcOffset}
                </span>
            </footer>
        </div>
    )
}

export default function TimeRangePicker({
    value,
    onChange,
    onZoomOut,
    fullWidth = false,
}: {
    value: MonitorHistoryRange
    onChange: (range: MonitorHistoryRange) => void
    onZoomOut?: () => void
    fullWidth?: boolean
}) {
    const [open, setOpen] = useState(false)
    const [dialogContainer, setDialogContainer] = useState<HTMLDivElement | null>(null)
    const prevRange = shiftTimeRange(value, -1)
    const nextRange = shiftTimeRange(value, 1)
    const zoomRange = zoomOutTimeRange(value)

    return (
        <Dialog.Root open={open} onOpenChange={setOpen}>
            <div
                className={`inline-flex max-w-full shrink-0 items-stretch overflow-hidden rounded-[6px] border border-[#3e4046] bg-[#1e1f23] ${fullWidth ? 'w-full' : ''}`}
                role='group'
                aria-label='Time range controls'
            >
                <button
                    type='button'
                    className='flex items-center justify-center border-r border-[#3e4046] px-2 text-muted-foreground transition-colors hover:bg-[#2a2c31] hover:text-foreground active:bg-[#32343a] disabled:cursor-default disabled:opacity-35 disabled:hover:bg-transparent disabled:hover:text-muted-foreground'
                    disabled={!prevRange}
                    onClick={() => prevRange && onChange(prevRange)}
                    aria-label='Move time range backward'
                    title='Move time range backward'
                >
                    <LuChevronLeft className='size-3.5' aria-hidden='true' />
                </button>
                <Dialog.Trigger asChild>
                    <button
                        type='button'
                        className={`inline-flex min-h-[31px] min-w-0 items-center gap-2 border-r border-[#3e4046] px-2.5 py-1 text-[11px] font-medium text-[#ebecef] transition-colors hover:bg-[#2a2c31] active:bg-[#32343a] ${fullWidth ? 'flex-1 justify-center' : ''}`}
                        aria-label={`Time range, ${rangeLabel(value)}`}
                    >
                        <LuClock3 className='size-3.5 shrink-0 text-primary' aria-hidden='true' />
                        <span className='max-w-44 truncate text-left tabular-nums min-[520px]:max-w-none'>
                            {rangeLabel(value)}
                        </span>
                        <LuChevronDown
                            className={`size-3.5 shrink-0 text-muted-foreground transition-transform duration-150 ease-out ${open ? 'rotate-180' : ''}`}
                            aria-hidden='true'
                        />
                    </button>
                </Dialog.Trigger>
                <button
                    type='button'
                    className='flex items-center justify-center border-r border-[#3e4046] px-2 text-muted-foreground transition-colors hover:bg-[#2a2c31] hover:text-foreground active:bg-[#32343a] disabled:cursor-default disabled:opacity-35 disabled:hover:bg-transparent disabled:hover:text-muted-foreground'
                    disabled={!nextRange}
                    onClick={() => nextRange && onChange(nextRange)}
                    aria-label='Move time range forward'
                    title='Move time range forward'
                >
                    <LuChevronRight className='size-3.5' aria-hidden='true' />
                </button>
                <button
                    type='button'
                    className='flex items-center justify-center px-2 text-muted-foreground transition-colors hover:bg-[#2a2c31] hover:text-foreground active:bg-[#32343a] disabled:cursor-default disabled:opacity-35 disabled:hover:bg-transparent disabled:hover:text-muted-foreground'
                    disabled={!onZoomOut && !zoomRange}
                    onClick={() => {
                        if (onZoomOut) onZoomOut()
                        else if (zoomRange) onChange(zoomRange)
                    }}
                    aria-label={onZoomOut ? 'Return to previous range' : 'Zoom out time range'}
                    title={onZoomOut ? 'Return to previous range' : 'Zoom out time range'}
                >
                    <LuZoomOut className='size-3.5' aria-hidden='true' />
                </button>
            </div>
            <Dialog.Portal>
                <Dialog.Overlay className='fixed inset-0 z-50 bg-black/60 backdrop-blur-[2px]' />
                <Dialog.Content
                    ref={setDialogContainer}
                    aria-label='Select time range'
                    aria-describedby={undefined}
                    className='fixed inset-0 z-50 m-auto h-fit w-[min(40rem,calc(100vw-1.5rem))] rounded-xl border border-[#3a3b40] bg-[#1c1d21] p-0 text-popover-foreground shadow-2xl outline-none'
                >
                    <div className='flex items-center justify-between gap-2 rounded-t-xl border-b border-[#2d2e33] bg-[#17181c] px-4 py-2.5'>
                        <Dialog.Title className='text-[13px] font-semibold tracking-tight text-foreground'>
                            Select time range
                        </Dialog.Title>
                        <Dialog.Close asChild>
                            <button
                                type='button'
                                aria-label='Close time range picker'
                                className='rounded-md p-1 text-muted-foreground transition-colors hover:bg-[#272930] hover:text-foreground'
                            >
                                <LuX className='size-4' aria-hidden='true' />
                            </button>
                        </Dialog.Close>
                    </div>
                    <RangeOptions
                        key={String(open)}
                        value={value}
                        timePopoverContainer={dialogContainer}
                        apply={(range) => {
                            onChange(range)
                            setOpen(false)
                        }}
                    />
                </Dialog.Content>
            </Dialog.Portal>
        </Dialog.Root>
    )
}
