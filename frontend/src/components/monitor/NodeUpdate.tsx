'use client'

import { LuCircleAlert, LuCircleArrowUp, LuCircleCheck, LuLoaderCircle } from 'react-icons/lu'
import type { MonitorNode, UpdateJobStatus } from '@fullstack-starter/shared'
import { describeUpdateRequest, summarizeUpdate, updatePending, type UpdateTone } from './node-update'
import { useNodeUpdate, type NodeUpdateModel } from './useNodeUpdate'

const TONE_CLASSES: Record<UpdateTone, string> = {
    idle: 'text-muted-foreground',
    pending: 'text-primary',
    success: 'text-emerald-300',
    warning: 'text-amber-300',
    error: 'text-rose-300',
}

function ToneIcon({ tone }: { tone: UpdateTone }) {
    switch (tone) {
        case 'idle':
            return null
        case 'pending':
            return <LuLoaderCircle className='size-3.5 shrink-0 animate-spin' aria-hidden='true' />
        case 'success':
            return <LuCircleCheck className='size-3.5 shrink-0' aria-hidden='true' />
        case 'warning':
        case 'error':
            return <LuCircleAlert className='size-3.5 shrink-0' aria-hidden='true' />
        default: {
            const unreachable: never = tone
            return unreachable
        }
    }
}

function UpdateStatus({ job }: { job: UpdateJobStatus | null | undefined }) {
    const summary = summarizeUpdate(job)
    const settledAt = job?.finishedAt ?? job?.requestedAt
    return (
        <div role='status' className={'grid gap-1 text-[13px] ' + TONE_CLASSES[summary.tone]}>
            <span className='inline-flex items-center gap-2 font-medium'>
                <ToneIcon tone={summary.tone} />
                {summary.label}
            </span>
            {summary.detail && <span className='text-muted-foreground'>{summary.detail}</span>}
            {job && <span className='text-muted-foreground'>{describeUpdateRequest(job)}</span>}
            {job && settledAt && (
                <time dateTime={settledAt} className='text-muted-foreground'>
                    {new Date(settledAt).toLocaleString()}
                </time>
            )}
        </div>
    )
}

function UpdateButtons(model: NodeUpdateModel) {
    const pending = updatePending(model.job)
    if (model.confirming) {
        return (
            <div className='grid gap-2'>
                <small>
                    The agent restarts during the update and goes back to the current version on its own if the new
                    version does not start.
                </small>
                <button
                    type='button'
                    className='primary-btn'
                    disabled={model.sending}
                    onClick={() => void model.confirm()}
                >
                    {model.sending ? 'Starting…' : 'Confirm update'}
                </button>
                <button type='button' className='outline-btn w-full justify-center' onClick={model.cancel}>
                    Cancel
                </button>
            </div>
        )
    }
    return (
        <button
            type='button'
            className='outline-btn w-full justify-center'
            disabled={!model.gate.enabled || pending}
            title={model.gate.reason}
            onClick={model.ask}
        >
            {pending ? (
                <LuLoaderCircle className='animate-spin' aria-hidden='true' />
            ) : (
                <LuCircleArrowUp aria-hidden='true' />
            )}
            {pending ? 'Updating…' : 'Update agent'}
        </button>
    )
}

/**
 * The update action of one node: the installed version, the release to ask for, the last update with its final
 * status and the confirmation. Nothing is rendered when the node can not be updated from the dashboard.
 */
export function NodeUpdatePanel(model: NodeUpdateModel) {
    if (!model.gate.visible) return null
    const locked = !model.gate.enabled || model.confirming || updatePending(model.job)
    return (
        <section className='sheet-danger gap-3' aria-label='Agent update'>
            <h3 className='text-sm font-semibold'>Agent update</h3>
            <dl className='flex items-center justify-between gap-3 text-[13px]'>
                <dt className='text-muted-foreground'>Installed version</dt>
                <dd className='font-mono'>{model.agentVersion ?? 'Unknown'}</dd>
            </dl>
            <div className='grid grid-cols-2 gap-3'>
                <label>
                    Channel
                    <input
                        name='updateChannel'
                        placeholder='Default'
                        value={model.channel}
                        disabled={locked}
                        onChange={(event) => model.setChannel(event.target.value)}
                        autoComplete='off'
                        maxLength={32}
                    />
                </label>
                <label>
                    Version
                    <input
                        name='updateVersion'
                        placeholder='Latest'
                        value={model.version}
                        disabled={locked}
                        onChange={(event) => model.setVersion(event.target.value)}
                        autoComplete='off'
                        maxLength={32}
                    />
                </label>
            </div>
            {model.gate.reason && !model.gate.enabled && <small>{model.gate.reason}</small>}
            {model.error && (
                <p className='inline-error' role='alert'>
                    {model.error}
                </p>
            )}
            <UpdateButtons {...model} />
            <UpdateStatus job={model.job} />
        </section>
    )
}

/** The update action inside the node settings. */
export default function NodeUpdate({ node }: { node: MonitorNode }) {
    return <NodeUpdatePanel {...useNodeUpdate(node)} />
}
