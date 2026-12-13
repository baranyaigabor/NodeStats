'use client'

import { useState } from 'react'
import { Button } from '@/components/ui/button'
import { Combobox } from '@/components/ui/combobox'
import { discoverPrometheus, type PrometheusDiscoveryRequest } from './prometheus-discovery'
import { prometheusConnectionKey, type PrometheusConnection } from './prometheus-transport'

const choose = (label: string, values: readonly string[]) => [
    { value: '', label },
    ...values.map((value) => ({ value, label: value })),
]

type Labels = { hosts: string[]; services: string[]; serviceLabel: 'service' | 'job' }

export default function PrometheusExplorePicker(props: {
    connection: PrometheusConnection
    bounds: () => { start: number; end: number }
    onExpression: (expression: string) => void
}) {
    return <Picker key={prometheusConnectionKey(props.connection)} {...props} />
}

function Picker({
    connection,
    bounds,
    onExpression,
}: {
    connection: PrometheusConnection
    bounds: () => { start: number; end: number }
    onExpression: (expression: string) => void
}) {
    const [metrics, setMetrics] = useState<string[]>()
    const [labels, setLabels] = useState<Labels>()
    const [metric, setMetric] = useState('')
    const [host, setHost] = useState('')
    const [service, setService] = useState('')
    const [busy, setBusy] = useState(false)
    const [error, setError] = useState('')

    function request(label: PrometheusDiscoveryRequest['label'], selectedMetric?: string) {
        return discoverPrometheus(connection, { label, metric: selectedMetric, ...bounds() })
    }

    async function discover() {
        setBusy(true)
        setError('')
        try {
            if (!metrics) {
                setMetrics(await request('__name__'))
            } else if (metric) {
                const [hosts, services] = await Promise.all([request('instance', metric), request('service', metric)])
                setLabels(
                    services.length
                        ? { hosts, services, serviceLabel: 'service' }
                        : { hosts, services: await request('job', metric), serviceLabel: 'job' },
                )
            }
        } catch (failure) {
            setError(failure instanceof Error ? failure.message : 'Could not discover Prometheus metadata.')
        } finally {
            setBusy(false)
        }
    }

    return (
        <details className='border-t border-border pt-3'>
            <summary className='cursor-pointer text-sm font-medium'>Metric and label picker</summary>
            <div className='mt-3 grid gap-3'>
                {metrics && (
                    <Combobox
                        label='Metric'
                        value={metric}
                        disabled={busy}
                        options={choose(metrics.length ? 'Choose a metric' : 'No metrics in this range', metrics)}
                        onChange={(value) => {
                            setMetric(value)
                            setLabels(undefined)
                            setHost('')
                            setService('')
                        }}
                    />
                )}
                {labels && (
                    <div className='grid gap-3 sm:grid-cols-2'>
                        <Combobox
                            label='Host'
                            value={host}
                            options={choose('All hosts', labels.hosts)}
                            onChange={setHost}
                        />
                        <Combobox
                            label={labels.serviceLabel === 'job' ? 'Service (job)' : 'Service'}
                            value={service}
                            options={choose('All services', labels.services)}
                            onChange={setService}
                        />
                    </div>
                )}
                {error && (
                    <p className='inline-error' role='alert'>
                        {error}
                    </p>
                )}
                <div className='flex flex-wrap gap-2'>
                    <Button
                        type='button'
                        variant='outline'
                        onClick={() => void discover()}
                        disabled={busy || Boolean(metrics && !metric)}
                    >
                        {busy ? 'Discovering…' : metrics ? 'Load host and service labels' : 'Load metrics'}
                    </Button>
                    <Button
                        type='button'
                        variant='outline'
                        disabled={busy || !metric}
                        onClick={() => {
                            const matchers = ['__name__=' + JSON.stringify(metric)]
                            if (host) matchers.push('instance=' + JSON.stringify(host))
                            if (service && labels) matchers.push(labels.serviceLabel + '=' + JSON.stringify(service))
                            onExpression('{' + matchers.join(',') + '}')
                        }}
                    >
                        Use in PromQL
                    </Button>
                </div>
            </div>
        </details>
    )
}
