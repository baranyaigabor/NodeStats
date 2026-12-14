import { LuArrowDown, LuArrowUp, LuArrowUpDown } from 'react-icons/lu'
import type { SortDirection } from './sorting'
import './insights.css'

const ARIA_SORT: Record<SortDirection, 'ascending' | 'descending'> = { asc: 'ascending', desc: 'descending' }

function SortIcon({ direction }: { direction: SortDirection | undefined }) {
    if (direction === undefined) return <LuArrowUpDown aria-hidden='true' />
    return direction === 'asc' ? <LuArrowUp aria-hidden='true' /> : <LuArrowDown aria-hidden='true' />
}

/**
 * Column header of a sortable table. The button names the column, and `aria-sort` tells a screen reader which
 * column is sorted and how.
 * @param props.label Text of the column.
 * @param props.direction Current direction when this column is the sorted one, otherwise `undefined`.
 * @param props.onSort Called when the viewer activates the header.
 */
export function SortableHeader({
    label,
    direction,
    onSort,
}: {
    label: string
    direction: SortDirection | undefined
    onSort: () => void
}) {
    return (
        <th scope='col' aria-sort={direction ? ARIA_SORT[direction] : 'none'}>
            <button type='button' className='insight-sort' onClick={onSort}>
                {label}
                <SortIcon direction={direction} />
            </button>
        </th>
    )
}
