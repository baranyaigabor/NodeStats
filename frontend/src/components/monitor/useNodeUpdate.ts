import { useEffect, useState } from 'react'
import type { MonitorNode, NodeCapabilityStatus, UpdateJobStatus } from '@fullstack-starter/shared'
import { readNodeUpdate, requestNodeUpdate } from './node-update-api'
import {
    parseUpdateTarget,
    nodeUpdateGate,
    startedUpdateJob,
    UPDATE_POLL_INTERVAL_MS,
    updatePending,
    type UpdateGate,
} from './node-update'

/** Everything the update action of one node needs to render and react. */
export type NodeUpdateModel = {
    gate: UpdateGate
    agentVersion?: string
    job: UpdateJobStatus | null | undefined
    channel: string
    version: string
    error: string
    sending: boolean
    confirming: boolean
    setChannel: (value: string) => void
    setVersion: (value: string) => void
    ask: () => void
    cancel: () => void
    confirm: () => Promise<void>
}

const READ_FAILED = 'Could not read the update status.'
const REQUEST_FAILED = 'Could not start the update.'

const messageOf = (error: unknown, fallback: string) =>
    error instanceof Error && error.message ? error.message : fallback

/**
 * Keeps the update action of one node alive: reads the capability view and the latest update when it is shown,
 * keeps reading while an update runs, and starts a new update after a confirmation. A capability view that the
 * workspace refreshes while the action is open replaces the one it holds, so a policy change shows up without
 * reopening the dialog.
 */
export function useNodeUpdate(node: MonitorNode): NodeUpdateModel {
    const [status, setStatus] = useState<NodeCapabilityStatus | undefined>(node.capabilities)
    const [listed, setListed] = useState<NodeCapabilityStatus | undefined>(node.capabilities)
    if (listed !== node.capabilities) {
        setListed(node.capabilities)
        setStatus(node.capabilities)
    }
    const [job, setJob] = useState<UpdateJobStatus | null | undefined>(undefined)
    const [channel, setChannel] = useState('')
    const [version, setVersion] = useState('')
    const [error, setError] = useState('')
    const [sending, setSending] = useState(false)
    const [confirming, setConfirming] = useState(false)
    const [requests, setRequests] = useState(0)
    const gate = nodeUpdateGate(node, status)
    const visible = gate.visible

    useEffect(() => {
        if (!visible) return
        const controller = new AbortController()
        let timer: ReturnType<typeof setTimeout> | undefined
        async function read() {
            try {
                const next = await readNodeUpdate(node.id, controller.signal)
                if (controller.signal.aborted) return
                setStatus(next.status)
                setJob(next.job)
                setError('')
                if (updatePending(next.job)) timer = setTimeout(read, UPDATE_POLL_INTERVAL_MS)
            } catch (failure) {
                if (controller.signal.aborted) return
                setError(messageOf(failure, READ_FAILED))
                timer = setTimeout(read, UPDATE_POLL_INTERVAL_MS)
            }
        }
        void read()
        return () => {
            controller.abort()
            clearTimeout(timer)
        }
    }, [visible, node.id, requests])

    function ask() {
        const parsed = parseUpdateTarget({ channel, version })
        if (!parsed.ok) {
            setError(parsed.error)
            return
        }
        setError('')
        setConfirming(true)
    }

    async function confirm() {
        const parsed = parseUpdateTarget({ channel, version })
        if (!parsed.ok || sending) return
        setSending(true)
        setError('')
        try {
            const requestId = await requestNodeUpdate(node.id, parsed.args)
            setJob(startedUpdateJob(requestId, parsed.args, new Date()))
            setConfirming(false)
            setRequests((count) => count + 1)
        } catch (failure) {
            setError(messageOf(failure, REQUEST_FAILED))
            setConfirming(false)
        } finally {
            setSending(false)
        }
    }

    return {
        gate,
        agentVersion: status?.agentVersion,
        job,
        channel,
        version,
        error,
        sending,
        confirming,
        setChannel,
        setVersion,
        ask,
        cancel: () => setConfirming(false),
        confirm,
    }
}
