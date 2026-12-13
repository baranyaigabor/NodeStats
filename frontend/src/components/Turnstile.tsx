'use client'

import Script from 'next/script'
import { useCallback, useEffect, useRef, useState } from 'react'
import { apiUrl } from '@/lib/api/url'
import type { PublicConfig } from '@fullstack-starter/shared'
import { isDesktop } from '@/lib/native/platform'

type TurnstileWidgetOptions = {
    sitekey: string
    size: 'compact' | 'flexible'
    callback: (token: string) => void
    'error-callback': () => void
    'expired-callback': () => void
    theme: 'auto' | 'dark' | 'light'
}

type TurnstileApi = {
    remove(widgetId: string): void
    render(container: HTMLElement, options: TurnstileWidgetOptions): string
    reset(widgetId: string): void
}

declare global {
    interface Window {
        turnstile?: TurnstileApi
    }
}

type TurnstileProps = {
    onTokenChange: (token: string | null) => void
    resetSignal?: number
}

export function turnstileSiteKey(config: PublicConfig | null) {
    if (config?.captcha?.enabled === false) return undefined
    return config?.captcha?.siteKey ?? (process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY?.trim() || undefined)
}

function DesktopTurnstile({ onTokenChange, resetSignal = 0 }: TurnstileProps) {
    const iframeRef = useRef<HTMLIFrameElement>(null)
    const onTokenChangeRef = useRef(onTokenChange)
    const readyRef = useRef(false)
    const lastResetRef = useRef(resetSignal)
    const [frameTarget, setFrameTarget] = useState<{ src: string; origin: string } | null>(null)
    const [frameHeight, setFrameHeight] = useState(65)
    const [reloadKey, setReloadKey] = useState(0)

    useEffect(() => {
        onTokenChangeRef.current = onTokenChange
    }, [onTokenChange])

    useEffect(() => {
        const origin = new URL(apiUrl('/'), window.location.origin).origin
        const frame = new URL(apiUrl('/captcha/frame'), window.location.origin)
        frame.searchParams.set('origin', window.location.origin)
        readyRef.current = false
        setFrameTarget({ src: frame.toString(), origin })
    }, [])

    useEffect(() => {
        if (!frameTarget) return
        readyRef.current = false

        const reloadIfUnready = () => {
            if (!readyRef.current) setReloadKey((value) => value + 1)
        }

        const retryTimer = window.setTimeout(reloadIfUnready, 8_000)

        const handleMessage = (event: MessageEvent) => {
            if (event.origin !== frameTarget.origin || event.source !== iframeRef.current?.contentWindow) return
            const data = event.data as { type?: unknown; event?: unknown; height?: unknown; token?: unknown } | null
            if (!data || data.type !== 'nodestats-turnstile') return

            if (data.event === 'ready') {
                readyRef.current = true
                window.clearTimeout(retryTimer)
                return
            }
            if (data.event === 'resize' && typeof data.height === 'number' && Number.isFinite(data.height)) {
                setFrameHeight(Math.min(220, Math.max(65, Math.ceil(data.height))))
                return
            }
            if (data.event === 'token') {
                onTokenChangeRef.current(typeof data.token === 'string' && data.token ? data.token : null)
            }
        }

        window.addEventListener('message', handleMessage)
        window.addEventListener('online', reloadIfUnready)
        window.addEventListener('focus', reloadIfUnready)

        return () => {
            window.clearTimeout(retryTimer)
            window.removeEventListener('message', handleMessage)
            window.removeEventListener('online', reloadIfUnready)
            window.removeEventListener('focus', reloadIfUnready)
        }
    }, [frameTarget, reloadKey])

    useEffect(() => {
        if (resetSignal <= lastResetRef.current) return
        lastResetRef.current = resetSignal
        onTokenChangeRef.current(null)
        if (!frameTarget) return
        if (readyRef.current && iframeRef.current?.contentWindow) {
            iframeRef.current.contentWindow.postMessage({ type: 'nodestats-turnstile-reset' }, frameTarget.origin)
        } else {
            setReloadKey((value) => value + 1)
        }
    }, [frameTarget, resetSignal])

    if (!frameTarget) return <div className='min-h-[65px] w-full min-w-0' />

    return (
        <iframe
            key={reloadKey}
            ref={iframeRef}
            src={frameTarget.src}
            title='Security check'
            className='block w-full min-w-0 border-0 bg-transparent'
            style={{ height: `${frameHeight}px`, minHeight: '65px' }}
        />
    )
}

function WebTurnstile({ onTokenChange, resetSignal = 0, siteKey }: TurnstileProps & { siteKey: string }) {
    const containerRef = useRef<HTMLDivElement>(null)
    const widgetRef = useRef<{ id: string; size: TurnstileWidgetOptions['size'] } | null>(null)
    const [status, setStatus] = useState<'loading' | 'ready' | 'failed'>('loading')

    useEffect(() => {
        if (status !== 'loading') return
        const timer = window.setTimeout(() => setStatus('failed'), 10_000)
        return () => window.clearTimeout(timer)
    }, [status])

    const renderWidget = useCallback(() => {
        const container = containerRef.current
        const api = window.turnstile
        if (!siteKey || !api || !container || container.clientWidth === 0) return

        const size = container.clientWidth >= 300 ? 'flexible' : 'compact'
        if (widgetRef.current?.size === size) return
        if (widgetRef.current) {
            api.remove(widgetRef.current.id)
            onTokenChange(null)
        }

        const id = api.render(container, {
            sitekey: siteKey,
            size,
            theme: 'dark',
            callback: (token) => {
                setStatus('ready')
                onTokenChange(token)
            },
            'error-callback': () => {
                setStatus('failed')
                onTokenChange(null)
            },
            'expired-callback': () => onTokenChange(null),
        })
        widgetRef.current = { id, size }
        setStatus('ready')
    }, [onTokenChange, siteKey])

    useEffect(() => {
        const container = containerRef.current
        if (!container) return
        renderWidget()
        const observer = new ResizeObserver(renderWidget)
        observer.observe(container)

        return () => {
            observer.disconnect()
            if (widgetRef.current) {
                window.turnstile?.remove(widgetRef.current.id)
                widgetRef.current = null
            }
        }
    }, [renderWidget])

    useEffect(() => {
        if (resetSignal > 0 && window.turnstile && widgetRef.current) {
            window.turnstile.reset(widgetRef.current.id)
            onTokenChange(null)
        }
    }, [onTokenChange, resetSignal])

    return (
        <>
            <Script
                id='cloudflare-turnstile'
                src='https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit'
                strategy='afterInteractive'
                onReady={renderWidget}
                onError={() => setStatus('failed')}
            />
            {status === 'loading' && <p role='status'>Loading security check…</p>}
            {status === 'failed' && (
                <p className='account-message' role='alert'>
                    The security check could not load.{' '}
                    <button className='underline' type='button' onClick={() => window.location.reload()}>
                        Reload page
                    </button>
                </p>
            )}
            <div ref={containerRef} className='min-h-[65px] w-full min-w-0 grayscale' />
        </>
    )
}

export default function Turnstile({ onTokenChange, resetSignal = 0, siteKey }: TurnstileProps & { siteKey?: string }) {
    if (!siteKey) return null
    return isDesktop ? (
        <DesktopTurnstile onTokenChange={onTokenChange} resetSignal={resetSignal} />
    ) : (
        <WebTurnstile key={siteKey} siteKey={siteKey} onTokenChange={onTokenChange} resetSignal={resetSignal} />
    )
}
