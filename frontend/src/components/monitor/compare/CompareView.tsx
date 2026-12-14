'use client'

import './compare.css'
import { useCallback, useEffect, useMemo } from 'react'
import Link from 'next/link'
import { useRouter, useSearchParams } from 'next/navigation'
import { LuArrowLeft } from 'react-icons/lu'
import { workspaceHref } from '@/lib/auth-redirect'
import { useSession } from '@/lib/use-session'
import { COMPARE_PATH, compareHref, compareLoginHref, decodeCompareQuery, type CompareState } from './compare-link'
import CompareWorkspace from './CompareWorkspace'

type Editable = Pick<CompareState, 'targets' | 'window' | 'channel'>

function Notice({ title, children }: { title: string; children?: React.ReactNode }) {
    return (
        <div className='compare-gate' role='status'>
            <h2>{title}</h2>
            {children}
        </div>
    )
}

/**
 * Page of the side-by-side comparison. The address of the page is the single source of truth: the selection,
 * the fixed window and the channel are read from it and every change is written back to it, so a reload, a new
 * tab or a shared link opens the same comparison. A link that belongs to another account never loads data.
 */
export default function CompareView() {
    const router = useRouter()
    const search = useSearchParams().toString()
    const { data: session, isPending } = useSession()
    const account = session?.user.id
    const decoded = useMemo(() => decodeCompareQuery(search, Date.now()), [search])
    const fresh = decoded.ok && decoded.fresh

    useEffect(() => {
        if (decoded.ok && decoded.fresh && account)
            router.replace(compareHref({ ...decoded.state, account }), { scroll: false })
    }, [decoded, account, router])

    const update = useCallback(
        (patch: Partial<Editable>) => {
            if (!decoded.ok || !account) return
            router.replace(compareHref({ ...decoded.state, ...patch, account }), { scroll: false })
        },
        [decoded, account, router],
    )

    const restart = () => router.replace(COMPARE_PATH, { scroll: false })
    const foreign = decoded.ok && decoded.state.account !== undefined && decoded.state.account !== account

    let body: React.ReactNode
    if (isPending || fresh) body = <div className='loading-pane'>Opening comparison…</div>
    else if (!account)
        body = (
            <Notice title='Log in to compare nodes'>
                <p>Comparisons only show the nodes of your own account.</p>
                <Link href={compareLoginHref(search)} className='outline-btn'>
                    Log in
                </Link>
            </Notice>
        )
    else if (!decoded.ok)
        body = (
            <Notice title='This comparison link cannot be opened'>
                <p>{decoded.error}</p>
                <button type='button' className='outline-btn' onClick={restart}>
                    Start a new comparison
                </button>
            </Notice>
        )
    else if (foreign)
        body = (
            <Notice title='This comparison belongs to another account'>
                <p>No data was requested. Log in with the account that created the link, or start a new comparison.</p>
                <button type='button' className='outline-btn' onClick={restart}>
                    Start a new comparison
                </button>
            </Notice>
        )
    else body = <CompareWorkspace key={account} account={account} state={decoded.state} update={update} />

    return (
        <section className='motion-view compare-page mx-auto max-w-6xl px-4 py-6 sm:px-8 sm:py-8'>
            <Link
                href={workspaceHref(account)}
                className='back-link mb-4 rounded-sm focus-visible:ring-2 focus-visible:ring-ring'
            >
                <LuArrowLeft aria-hidden='true' />
                Back to workspace
            </Link>
            <header className='node-heading flex-wrap'>
                <div>
                    <h1>Compare</h1>
                    <p className='node-meta'>
                        Plot nodes and workloads on one time axis and export an incident snapshot.
                    </p>
                </div>
            </header>
            {body}
        </section>
    )
}
