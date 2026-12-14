import { LuTriangleAlert } from 'react-icons/lu'
import './sections.css'

/**
 * Notice inside a panel for a section that has data the panel cannot read, for example a payload from a newer
 * agent. It says so instead of drawing zeros or an empty chart.
 * @param props.title Short statement of the problem.
 * @param props.children Longer explanation.
 */
export default function PayloadNotice({ title, children }: { title: string; children?: string }) {
    return (
        <div className='section-empty' role='status' data-state='unreadable'>
            <LuTriangleAlert aria-hidden='true' />
            <b>{title}</b>
            {children && <p>{children}</p>}
        </div>
    )
}
