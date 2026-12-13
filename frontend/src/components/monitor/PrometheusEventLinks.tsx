'use client'

import { useEffect, useState } from 'react'
import { Button } from '@/components/ui/button'
import { Combobox } from '@/components/ui/combobox'
import { Input } from '@/components/ui/input'
import { localNodeId } from '@/lib/native/desktop'
import { isDesktop } from '@/lib/native/platform'
import { monitor, type Tree } from './data'
import { discoverPrometheus } from './prometheus-discovery'
import { prometheusConnectionKey, type PrometheusConnection } from './prometheus-transport'
import type { PrometheusChartEvent, PrometheusHostLink } from './prometheus-events'

export default function PrometheusEventLinks({
    user,
    connection,
    links,
    bounds,
    annotations,
    change,
}: {
    user?: string
    connection?: PrometheusConnection
    links: PrometheusHostLink[]
    bounds: { start: number; end: number }
    annotations: PrometheusChartEvent[]
    change: (links: PrometheusHostLink[]) => boolean
}) {
    const [expanded, setExpanded] = useState(false)
    const [hosts, setHosts] = useState<{ value: string; label: string }[]>([])
    const [instances, setInstances] = useState<string[]>()
    const [instance, setInstance] = useState('')
    const [hostId, setHostId] = useState('')
    const [message, setMessage] = useState('')
    const [loading, setLoading] = useState(false)
    const source = connection ? prometheusConnectionKey(connection) : ''
    const sourceLinks = links.filter((link) => link.source === source)
    const choices = [
        { value: '', label: 'Choose a NodeStats host' },
        ...(isDesktop ? [{ value: localNodeId, label: 'This machine' }] : []),
        ...hosts.filter((host) => host.value !== localNodeId),
    ]

    useEffect(() => {
        if (!expanded || !user) return
        const controller = new AbortController()
        void monitor<Tree>('/tree?summary=1', 'GET', undefined, controller.signal)
            .then(({ nodes }) => {
                if (!controller.signal.aborted) setHosts(nodes.map(({ id, name }) => ({ value: id, label: name })))
            })
            .catch(() => {
                if (!controller.signal.aborted) setMessage('Could not load paired hosts.')
            })
        return () => controller.abort()
    }, [expanded, user])

    async function loadInstances() {
        if (!connection) return
        setLoading(true)
        setMessage('')
        try {
            setInstances(await discoverPrometheus(connection, { label: 'instance', ...bounds }))
        } catch (error) {
            setMessage(error instanceof Error ? error.message : 'Could not load Prometheus instances.')
        } finally {
            setLoading(false)
        }
    }

    function linkHost() {
        const host = choices.find((choice) => choice.value === hostId && hostId)
        const target = instance.trim()
        if (!source || !target || !host) return
        const updated = links.filter((link) => link.source !== source || link.instance !== target)
        if (updated.length >= 100) {
            setMessage('Remove a host link before adding another.')
            return
        }
        if (change([...updated, { source, instance: target, hostId, hostName: host.label }])) {
            setInstance('')
            setHostId('')
            setMessage('Host linked.')
        } else setMessage('Could not save the host link on this device.')
    }

    return (
        <details
            className='rounded-lg border border-border bg-card p-4'
            onToggle={(event) => setExpanded(event.currentTarget.open)}
        >
            <summary className='cursor-pointer font-medium'>NodeStats events ({annotations.length})</summary>
            {expanded && (
                <div className='mt-3 grid gap-3'>
                    <p className='text-sm text-muted-foreground'>
                        Link an instance label to a NodeStats host to mark observed restarts, workload changes, and
                        collector gaps on its charts. Links and event history are saved on this device.
                    </p>
                    {connection && (
                        <div className='grid gap-3 sm:grid-cols-2'>
                            <label className='grid gap-2 text-sm'>
                                Prometheus instance
                                <Input
                                    value={instance}
                                    onChange={(event) => setInstance(event.target.value)}
                                    maxLength={256}
                                    placeholder='host:9100'
                                />
                            </label>
                            <Combobox label='NodeStats host' value={hostId} options={choices} onChange={setHostId} />
                            {instances && (
                                <Combobox
                                    label='Discovered instances'
                                    value={instances.includes(instance) ? instance : ''}
                                    options={[
                                        {
                                            value: '',
                                            label: instances.length
                                                ? 'Choose an instance'
                                                : 'No instances in this range',
                                        },
                                        ...instances.map((value) => ({ value, label: value })),
                                    ]}
                                    onChange={setInstance}
                                />
                            )}
                            <div className='flex flex-wrap items-end gap-2'>
                                <Button
                                    type='button'
                                    variant='outline'
                                    onClick={() => void loadInstances()}
                                    disabled={loading}
                                >
                                    {loading ? 'Discovering…' : 'Discover instances'}
                                </Button>
                                <Button type='button' onClick={linkHost} disabled={!instance.trim() || !hostId}>
                                    Link host
                                </Button>
                            </div>
                        </div>
                    )}
                    {message && (
                        <p className='text-sm' role='status'>
                            {message}
                        </p>
                    )}
                    {sourceLinks.length > 0 && (
                        <ul className='grid gap-2 text-sm'>
                            {sourceLinks.map((link) => (
                                <li key={link.instance} className='flex flex-wrap items-center justify-between gap-2'>
                                    <span className='min-w-0 break-all'>
                                        {link.instance} → {link.hostName}
                                    </span>
                                    <Button
                                        type='button'
                                        variant='outline'
                                        size='sm'
                                        aria-label={'Remove link for ' + link.instance}
                                        onClick={() => {
                                            if (!change(links.filter((item) => item !== link)))
                                                setMessage('Could not remove the host link on this device.')
                                        }}
                                    >
                                        Remove
                                    </Button>
                                </li>
                            ))}
                        </ul>
                    )}
                    {annotations.length > 0 && (
                        <ol className='grid max-h-56 gap-2 overflow-auto text-sm'>
                            {annotations.map(({ at, label }, index) => (
                                <li key={at + ':' + index}>
                                    <time className='text-muted-foreground' dateTime={new Date(at).toISOString()}>
                                        {new Date(at).toLocaleString()}
                                    </time>{' '}
                                    {label}
                                </li>
                            ))}
                        </ol>
                    )}
                </div>
            )}
        </details>
    )
}
