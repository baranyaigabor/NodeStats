'use client'

import Link from 'next/link'
import { LuZap } from 'react-icons/lu'
import { cn } from '@/lib/utils'
import type { EnergyTotals } from '@fullstack-starter/shared'
import { costTile, currentPeriod, sourceNotice, type CoverageTone } from './energy-format'
import PowerSourceInfo from './hardware/PowerSourceInfo'
import { useEnergyCost, type EnergyReports } from './useEnergyCost'

const TARIFF_SETTINGS_HREF = '/desktop#energy'

function toneClass(tone: CoverageTone): string {
    switch (tone) {
        case 'complete':
            return ''
        case 'partial':
            return 'text-[#e8c36a]'
        case 'none':
            return 'text-muted-foreground'
        default: {
            const unreachable: never = tone
            return unreachable
        }
    }
}

function EnergyTile({ title, totals, currency }: { title: string; totals: EnergyTotals; currency: string | null }) {
    const tile = costTile(totals, currency)
    return (
        <div className='metric-tile' data-coverage={tile.notice.tone}>
            <span className='tile-head'>{title}</span>
            <b>{tile.value}</b>
            <span className={cn('tile-detail', toneClass(tile.notice.tone))}>{tile.detail}</span>
            {tile.estimate && <span className='tile-detail'>{tile.estimate}</span>}
        </div>
    )
}

function NoTariffNotice() {
    return (
        <p className='mt-2 text-sm text-muted-foreground'>
            No tariff set.{' '}
            <Link className='underline underline-offset-2' href={TARIFF_SETTINGS_HREF}>
                Set your electricity price
            </Link>{' '}
            to see what this node costs.
        </p>
    )
}

function EnergyBody({ reports }: { reports: EnergyReports }) {
    const { day, month, account } = reports
    if (!day.source) {
        return (
            <p className='text-sm text-muted-foreground'>
                This node reports no power reading, so its energy use cannot be measured.
            </p>
        )
    }
    const showAccount = account.trackedNodes > 1
    return (
        <>
            <div className={`grid gap-1.5 ${showAccount ? 'sm:grid-cols-3' : 'sm:grid-cols-2'}`}>
                <EnergyTile title='Today' totals={currentPeriod(day.periods) ?? day.total} currency={day.currency} />
                <EnergyTile
                    title='This month'
                    totals={currentPeriod(month.periods) ?? month.total}
                    currency={month.currency}
                />
                {showAccount && (
                    <EnergyTile
                        title='All nodes this month'
                        totals={currentPeriod(account.periods) ?? account.total}
                        currency={account.currency}
                    />
                )}
            </div>
            <p className='mt-2 text-xs text-muted-foreground'>{sourceNotice(day.source)}</p>
            {!day.tariffSet && <NoTariffNotice />}
        </>
    )
}

/**
 * Compact card with the energy use and electricity cost of one node for the running day and month,
 * plus the total over the whole account.
 * @param nodeId Node to report on.
 * @param active Whether the workspace is visible and should keep the figures fresh.
 */
export default function EnergyCost({ nodeId, active }: { nodeId: string; active: boolean }) {
    const state = useEnergyCost(nodeId, active)
    return (
        <section className='mt-6' aria-label='Energy cost'>
            <div className='overview-title'>
                <h2>Energy cost</h2>
                {state.status === 'ready' && (
                    <span>
                        <LuZap aria-hidden='true' />
                        Billing day in {state.reports.day.timeZone}
                    </span>
                )}
            </div>
            {state.status === 'loading' && (
                <p role='status' className='text-sm text-muted-foreground'>
                    Loading energy cost…
                </p>
            )}
            {state.status === 'error' && (
                <p role='alert' className='inline-error'>
                    {state.message}
                </p>
            )}
            {state.status === 'ready' && <EnergyBody reports={state.reports} />}
            <PowerSourceInfo nodeId={nodeId} active={active} tariffHref={TARIFF_SETTINGS_HREF} />
        </section>
    )
}
