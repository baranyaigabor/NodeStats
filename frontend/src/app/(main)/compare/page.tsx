import { Suspense } from 'react'
import CompareView from '@/components/monitor/compare/CompareView'

export const metadata = { title: 'Compare', robots: { index: false } }

export default function ComparePage() {
    return (
        <Suspense fallback={<div className='loading-pane'>Opening comparison…</div>}>
            <CompareView />
        </Suspense>
    )
}
