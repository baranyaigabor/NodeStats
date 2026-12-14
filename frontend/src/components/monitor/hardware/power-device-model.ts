/**
 * View model of the `power` section: batteries and UPS devices. The charge rate is signed (positive while the
 * device charges), so it is worded as charging or discharging, never as a bare negative number. Health is shown
 * only when both the design and the full charge capacity are known, a real zero such as `cycleCount: 0` stays a
 * zero, and a stale or interrupted device keeps its last values with the state spelled out.
 * @module
 */
import type { z } from 'zod'
import { PowerSectionSchema, type PowerDevice } from '@fullstack-starter/shared'
import { describeEntryStatus, entryHasValues } from '../sections/entry-status'
import { MISSING_VALUE, formatAge, formatSectionValue, type SectionStatusView } from '../sections/section-status-model'
import {
    formatMinutes,
    formatPercentage,
    formatSeconds,
    formatVolts,
    formatWatts,
    formatWattHours,
    reported,
    type Stat,
} from './hardware-format'

/** Name of the section the agent reports batteries and UPS devices in. */
export const POWER_SECTION = 'power'

/** Schema that reads the payload of the section. */
export const POWER_SCHEMA = PowerSectionSchema

/** Payload of the `power` section. */
export type PowerPayload = z.infer<typeof PowerSectionSchema>

const CHARGE_STATE_LABELS = {
    charging: 'Charging',
    discharging: 'Discharging',
    full: 'Full',
    notCharging: 'Not charging',
    unknown: 'State unknown',
} as const

const KIND_LABELS = { battery: 'Battery', ups: 'UPS' } as const

const SUPPLY_LABELS = { ac: 'Running on AC power', battery: 'Running on battery' } as const

const UPS_FLAGS: Readonly<Record<string, string>> = {
    OL: 'On mains',
    OB: 'On battery',
    LB: 'Low battery',
    RB: 'Replace battery',
    CHRG: 'Charging',
    DISCHRG: 'Discharging',
    OVER: 'Overloaded',
    BYPASS: 'Bypass',
    ALARM: 'Alarm',
}

/** Direction of the energy flow of a device. */
export type ChargeDirection = 'charging' | 'discharging' | 'idle'

/** The signed charge rate in words. */
export interface ChargeRateView {
    readonly direction: ChargeDirection
    readonly text: string
}

/** Where a UPS gets its power from. */
export type UpsSupply = 'mains' | 'battery' | 'unknown'

/** The block of figures only a UPS has. */
export interface UpsView {
    readonly supply: UpsSupply
    readonly supplyLabel: string
    readonly flags: readonly string[]
    readonly stats: readonly Stat[]
    /** Set while the host missed polls of the UPS. */
    readonly interruption?: string
}

/** One device card. */
export interface PowerDeviceView {
    readonly id: string
    readonly kind: 'battery' | 'ups'
    readonly kindLabel: string
    readonly name: string
    readonly identity: string
    readonly status: SectionStatusView
    readonly hasValues: boolean
    readonly stateLabel?: string
    readonly percent?: number
    readonly percentText: string
    readonly chargeRate?: ChargeRateView
    readonly stats: readonly Stat[]
    readonly estimatedNote?: string
    readonly ups?: UpsView
    /** Age of the values of a stale device. */
    readonly staleNote?: string
}

/** One source of the section. */
export interface PowerSourceStateView {
    readonly key: 'battery' | 'ups'
    readonly label: string
    readonly status: SectionStatusView
}

/** Everything the battery panel shows. */
export interface PowerView {
    readonly supply?: string
    readonly supplyKind?: 'ac' | 'battery'
    readonly devices: readonly PowerDeviceView[]
    readonly sources: readonly PowerSourceStateView[]
}

/**
 * Words a signed charge rate. A positive rate is charging, a negative one discharging and a reported zero is
 * idle. A missing rate is not worded at all.
 * @param rateW Rate in watts as the host reported it, positive while charging.
 */
export function describeChargeRate(rateW: number | undefined): ChargeRateView | undefined {
    if (rateW === undefined) return undefined
    if (rateW > 0) return { direction: 'charging', text: `Charging at ${formatWatts(rateW)}` }
    if (rateW < 0) return { direction: 'discharging', text: `Discharging at ${formatWatts(Math.abs(rateW))}` }
    return { direction: 'idle', text: `Idle, ${formatWatts(0)}` }
}

/**
 * Health of a battery: full charge capacity over design capacity. It exists only when both capacities are
 * known and the design capacity is positive, so a missing capacity never turns into a health of zero.
 * @param device Battery to judge.
 * @returns Percent, or `undefined` when the health cannot be stated.
 */
export function batteryHealth(
    device: Pick<PowerDevice, 'designWh' | 'fullChargeWh' | 'healthPercent'>,
): number | undefined {
    if (device.designWh === undefined || device.fullChargeWh === undefined || device.designWh <= 0) return undefined
    return device.healthPercent ?? (device.fullChargeWh / device.designWh) * 100
}

/**
 * Reads where a UPS gets its power from, out of its NUT status flags.
 * @param flags Flags such as `OL` and `OB`.
 */
export function upsSupply(flags: readonly string[] | undefined): UpsSupply {
    if (flags?.includes('OB')) return 'battery'
    return flags?.includes('OL') ? 'mains' : 'unknown'
}

