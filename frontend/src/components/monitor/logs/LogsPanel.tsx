'use client'

import { useCallback, useMemo, useRef, useState } from 'react'
import { LuScrollText } from 'react-icons/lu'
import type { SectionPanelProps } from '../sections/section-types'
import { useSession } from '@/lib/use-session'
import { resolveLogTarget, type LogTarget } from './log-target'
import LogViewer from './LogViewer'
import { useEndToast } from './use-end-toast'
import { useLogViewer } from './use-log-viewer'
import { useLogsPalette } from './use-logs-palette'

function Unavailable({ reason }: { reason: string }) {
    return (
        <div className='section-empty' role='status'>
            <LuScrollText aria-hidden='true' />
            <b>No log to read</b>
            <p>{reason}</p>
        </div>
    )
}

function TargetLogs({ nodeId, target }: { nodeId: string; target: LogTarget }) {
    const { controller, snapshot } = useLogViewer(nodeId, target.id)
    useEndToast(`${nodeId}:${target.id}`, snapshot.status)
    const [startSignal, setStartSignal] = useState(0)
    const root = useRef<HTMLDivElement>(null)
    const open = useCallback(() => {
        root.current?.scrollIntoView({ block: 'nearest' })
        setStartSignal((signal) => signal + 1)
    }, [])
    useLogsPalette(nodeId, target, open)
    return (
        <LogViewer
            controller={controller}
            snapshot={snapshot}
            workloadName={target.name}
            startSignal={startSignal}
            rootRef={root}
        />
    )
}

function GroupLogs({ nodeId, choices }: { nodeId: string; choices: readonly LogTarget[] }) {
    const [pickedId, setPickedId] = useState('')
    const picked = useMemo(() => choices.find((choice) => choice.id === pickedId), [choices, pickedId])
    const account = useSession().data?.user.id ?? 'none'
    return (
        <div className='log-group'>
            <label className='log-window'>
                <span>Log of</span>
                <select className='outline-btn' value={pickedId} onChange={(event) => setPickedId(event.target.value)}>
                    <option value=''>Choose a member</option>
                    {choices.map((choice) => (
                        <option key={choice.id} value={choice.id}>
                            {choice.name}
                        </option>
                    ))}
                </select>
            </label>
            {picked ? (
                <TargetLogs key={`${account}|${nodeId}|${picked.id}`} nodeId={nodeId} target={picked} />
            ) : (
                <p className='log-empty'>This group has several members. Choose one to read its log.</p>
            )}
        </div>
    )
}

/**
 * The Logs panel of a workload. A container or pod streams its own log, a group offers its members, and anything
 * else says why there is no log. The viewer is keyed by account, node and workload, so another account or
 * workload never sees the lines of the previous one and the previous stream ends.
 * @param props Panel props from the registry.
 */
export default function LogsPanel({ nodeId, workload }: SectionPanelProps) {
    const account = useSession().data?.user.id ?? 'none'
    const resolution = resolveLogTarget(workload)
    switch (resolution.kind) {
        case 'ready':
            return (
                <TargetLogs
                    key={`${account}|${nodeId}|${resolution.target.id}`}
                    nodeId={nodeId}
                    target={resolution.target}
                />
            )
        case 'choose':
            return (
                <GroupLogs key={`${account}|${nodeId}|${workload?.id}`} nodeId={nodeId} choices={resolution.choices} />
            )
        case 'unavailable':
            return <Unavailable reason={resolution.reason} />
        default: {
            const unreachable: never = resolution
            throw new Error(`Unknown resolution ${JSON.stringify(unreachable)}`)
        }
    }
}
