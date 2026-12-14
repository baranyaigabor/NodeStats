'use client'

import { fmt } from '../data'
import { coreKey, coreNumber } from './core-topology'
import { heatColor, heatTextColor } from './heatmap-color'
import type { LiveGroupView } from './heatmap-view-model'

/**
 * Compact live view of every core as a tile whose color follows the load. A core without a reading shows the
 * no-data pattern, never 0 percent.
 * @param props.groups Labeled blocks of tiles.
 * @param props.onPick Reports the metric key of a clicked core.
 */
export default function CoreLiveGrid({
    groups,
    onPick,
}: {
    groups: readonly LiveGroupView[]
    onPick: (key: string) => void
}) {
    return (
        <div className='core-live'>
            {groups.map(({ group, tiles }) => (
                <section key={group.id} aria-label={group.label ?? 'All cores'}>
                    {group.label && (
                        <h3 className='core-group-title'>
                            {group.label} <small>{tiles.length} cores</small>
                        </h3>
                    )}
                    <div className='core-live-grid'>
                        {tiles.map(({ id, value }) => {
                            const background = heatColor(value)
                            const reading = value === null ? 'no reading' : fmt(value, '%')
                            return (
                                <button
                                    key={id}
                                    type='button'
                                    className={background ? 'core-live-tile' : 'core-live-tile core-no-data'}
                                    style={background ? { background, color: heatTextColor(value) } : undefined}
                                    title={`Core ${coreNumber(id)}: ${reading}`}
                                    aria-label={`Core ${coreNumber(id)}: ${reading}`}
                                    onClick={() => onPick(coreKey(id))}
                                >
                                    {coreNumber(id)}
                                </button>
                            )
                        })}
                    </div>
                </section>
            ))}
        </div>
    )
}
