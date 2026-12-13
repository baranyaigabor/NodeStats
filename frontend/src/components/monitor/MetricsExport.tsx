'use client'
import { useState } from 'react'
import type { MonitorHistoryRange } from '@fullstack-starter/shared'
import { apiUrl } from '@/lib/api/url'
import { monitor, type Sample } from './data'
import LocalMetricsExport from './LocalMetricsExport'

export default function MetricsExport({
    nodeId,
    local,
    sample,
    range,
}: {
    nodeId: string
    local: boolean
    sample?: Sample | null
    range: MonitorHistoryRange
}) {
    const [token, setToken] = useState('')
    const [message, setMessage] = useState('')
    const [pending, setPending] = useState(false)
    async function change(method: 'POST' | 'DELETE') {
        setPending(true)
        setToken('')
        try {
            const result = await monitor<{ token?: string }>('/nodes/' + nodeId + '/metrics-token', method)
            setToken(result.token ?? '')
            setMessage(result.token ? 'Copy the token now. Creating a new token replaces it.' : 'Token revoked.')
        } catch (e) {
            setMessage(e instanceof Error ? e.message : 'Could not change token.')
        } finally {
            setPending(false)
        }
    }
    if (local) return <LocalMetricsExport nodeId={nodeId} range={range} sample={sample} />
    return (
        <details
            onToggle={(e) => {
                if (!e.currentTarget.open) {
                    setToken('')
                    setMessage('')
                }
            }}
        >
            <summary className='outline-btn cursor-pointer'>Prometheus integration</summary>
            <div className='space-y-2 py-2 text-sm'>
                <p>
                    Scrape{' '}
                    <code>
                        {typeof window === 'undefined'
                            ? apiUrl('/monitor/metrics')
                            : new URL(apiUrl('/monitor/metrics'), window.location.href).href}
                    </code>{' '}
                    with a bearer token for this host. Gauges use the collector’s sample timestamp.
                </p>
                <div className='flex flex-wrap gap-2'>
                    <button className='outline-btn' disabled={pending} onClick={() => void change('POST')}>
                        Create or rotate token
                    </button>
                    <button className='outline-btn' disabled={pending} onClick={() => void change('DELETE')}>
                        Revoke token
                    </button>
                </div>
                {message && <p role='status'>{message}</p>}
                {token && (
                    <input
                        readOnly
                        aria-label='Read-only metrics token'
                        value={token}
                        onFocus={(event) => event.target.select()}
                        autoComplete='off'
                        className='w-full font-mono'
                    />
                )}
            </div>
        </details>
    )
}
