import { type CleanupInventoryView } from '@fullstack-starter/shared'
import { LEVEL_BAR_STYLES } from './CleanupRiskBadge'
import { levelLabel, levelTotals, listIsComplete, riskSummaryText, type InventoryGrouping } from './cleanup-risk'

const GROUPINGS: { value: InventoryGrouping; label: string }[] = [
    { value: 'risk', label: 'By risk' },
    { value: 'kind', label: 'By kind' },
]

/**
 * The summary above the inventory: the reclaimable space per level as a sentence and a bar, and the switch
 * between the arrangement by risk and by kind. The sentence carries the numbers, the bar only illustrates them.
 * @param view The inventory.
 * @param grouping The arrangement in use.
 * @param onGroupingChange Called when the user picks the other arrangement.
 */
export default function CleanupRiskSummary({
    view,
    grouping,
    onGroupingChange,
}: {
    view: CleanupInventoryView
    grouping: InventoryGrouping
    onGroupingChange: (grouping: InventoryGrouping) => void
}) {
    const totals = levelTotals(view.resources)
    const reclaimable = totals.filter((entry) => entry.level !== 'protected' && entry.bytes > 0)
    const sum = reclaimable.reduce((total, entry) => total + entry.bytes, 0)
    return (
        <div className='grid gap-2 px-3.5 pt-1' data-testid='cleanup-risk-summary'>
            <div className='flex flex-wrap items-center justify-between gap-2'>
                <p className='text-xs text-foreground'>{riskSummaryText(totals, listIsComplete(view))}</p>
                <div role='group' aria-label='Arrange the inventory' className='inline-flex gap-1'>
                    {GROUPINGS.map(({ value, label }) => (
                        <button
                            key={value}
                            type='button'
                            aria-pressed={grouping === value}
                            onClick={() => onGroupingChange(value)}
                            className={`h-7 rounded-lg border px-2.5 text-xs transition-colors ${
                                grouping === value
                                    ? 'border-primary/40 bg-primary/12 text-primary'
                                    : 'border-[#33353e] bg-[#1d1f25] text-muted-foreground hover:bg-[#23252c]'
                            }`}
                        >
                            {label}
                        </button>
                    ))}
                </div>
            </div>
            {sum > 0 && (
                <div className='flex h-1.5 overflow-hidden rounded-full bg-[#22242a]' aria-hidden='true'>
                    {reclaimable.map((entry) => (
                        <div
                            key={entry.level}
                            title={levelLabel(entry.level)}
                            className={LEVEL_BAR_STYLES[entry.level]}
                            style={{ width: `${(entry.bytes / sum) * 100}%` }}
                        />
                    ))}
                </div>
            )}
        </div>
    )
}
