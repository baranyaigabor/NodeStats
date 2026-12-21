/**
 * View model of the `hardwareHealth` section. Every check is one row with a verdict, the reason the agent gave
 * and, where it exists, a link to the panel that shows the details. A check that could not run is worded as not
 * checked and never as a pass, a check the platform has no source for is worded as not available, a stability check
 * that never ran is worded as not run yet with the way to run it, and a check id this version does not know is still
 * listed with its own reason.
 * @module
 */
import type { z } from 'zod'
import {
    HEALTH_CHECK_IDS,
    HardwareHealthSectionSchema,
    type HealthCheck,
    type HealthCheckId,
    type HealthItem,
    type HealthVerdict,
} from '@fullstack-starter/shared'

/** Name of the section the agent reports the health report in. */
export const HEALTH_SECTION = 'hardwareHealth'

/** Schema that reads the payload of the `hardwareHealth` section. */
export const HEALTH_SCHEMA = HardwareHealthSectionSchema

/** Payload of the `hardwareHealth` section. */
export type HealthPayload = z.infer<typeof HardwareHealthSectionSchema>

/** Id of the panel with the batteries and UPS devices. */
export const POWER_PANEL_ID = 'battery-ups'

/** Id of the panel with the benchmark, the stress test and the stability check. */
export const BENCHMARK_PANEL_ID = 'benchmark'

/** Where the details of a check are shown. */
export type HealthTarget = 'storage' | 'power' | 'thermals' | 'stability'

/** The link of a row: the target and the words of the link. */
export interface HealthLinkView {
    readonly target: HealthTarget
    readonly label: string
}

/** One part inside a row, such as a drive, a battery or a fan. */
export interface HealthItemView {
    readonly key: string
    readonly name: string
    readonly verdict: HealthVerdict
    readonly verdictLabel: string
    readonly reason?: string
}

/** One check of the card. */
export interface HealthRowView {
    readonly id: string
    readonly title: string
    readonly verdict: HealthVerdict
    readonly verdictLabel: string
    readonly reason: string
    readonly items: readonly HealthItemView[]
    readonly link?: HealthLinkView
    /** Whether the check waits for the user to run it (the stability test), rather than being unable to run. */
    readonly notRun: boolean
}

/** The card. */
export interface HealthView {
    readonly overall: HealthVerdict
    readonly overallLabel: string
    readonly headline: string
    readonly rows: readonly HealthRowView[]
    readonly observedAt?: string
}

const NO_REASON = 'The agent gave no reason.'

const VERDICT_LABELS: Record<HealthVerdict, string> = {
    ok: 'Healthy',
    warning: 'Warning',
    critical: 'Critical',
    unavailable: 'Not checked',
    unsupported: 'Not available',
}

/** Checks the user runs on purpose. Without a run they are not run yet, not unchecked. */
const USER_RUN_CHECKS: readonly HealthCheckId[] = ['stabilityFailure']

const NOT_RUN_LABEL = 'Not run yet'

const RUN_LINKS: Partial<Record<HealthCheckId, HealthLinkView>> = {
    stabilityFailure: { target: 'stability', label: 'Run the stability test' },
}

const CHECK_TITLES: Record<HealthCheckId, string> = {
    smart: 'Drive SMART status',
    ssdWear: 'SSD wear',
    battery: 'Battery',
    memoryEcc: 'Memory errors',
    machineChecks: 'Machine checks',
    diskIoErrors: 'Disk I/O errors',
    thermalState: 'Thermal state',
    fans: 'Fans',
    stabilityFailure: 'Stability test',
}

const CHECK_LINKS: Partial<Record<HealthCheckId, HealthLinkView>> = {
    smart: { target: 'storage', label: 'Open SMART details' },
    ssdWear: { target: 'storage', label: 'Open SMART details' },
    diskIoErrors: { target: 'storage', label: 'Open storage' },
    battery: { target: 'power', label: 'Open battery panel' },
    thermalState: { target: 'thermals', label: 'Open thermals' },
    fans: { target: 'thermals', label: 'Open thermals' },
    stabilityFailure: { target: 'stability', label: 'Open the stability test' },
}

const LINKED_WHEN_NOT_CHECKED: readonly HealthCheckId[] = ['stabilityFailure']