function supplyLabel(supply: UpsSupply): string {
    switch (supply) {
        case 'mains':
            return 'On mains'
        case 'battery':
            return 'On battery'
        case 'unknown':
            return 'Supply unknown'
        default: {
            const unreachable: never = supply
            return unreachable
        }
    }
}

function upsView(device: PowerDevice): UpsView | undefined {
    const ups = device.ups
    if (!ups) return undefined
    const supply = upsSupply(ups.statusFlags)
    return {
        supply,
        supplyLabel: supplyLabel(supply),
        flags: (ups.statusFlags ?? []).map((flag) => UPS_FLAGS[flag] ?? flag),
        stats: reported([
            ups.runtimeSeconds === undefined
                ? undefined
                : { label: 'Runtime', value: formatSeconds(ups.runtimeSeconds) },
            ups.loadPercent === undefined ? undefined : { label: 'Load', value: formatPercentage(ups.loadPercent) },
            ups.inputVoltageV === undefined ? undefined : { label: 'Input', value: formatVolts(ups.inputVoltageV) },
            ups.outputVoltageV === undefined ? undefined : { label: 'Output', value: formatVolts(ups.outputVoltageV) },
        ]),
        interruption:
            ups.missedPolls !== undefined && ups.missedPolls > 0
                ? `Interrupted: the UPS missed ${ups.missedPolls} ${ups.missedPolls === 1 ? 'poll' : 'polls'}.`
                : undefined,
    }
}

function batteryStats(device: PowerDevice): Stat[] {
    const health = batteryHealth(device)
    return reported([
        device.cycleCount === undefined
            ? undefined
            : { label: 'Cycle count', value: formatSectionValue(device.cycleCount) },
        device.currentWh === undefined ? undefined : { label: 'Charge', value: formatWattHours(device.currentWh) },
        device.fullChargeWh === undefined
            ? undefined
            : { label: 'Full charge', value: formatWattHours(device.fullChargeWh) },
        device.designWh === undefined
            ? undefined
            : { label: 'Design capacity', value: formatWattHours(device.designWh) },
        health === undefined ? undefined : { label: 'Health', value: formatPercentage(Math.round(health * 10) / 10) },
        device.voltageV === undefined ? undefined : { label: 'Voltage', value: formatVolts(device.voltageV) },
        device.timeToEmptyMinutes === undefined
            ? undefined
            : { label: 'Time to empty', value: formatMinutes(device.timeToEmptyMinutes) },
        device.timeToFullMinutes === undefined
            ? undefined
            : { label: 'Time to full', value: formatMinutes(device.timeToFullMinutes) },
    ])
}

function identityOf(device: PowerDevice): string {
    return [device.manufacturer, device.model, device.technology].filter(Boolean).join(' ')
}

function staleNote(device: PowerDevice, nowMs: number): string | undefined {
    if (device.status !== 'stale') return undefined
    const collected = device.collectedAt === undefined ? Number.NaN : Date.parse(device.collectedAt)
    return Number.isFinite(collected)
        ? `Last values from ${formatAge(nowMs - collected)}.`
        : 'Showing the last known values.'
}

function deviceView(device: PowerDevice, nowMs: number): PowerDeviceView {
    const kind = device.kind ?? (device.ups ? 'ups' : 'battery')
    const hasValues = entryHasValues(device.status)
    return {
        id: device.id,
        kind,
        kindLabel: KIND_LABELS[kind],
        name: device.name ?? device.model ?? device.id,
        identity: identityOf(device),
        status: describeEntryStatus(device.status, device.reason),
        hasValues,
        stateLabel: device.state && CHARGE_STATE_LABELS[device.state],
        percent: hasValues ? device.percent : undefined,
        percentText: hasValues ? formatPercentage(device.percent) : MISSING_VALUE,
        chargeRate: hasValues ? describeChargeRate(device.chargeRateW) : undefined,
        stats: hasValues && kind === 'battery' ? batteryStats(device) : [],
        estimatedNote:
            device.capacityBasis === 'voltageEstimate' ? 'Capacity estimated from charge and voltage.' : undefined,
        ups: hasValues ? upsView(device) : undefined,
        staleNote: staleNote(device, nowMs),
    }
}

/**
 * Builds the view of the power section.
 * @param payload Payload of the section.
 * @param nowMs Current time, to word the age of a stale device.
 */
export function buildPowerView(payload: PowerPayload, nowMs: number): PowerView {
    const sources = payload.sources
    return {
        supply: payload.powerSource && SUPPLY_LABELS[payload.powerSource],
        supplyKind: payload.powerSource,
        devices: (payload.devices ?? []).map((device) => deviceView(device, nowMs)),
        sources: (['battery', 'ups'] as const).flatMap((key) => {
            const state = sources?.[key]
            return state
                ? [{ key, label: KIND_LABELS[key], status: describeEntryStatus(state.status, state.reason) }]
                : []
        }),
    }
}

/**
 * Whether the payload has anything the panel can show: a device, or a source that is not simply absent.
 * @param payload Payload of the section.
 */
export function powerHasContent(payload: PowerPayload): boolean {
    return (
        (payload.devices?.length ?? 0) > 0 ||
        Object.values(payload.sources ?? {}).some((state) => state.status === 'denied' || state.status === 'stale')
    )
}
