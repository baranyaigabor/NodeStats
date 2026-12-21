import { hostLoadNotices } from './host-load'
import type { HostLoadState } from './useHostLoad'

const TONES = {
    warning: 'border-rose-500/40 bg-rose-500/10 text-rose-100',
    info: 'border-[#35363c] bg-[#1b1c21] text-[#c9cad1]',
} as const

/**
 * What the host does right now, for the start dialog: the containers and services that run with the production
 * warning, how busy the processor is, or that the host looks idle. It says so while the live sample is read and when
 * it cannot be read, instead of leaving the question open.
 * @param state The load of the host as the dialog read it.
 */
export default function HostLoadNotes({ state }: { state: HostLoadState }) {
    if (state.status === 'loading') {
        return (
            <p role='status' className='text-muted-foreground' data-testid='host-load-loading'>
                Reading what this host is doing right now…
            </p>
        )
    }
    const notices = hostLoadNotices(state.status === 'ready' ? state.load : undefined)
    return (
        <ul aria-label='What the host is doing' className='grid gap-1.5' data-testid='host-load'>
            {notices.map((notice) => (
                <li
                    key={notice.text}
                    data-tone={notice.tone}
                    className={`rounded-lg border p-2.5 ${TONES[notice.tone]}`}
                >
                    {notice.text}
                </li>
            ))}
        </ul>
    )
}