const CHECK_ORDER: readonly string[] = HEALTH_CHECK_IDS

/**
 * Words a verdict. The wording never relies on color alone.
 * @param verdict Verdict of a check or of the report.
 */
export function verdictLabel(verdict: HealthVerdict): string {
    return VERDICT_LABELS[verdict]
}

function isKnownCheck(id: string): id is HealthCheckId {
    return CHECK_ORDER.includes(id)
}

function titleOf(id: string): string {
    if (isKnownCheck(id)) return CHECK_TITLES[id]
    const spaced = id.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase()
    return spaced.charAt(0).toUpperCase() + spaced.slice(1)
}

function isNotRun(check: HealthCheck): boolean {
    return check.verdict === 'unavailable' && isKnownCheck(check.id) && USER_RUN_CHECKS.includes(check.id)
}

function linkOf(check: HealthCheck): HealthLinkView | undefined {
    if (!isKnownCheck(check.id)) return undefined
    if (isNotRun(check)) return RUN_LINKS[check.id] ?? CHECK_LINKS[check.id]
    if (check.verdict === 'unsupported') return undefined
    if (check.verdict === 'unavailable' && !LINKED_WHEN_NOT_CHECKED.includes(check.id)) return undefined
    return CHECK_LINKS[check.id]
}

function itemView(item: HealthItem, index: number): HealthItemView {
    return {
        key: `${index}:${item.name}`,
        name: item.name,
        verdict: item.verdict,
        verdictLabel: verdictLabel(item.verdict),
        reason: item.reason,
    }
}

function rowView(check: HealthCheck): HealthRowView {
    const notRun = isNotRun(check)
    return {
        id: check.id,
        title: titleOf(check.id),
        verdict: check.verdict,
        verdictLabel: notRun ? NOT_RUN_LABEL : verdictLabel(check.verdict),
        notRun,
        reason: check.reason ?? NO_REASON,
        items: (check.items ?? []).map(itemView),
        link: linkOf(check),
    }
}

function orderOf(id: string): number {
    const position = CHECK_ORDER.indexOf(id)
    return position === -1 ? CHECK_ORDER.length : position
}

function passedHeadline(rows: readonly HealthRowView[]): string {
    const notChecked = rows.filter((row) => row.verdict === 'unavailable' && !row.notRun).length
    const unsupported = rows.filter((row) => row.verdict === 'unsupported').length
    const notRun = rows.filter((row) => row.notRun).map((row) => row.title.toLowerCase())
    const parts = [
        notChecked === 0 ? 'Every check passed' : `Every check that could run passed, ${notChecked} not checked`,
    ]
    if (unsupported > 0) parts.push(`${unsupported} not available on this machine`)
    if (notRun.length > 0) parts.push(`${notRun.join(', ')} not run yet`)
    return parts.join(', ')
}

function headlineOf(overall: HealthVerdict, rows: readonly HealthRowView[]): string {
    const count = (verdict: HealthVerdict) => rows.filter((row) => row.verdict === verdict).length
    const critical = count('critical')
    const warning = count('warning')
    switch (overall) {
        case 'critical':
            return `${critical} critical ${critical === 1 ? 'problem' : 'problems'}`
        case 'warning':
            return `${warning} ${warning === 1 ? 'warning' : 'warnings'}`
        case 'ok':
            return passedHeadline(rows)
        case 'unavailable':
        case 'unsupported':
            return 'No check could run on this machine'
        default: {
            const unreachable: never = overall
            return unreachable
        }
    }
}

/**
 * Builds the card from a payload. The rows follow the fixed order of the checks, with checks this version does not know last.
 * @param payload Payload of the `hardwareHealth` section.
 */
export function buildHealthView(payload: HealthPayload): HealthView {
    const rows = [...(payload.checks ?? [])]
        .sort((first, second) => orderOf(first.id) - orderOf(second.id))
        .map(rowView)
    const overall = payload.overall ?? 'unavailable'
    return {
        overall,
        overallLabel: verdictLabel(overall),
        headline: headlineOf(overall, rows),
        rows,
        observedAt: payload.observedAt,
    }
}

/**
 * Whether the payload has any check to show.
 * @param payload Payload of the `hardwareHealth` section.
 */
export function healthHasContent(payload: HealthPayload): boolean {
    return (payload.checks ?? []).length > 0
}
