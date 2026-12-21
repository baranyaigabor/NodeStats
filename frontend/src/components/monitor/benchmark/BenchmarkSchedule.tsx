'use client'

import { useId } from 'react'
import type { BenchmarkScheduleController } from './useBenchmarkSchedule'

const INTERVAL_DAYS = [1, 3, 7, 14, 30] as const

/**
 * The opt-in schedule of the standard benchmark of the local machine. It is off by default. When on, a run starts
 * only inside the time window, after the machine was idle, on AC power and at most once per interval, so the trend
 * of the results fills in without anyone starting runs. Turning it on asks for a native confirmation.
 * @param controller The schedule and the action that changes it.
 */
export default function BenchmarkSchedule({ controller }: { controller: BenchmarkScheduleController }) {
    const { schedule, busy, error, update } = controller
    const id = useId()
    if (!schedule) return null
    const intervalDays = schedule.minIntervalHours / 24
    return (
        <section aria-labelledby={`${id}-title`} data-testid='benchmark-schedule' className='border-t border-[#262830]'>
            <div className='grid gap-2 px-3.5 py-3 text-xs'>
                <label className='inline-flex items-center gap-2'>
                    <input
                        type='checkbox'
                        checked={schedule.enabled}
                        disabled={busy}
                        onChange={(event) => void update({ enabled: event.target.checked })}
                        className='size-3.5 accent-primary'
                    />
                    <span id={`${id}-title`} className='font-medium text-foreground'>
                        Run the standard benchmark automatically
                    </span>
                </label>
                <p className='text-muted-foreground'>
                    Off by default. A run starts only when the machine is idle, on AC power and inside the time window,
                    so the trend fills in without you starting runs.
                </p>
                <div className='flex flex-wrap items-center gap-3 text-muted-foreground'>
                    <label className='inline-flex items-center gap-1.5'>
                        <span>From</span>
                        <input
                            type='time'
                            value={schedule.windowStart}
                            disabled={busy}
                            onChange={(event) => event.target.value && void update({ windowStart: event.target.value })}
                            className='h-7 rounded-md border border-[#33353e] bg-transparent px-1.5 text-foreground'
                        />
                    </label>
                    <label className='inline-flex items-center gap-1.5'>
                        <span>to</span>
                        <input
                            type='time'
                            value={schedule.windowEnd}
                            disabled={busy}
                            onChange={(event) => event.target.value && void update({ windowEnd: event.target.value })}
                            className='h-7 rounded-md border border-[#33353e] bg-transparent px-1.5 text-foreground'
                        />
                    </label>
                    <label className='inline-flex items-center gap-1.5'>
                        <span>at most once every</span>
                        <select
                            value={
                                INTERVAL_DAYS.includes(intervalDays as (typeof INTERVAL_DAYS)[number])
                                    ? intervalDays
                                    : ''
                            }
                            disabled={busy}
                            onChange={(event) => void update({ minIntervalHours: Number(event.target.value) * 24 })}
                            className='h-7 rounded-md border border-[#33353e] bg-[#15161a] px-1.5 text-foreground'
                        >
                            {!INTERVAL_DAYS.includes(intervalDays as (typeof INTERVAL_DAYS)[number]) && (
                                <option value=''>{schedule.minIntervalHours} hours</option>
                            )}
                            {INTERVAL_DAYS.map((days) => (
                                <option key={days} value={days}>
                                    {days === 1 ? 'day' : `${days} days`}
                                </option>
                            ))}
                        </select>
                    </label>
                </div>
                {schedule.lastAttemptAt && (
                    <p className='text-muted-foreground'>
                        Last automatic run: {new Date(schedule.lastAttemptAt).toLocaleString()}
                    </p>
                )}
                {error && (
                    <p role='alert' className='text-rose-300'>
                        {error}
                    </p>
                )}
            </div>
        </section>
    )
}
