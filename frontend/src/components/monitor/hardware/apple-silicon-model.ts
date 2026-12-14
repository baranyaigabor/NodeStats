/**
 * View model of the `appleSilicon` section: chip power per domain and the memory pressure of the Mac. A domain
 * whose counter is withheld is worded as missing permission with a hint on how to enable it, and it never
 * shows 0 W. A real zero of an enabled domain is shown as zero.
 * @module
 */
import type { z } from 'zod'
import { AppleSiliconSectionSchema, normalizeMonitorPlatform, type AppleEnergyDomain } from '@fullstack-starter/shared'
import { describeEntryStatus } from '../sections/entry-status'
import type { SectionStatusView } from '../sections/section-status-model'
import { formatBytes, formatPercentage, formatSeconds, formatWatts, type Stat } from './hardware-format'

/** Name of the section the agent reports Apple Silicon data in. */
export const APPLE_SILICON_SECTION = 'appleSilicon'

/** Schema that reads the payload of the section. */
export const APPLE_SILICON_SCHEMA = AppleSiliconSectionSchema

/** Payload of the `appleSilicon` section. */
export type AppleSiliconPayload = z.infer<typeof AppleSiliconSectionSchema>

/** What enables a withheld energy counter. */
export const APPLE_ENERGY_HINT =
    'To enable these counters, try running the agent with administrator rights on this Mac.'

const DOMAIN_LABELS = { cpu: 'CPU', gpu: 'GPU', ane: 'Neural Engine', dram: 'DRAM' } as const

const DOMAIN_ORDER = ['cpu', 'gpu', 'ane', 'dram'] as const

const PRESSURE_LABELS = { normal: 'Normal', warning: 'Warning', critical: 'Critical' } as const

/** Key of one power domain of the chip. */
export type AppleDomainKey = (typeof DOMAIN_ORDER)[number]

/** One power domain. */
export interface AppleDomainView {
    readonly key: AppleDomainKey
    readonly label: string
    readonly status: SectionStatusView
    /** Average power, only while the domain delivered a value. A withheld domain has none. */
    readonly watts?: string
}

/** Combined power of CPU, GPU and Neural Engine. */
export interface CombinedPowerView {
    readonly watts?: string
    readonly note: string
}

/** Memory pressure of the Mac. */
export interface PressureView {
    readonly level?: string
    readonly levelKey?: keyof typeof PRESSURE_LABELS
    readonly stats: readonly Stat[]
}

/** A source of the section and its state. */
export interface AppleSourceView {
    readonly key: string
    readonly status: SectionStatusView
    readonly showBadge: boolean
}

/** Everything the Apple Silicon panel shows. */
export interface AppleSiliconView {
    readonly chipName: string
    readonly chipDetail?: string
    readonly isAppleSilicon: boolean
    readonly windowNote?: string
    readonly domains: readonly AppleDomainView[]
    readonly combined?: CombinedPowerView
    readonly pressure?: PressureView
    readonly sources: readonly AppleSourceView[]
}

function capitalize(text: string): string {
    return text.charAt(0).toUpperCase() + text.slice(1)
}

function chipDetail(payload: AppleSiliconPayload): string | undefined {
    const { chip } = payload
    if (!chip) return undefined
    if (!chip.appleSilicon) return 'Intel Mac: no on-chip energy counters'
    return [chip.family, chip.variant && capitalize(chip.variant)].filter(Boolean).join(' ') || undefined
}

function domainView(key: AppleDomainKey, domain: AppleEnergyDomain | undefined): AppleDomainView {
    const status = describeEntryStatus(domain?.status, domain?.reason, APPLE_ENERGY_HINT)
    const hasValue = (domain?.status === 'ok' || domain?.status === 'stale') && domain.watts !== undefined
    return { key, label: DOMAIN_LABELS[key], status, watts: hasValue ? formatWatts(domain.watts) : undefined }
}

function combinedView(
    payload: AppleSiliconPayload,
    domains: readonly AppleDomainView[],
): CombinedPowerView | undefined {
    const energy = payload.energy
    if (!energy) return undefined
    if (energy.combinedWatts !== undefined) {
        return { watts: formatWatts(energy.combinedWatts), note: 'CPU + GPU + Neural Engine' }
    }
    const missing = domains.filter(({ key, watts }) => key !== 'dram' && watts === undefined).map(({ label }) => label)
    return { note: `Needs the CPU, GPU and Neural Engine readings. Missing: ${missing.join(', ') || 'none'}.` }
}

function pressureView(payload: AppleSiliconPayload): PressureView | undefined {
    const pressure = payload.memoryPressure
    if (!pressure) return undefined
    const stats: Stat[] = []
    if (pressure.freePercent !== undefined)
        stats.push({ label: 'Free memory', value: formatPercentage(pressure.freePercent) })
    if (pressure.swapUsedBytes !== undefined || pressure.swapTotalBytes !== undefined) {
        stats.push({
            label: 'Swap used',
            value: `${formatBytes(pressure.swapUsedBytes)} of ${formatBytes(pressure.swapTotalBytes)}`,
            note:
                pressure.swapEncrypted === undefined
                    ? undefined
                    : pressure.swapEncrypted
                      ? 'Encrypted swap'
                      : 'Swap is not encrypted',
        })
    }
    return {
        level: pressure.level && PRESSURE_LABELS[pressure.level],
        levelKey: pressure.level,
        stats,
    }
}

function sourceViews(payload: AppleSiliconPayload): AppleSourceView[] {
    return Object.entries(payload.sources ?? {}).map(([key, state]) => ({
        key,
        status: describeEntryStatus(state.status, state.reason, key === 'ioreport' ? APPLE_ENERGY_HINT : undefined),
        showBadge: state.status !== 'ok' || state.reason !== undefined,
    }))
}

/**
 * Builds the view of the Apple Silicon section.
 * @param payload Payload of the section.
 */
export function buildAppleSiliconView(payload: AppleSiliconPayload): AppleSiliconView {
    const energy = payload.energy
    const domains = energy ? DOMAIN_ORDER.map((key) => domainView(key, energy[key])) : []
    const windowSeconds = energy?.windowMs === undefined ? undefined : formatSeconds(Math.round(energy.windowMs / 1000))
    return {
        chipName: payload.chip?.name ?? 'Apple chip',
        chipDetail: chipDetail(payload),
        isAppleSilicon: payload.chip?.appleSilicon ?? false,
        windowNote: windowSeconds && `Average power over ${windowSeconds}`,
        domains,
        combined: combinedView(payload, domains),
        pressure: pressureView(payload),
        sources: sourceViews(payload),
    }
}

/**
 * Whether the panel belongs on a node: only a Mac has chip energy counters.
 * @param platform Platform of the node as the workspace knows it.
 */
export function isMacPlatform(platform: string | undefined): boolean {
    return platform !== undefined && normalizeMonitorPlatform(platform) === 'macos'
}
