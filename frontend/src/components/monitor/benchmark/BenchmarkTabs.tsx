'use client'

import { useRef, type KeyboardEvent } from 'react'
import { BENCHMARK_TABS, tabLabel, type BenchmarkTab } from './benchmark-modes'

/** Id of the tab button of a tab, which the tab panel points back at. */
export const tabButtonId = (tab: BenchmarkTab) => `benchmark-tab-${tab}`

/** Id of the tab panel the tab buttons control. */
export const BENCHMARK_TAB_PANEL_ID = 'benchmark-tab-panel'

/**
 * The tab bar of the benchmark panel: the standard benchmark, the stress test and the stability check. The arrow keys
 * move between the tabs.
 * @param props.tab The shown tab.
 * @param props.onChange Called when another tab is chosen.
 */
export default function BenchmarkTabs({ tab, onChange }: { tab: BenchmarkTab; onChange: (tab: BenchmarkTab) => void }) {
    const buttons = useRef(new Map<BenchmarkTab, HTMLButtonElement>())

    function move(event: KeyboardEvent, index: number) {
        const step = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0
        if (step === 0) return
        event.preventDefault()
        const next = BENCHMARK_TABS[(index + step + BENCHMARK_TABS.length) % BENCHMARK_TABS.length]!
        onChange(next)
        buttons.current.get(next)?.focus()
    }

    return (
        <div role='tablist' aria-label='Kind of test' className='flex gap-1 border-b border-[#262830] px-3.5 pt-2'>
            {BENCHMARK_TABS.map((entry, index) => (
                <button
                    key={entry}
                    ref={(element) => {
                        if (element) buttons.current.set(entry, element)
                        else buttons.current.delete(entry)
                    }}
                    id={tabButtonId(entry)}
                    type='button'
                    role='tab'
                    aria-selected={entry === tab}
                    aria-controls={BENCHMARK_TAB_PANEL_ID}
                    tabIndex={entry === tab ? 0 : -1}
                    onClick={() => onChange(entry)}
                    onKeyDown={(event) => move(event, index)}
                    className={`-mb-px rounded-t-lg border border-b-0 px-3 py-1.5 text-xs font-medium transition-colors ${
                        entry === tab
                            ? 'border-[#262830] bg-[#121317] text-foreground'
                            : 'border-transparent text-muted-foreground hover:text-foreground'
                    }`}
                >
                    {tabLabel(entry)}
                </button>
            ))}
        </div>
    )
}
