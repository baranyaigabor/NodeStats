'use client'

import { LuX } from 'react-icons/lu'
import { targetColor } from './compare-chart-model'
import type { CompareTarget } from './compare-link'
import type { ResolvedTarget } from './compare-selection'

/**
 * Removable list of the selected items. The color of a chip is the color of the item's lines in every chart.
 * @param props.targets Resolved selection.
 * @param props.order Target ids in selection order, which decides the colors.
 * @param props.onRemove Called with the target to remove.
 */
export default function CompareChips({
    targets,
    order,
    onRemove,
}: {
    targets: readonly ResolvedTarget[]
    order: readonly string[]
    onRemove: (target: CompareTarget) => void
}) {
    return (
        <ul className='compare-chips' aria-label='Selected items'>
            {targets.map((target) => (
                <li key={target.id} data-target={target.id}>
                    <span
                        className='compare-swatch'
                        style={{ background: targetColor(order.indexOf(target.id)) }}
                        aria-hidden='true'
                    />
                    <span>
                        {target.name}
                        {target.kind === 'workload' && <small>{target.nodeName}</small>}
                    </span>
                    <button
                        type='button'
                        aria-label={`Remove ${target.name}`}
                        onClick={() => onRemove({ nodeId: target.nodeId, workloadId: target.workloadId })}
                    >
                        <LuX aria-hidden='true' />
                    </button>
                </li>
            ))}
        </ul>
    )
}
