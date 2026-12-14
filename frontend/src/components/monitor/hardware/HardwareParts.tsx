import type { ReactNode } from 'react'
import { MISSING_VALUE } from '../sections/section-status-model'
import type { Stat } from './hardware-format'
import { usageLevelLabel, type UsageLevel } from './usage-level'
import './hardware.css'

/**
 * List of labelled figures. Only the figures the host reported are passed in, so the list never shows a
 * placeholder for something that is not there.
 * @param props.stats Figures in display order.
 * @param props.label Name of the list for assistive technology.
 */
export function StatGrid({ stats, label }: { stats: readonly Stat[]; label: string }) {
    if (stats.length === 0) return null
    return (
        <dl className='hw-stats' aria-label={label}>
            {stats.map((stat) => (
                <div key={stat.label}>
                    <dt>{stat.label}</dt>
                    <dd>
                        {stat.value}
                        {stat.note && <small>{stat.note}</small>}
                    </dd>
                </div>
            ))}
        </dl>
    )
}

/**
 * Bar that shows a usage against its limit. The share and the level are written next to the bar, so the bar is
 * only a picture of the numbers. A usage without a known limit draws an empty bar and says so.
 * @param props.label What the bar measures, for assistive technology.
 * @param props.percent Usage in percent, `undefined` when the limit is unknown.
 * @param props.level Level of the usage.
 * @param props.children Text next to the bar, for example the used and total size.
 */
export function UsageBar({
    label,
    percent,
    level,
    children,
}: {
    label: string
    percent?: number
    level: UsageLevel
    children?: ReactNode
}) {
    const width = percent === undefined ? 0 : Math.min(100, Math.max(0, percent))
    const levelText = usageLevelLabel(level)
    return (
        <div className='hw-usage' data-level={level}>
            <div
                className='hw-bar'
                role='img'
                aria-label={percent === undefined ? `${label}: limit unknown` : `${label}: ${Math.round(percent)}%`}
            >
                <i style={{ width: `${width}%` }} />
            </div>
            <span className='hw-usage-text'>
                {children}
                {percent !== undefined && <b>{percent < 10 ? percent.toFixed(1) : Math.round(percent)}%</b>}
                {percent === undefined && <b>{MISSING_VALUE}</b>}
                {levelText && <em>{levelText}</em>}
            </span>
        </div>
    )
}
