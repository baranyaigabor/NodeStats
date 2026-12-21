import { type CleanupRiskLevel } from '@fullstack-starter/shared'
import { levelLabel } from './cleanup-risk'

const LEVEL_STYLES: Record<CleanupRiskLevel, string> = {
    safe: 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300',
    low: 'border-sky-500/30 bg-sky-500/10 text-sky-300',
    medium: 'border-amber-500/35 bg-amber-500/10 text-amber-200',
    high: 'border-rose-500/35 bg-rose-500/12 text-rose-300',
    protected: 'border-[#33353e] bg-[#1d1f25] text-muted-foreground',
}

/** The style of a level, shared by the badge and the summary bar so a colour always means the same level. */
export const LEVEL_BAR_STYLES: Record<CleanupRiskLevel, string> = {
    safe: 'bg-emerald-400',
    low: 'bg-sky-400',
    medium: 'bg-amber-400',
    high: 'bg-rose-400',
    protected: 'bg-slate-500',
}

/**
 * The risk level of an object in words. The colour only supports the word, so the level reads the same without it.
 * @param level The level to show.
 */
export default function CleanupRiskBadge({ level }: { level: CleanupRiskLevel }) {
    return (
        <span
            data-testid='cleanup-risk-badge'
            data-risk-level={level}
            className={`inline-flex shrink-0 rounded-full border px-2 py-0.5 text-[11px] font-medium ${LEVEL_STYLES[level]}`}
        >
            {levelLabel(level)}
        </span>
    )
}
