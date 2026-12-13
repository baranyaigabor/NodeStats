import Link from 'next/link'
import { LuArrowUpRight } from 'react-icons/lu'
import Navbar from '@/components/layout/Navbar'
import PrometheusShowcase from '@/components/monitor/PrometheusShowcase'

export const metadata = {
    title: 'Prometheus Showcase',
    description: 'Explore a generated checkout incident through real Prometheus query results.',
    alternates: { canonical: '/prometheus-showcase' },
}

export default function PrometheusShowcasePage() {
    return (
        <>
            <Navbar logoOnly />
            <main className='motion-view mx-auto grid max-w-5xl gap-5 px-4 py-6 sm:px-8 sm:py-8'>
                <header className='node-heading !mb-0 flex-wrap items-end'>
                    <div className='grid gap-2'>
                        <h1>Prometheus showcase</h1>
                        <p className='text-muted-foreground'>
                            Trace a simulated checkout rollout across three hosts, from the first latency spike to
                            recovery.
                        </p>
                    </div>
                    <Link href='/prometheus' className='outline-btn'>
                        Open Prometheus workspace
                        <LuArrowUpRight aria-hidden='true' />
                    </Link>
                </header>
                <PrometheusShowcase />
            </main>
        </>
    )
}
