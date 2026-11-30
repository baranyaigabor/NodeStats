'use client'
import { isDesktop } from '@/lib/native/platform'
import { localNodeId } from '@/lib/native/desktop'
import { useState } from 'react'
import { readSavedViews, viewQuery, type SavedView } from './saved-view'

export default function SavedViews({
    account,
    current,
    restore,
}: {
    account: string
    current: () => URLSearchParams
    restore: (query: string) => void
}) {
    const key = 'nodestats:saved-views:' + account
    const [views, setViews] = useState<SavedView[]>([])
    const [name, setName] = useState('')
    const [message, setMessage] = useState('')
    function change(save: boolean, target: string) {
        try {
            const latest = readSavedViews(localStorage.getItem(key)).filter((v) => v.name !== target)
            if (save && latest.length >= 100) {
                setMessage('Remove a view before saving another.')
                return
            }
            if (save) latest.push({ name: target, query: viewQuery(current()) })
            localStorage.setItem(key, JSON.stringify(latest))
            setViews(latest)
            setName('')
            setMessage(save ? 'View saved on this device.' : 'View removed.')
        } catch {
            setMessage('Could not save changes on this device.')
        }
    }
    return (
        <details
            onToggle={(e) => {
                if (e.currentTarget.open) {
                    try {
                        setViews(readSavedViews(localStorage.getItem(key)))
                    } catch {
                        setMessage('Device storage unavailable.')
                    }
                }
            }}
        >
            <summary className='outline-btn cursor-pointer'>Saved views</summary>
            <div className='space-y-2 py-2 text-sm'>
                <form
                    className='flex flex-wrap gap-2'
                    onSubmit={(e) => {
                        e.preventDefault()
                        if (name.trim()) change(true, name.trim())
                    }}
                >
                    <input
                        className='outline-btn'
                        aria-label='View name'
                        placeholder='View name'
                        value={name}
                        onChange={(e) => setName(e.target.value)}
                        maxLength={100}
                    />
                    <button className='outline-btn' disabled={!name.trim()}>
                        Save current view
                    </button>
                </form>
                <button
                    className='outline-btn'
                    onClick={async () => {
                        const params = current()
                        const local = isDesktop && [params.get('node'), params.get('peer')].includes(localNodeId)
                        const base = isDesktop && !local ? process.env.NEXT_PUBLIC_APP_URL : window.location.href
                        const url = new URL(window.location.pathname, base)
                        url.search = viewQuery(params)
                        try {
                            await navigator.clipboard.writeText(url.href)
                            setMessage(local ? 'Device-specific link copied.' : 'View link copied.')
                        } catch {
                            setMessage(url.href)
                        }
                    }}
                >
                    Copy view link
                </button>
                {views.map((view) => (
                    <div key={view.name} className='flex items-center gap-2'>
                        <button className='outline-btn' onClick={() => restore(view.query)}>
                            {view.name}
                        </button>
                        <button aria-label={'Remove ' + view.name} onClick={() => change(false, view.name)}>
                            Remove
                        </button>
                    </div>
                ))}
                {message && <p role='status'>{message}</p>}
            </div>
        </details>
    )
}
