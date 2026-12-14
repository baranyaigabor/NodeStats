import { InsightPill } from '../insights/InsightParts'
import { fmt } from '../data'
import { MISSING_VALUE } from '../sections/section-status-model'
import { judgeClaim, type ClaimView } from './deep-model'
import type { DeepClaim } from './deep-sections'

function bytes(value: number | undefined): string {
    return value === undefined ? MISSING_VALUE : fmt(value, 'B')
}

function UsageBar({ view, label }: { view: ClaimView; label: string }) {
    if (view.percent === undefined) return null
    return (
        <div
            className='deep-meter'
            role='meter'
            aria-label={label}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={Math.round(view.percent)}
            data-tone={view.tone}
        >
            <span style={{ width: `${view.percent}%` }} />
        </div>
    )
}

function ClaimRow({ claim }: { claim: DeepClaim }) {
    const view = judgeClaim(claim)
    const usage = claim.usage
    const name = claim.name ?? claim.id
    return (
        <tr data-tone={view.tone === 'danger' || view.tone === 'warn' ? view.tone : undefined}>
            <td className='insight-cell-wide'>
                <b>{name}</b>
                <div className='insight-muted'>{claim.namespace ?? MISSING_VALUE}</div>
            </td>
            <td>{claim.phase ?? MISSING_VALUE}</td>
            <td>{claim.storageClass ?? MISSING_VALUE}</td>
            <td className='insight-num' title='The size of the claim. It says nothing about how much is used.'>
                {bytes(claim.provisionedBytes ?? claim.requestedBytes)}
            </td>
            <td>
                <InsightPill tone={view.tone} title={view.detail}>
                    {view.label}
                </InsightPill>
                <UsageBar view={view} label={`Usage of ${name}`} />
                {usage?.state === 'measured' && (
                    <div className='insight-muted'>
                        {bytes(usage.usedBytes)} of {bytes(usage.capacityBytes)}
                    </div>
                )}
            </td>
        </tr>
    )
}

/**
 * Persistent volume claims with their usage. A percentage is drawn only for usage that was measured on the mounted
 * volume, and a claim nothing mounts says so.
 * @param props.claims Claims of the workload.
 */
export default function DeepClaims({ claims }: { claims: readonly DeepClaim[] }) {
    return (
        <div className='insight-table-wrap'>
            <table className='insight-table' aria-label='Persistent volume claims'>
                <thead>
                    <tr>
                        <th scope='col'>Claim</th>
                        <th scope='col'>Phase</th>
                        <th scope='col'>Storage class</th>
                        <th scope='col' className='insight-num'>
                            Claim size
                        </th>
                        <th scope='col'>Usage</th>
                    </tr>
                </thead>
                <tbody>
                    {claims.map((claim) => (
                        <ClaimRow key={claim.id} claim={claim} />
                    ))}
                </tbody>
            </table>
        </div>
    )
}
