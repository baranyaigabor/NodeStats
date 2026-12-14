import { InsightPill } from '../insights/InsightParts'
import { formatDateTime, formatSince } from '../insights/insight-format'
import { MISSING_VALUE } from '../sections/section-status-model'
import {
    VERDICT_VIEWS,
    describeCurrent,
    describeLastExit,
    generationOf,
    judgeContainer,
    type DeepTone,
} from './deep-model'
import type { DeepContainer } from './deep-sections'

interface DeepContainersProps {
    readonly containers: readonly DeepContainer[]
    readonly generations: ReadonlyMap<string, readonly DeepContainer[]>
    readonly recreated: ReadonlySet<string>
    readonly nowMs: number
}

function rowTone(tone: DeepTone): 'danger' | 'warn' | undefined {
    return tone === 'danger' || tone === 'warn' ? tone : undefined
}

function ContainerName({
    container,
    generations,
    recreated,
}: Pick<DeepContainersProps, 'generations' | 'recreated'> & { container: DeepContainer }) {
    const position = generationOf(generations, container)
    return (
        <>
            <b>{container.name ?? container.id}</b>
            <div className='insight-muted insight-mono deep-instance' title={container.id}>
                {container.instance ? `instance ${container.instance.slice(0, 12)}` : container.id}
            </div>
            <div className='deep-flags'>
                {position && (
                    <InsightPill
                        tone='muted'
                        title='Records with the same id but another instance are generations of one container. Counters and exit belong to one instance.'
                    >
                        Generation {position.index} of {position.total}
                    </InsightPill>
                )}
                {recreated.has(container.id) && (
                    <InsightPill
                        tone='warn'
                        title='A new instance appeared under this id while the view was open. Its restart count and exit start over.'
                    >
                        Recreated
                    </InsightPill>
                )}
            </div>
        </>
    )
}

function ContainerRow({
    container,
    generations,
    recreated,
    nowMs,
}: DeepContainersProps & { container: DeepContainer }) {
    const verdict = VERDICT_VIEWS[judgeContainer(container)]
    const current = describeCurrent(container)
    const exit = describeLastExit(container)
    return (
        <tr data-tone={rowTone(verdict.tone)}>
            <td className='insight-cell-wide'>
                <ContainerName container={container} generations={generations} recreated={recreated} />
            </td>
            <td>
                <InsightPill tone={verdict.tone} title={verdict.detail}>
                    {verdict.label}
                </InsightPill>
            </td>
            <td>
                <InsightPill tone={current.tone} title={container.waiting?.message}>
                    {current.text}
                </InsightPill>
            </td>
            <td>
                {exit ? (
                    <>
                        <InsightPill tone={exit.tone} title={container.lastExit?.message}>
                            {exit.text}
                        </InsightPill>
                        <div className='insight-muted' title={formatDateTime(container.lastExit?.finishedAt)}>
                            {formatSince(container.lastExit?.finishedAt, nowMs)}
                        </div>
                    </>
                ) : (
                    <span className='insight-muted'>No finished run on record</span>
                )}
            </td>
            <td className='insight-num'>{container.restartCount ?? MISSING_VALUE}</td>
            <td title={formatDateTime(container.startedAt)}>{formatSince(container.startedAt, nowMs)}</td>
        </tr>
    )
}

/**
 * Containers of the workload with the current state and the exit of the last run side by side, so an out of memory kill
 * and a crash loop are told apart.
 * @param props.containers Containers of the workload.
 * @param props.generations Result of `generationsOf`.
 * @param props.recreated Ids that were recreated while the view was open.
 * @param props.nowMs Time of this render.
 */
export default function DeepContainers(props: DeepContainersProps) {
    return (
        <div className='insight-table-wrap'>
            <table className='insight-table' aria-label='Containers of the workload'>
                <thead>
                    <tr>
                        <th scope='col'>Container</th>
                        <th scope='col'>Verdict</th>
                        <th scope='col'>Now</th>
                        <th scope='col'>Last run</th>
                        <th scope='col' className='insight-num'>
                            Restarts
                        </th>
                        <th scope='col'>Started</th>
                    </tr>
                </thead>
                <tbody>
                    {props.containers.map((container) => (
                        <ContainerRow
                            key={`${container.id}|${container.instance ?? ''}`}
                            {...props}
                            container={container}
                        />
                    ))}
                </tbody>
            </table>
        </div>
    )
}
