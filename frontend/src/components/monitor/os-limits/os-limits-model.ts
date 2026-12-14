/**
 * View model of the `osLimits` and `failedServices` sections. Inode usage and descriptor usage are shown
 * against their limits, a filesystem the platform cannot count is shown as not available instead of as zero,
 * a descriptor figure without a stated limit is worded as unknown, and a failed service is told apart from one
 * that was stopped on purpose.
 * @module
 */
import type { z } from 'zod'
import {
    FailedServicesPayloadSchema,
    OsLimitsPayloadSchema,
    type DescriptorUsage,
    type FailedServiceUnit,
    type InodeFilesystem,
    type OsLimitReason,
    type ServiceManager,
} from '@fullstack-starter/shared'
import { MISSING_VALUE, formatSectionValue } from '../sections/section-status-model'
import { usageLevel, type UsageLevel } from '../hardware/usage-level'

/** Name of the section the agent reports inode and descriptor limits in. */
export const OS_LIMITS_SECTION = 'osLimits'

/** Name of the section the agent reports failed services in. */
export const FAILED_SERVICES_SECTION = 'failedServices'

/** Schema that reads the payload of the `osLimits` section. */
export const OS_LIMITS_SCHEMA = OsLimitsPayloadSchema

/** Schema that reads the payload of the `failedServices` section. */
export const FAILED_SERVICES_SCHEMA = FailedServicesPayloadSchema

/** Payload of the `osLimits` section. */
export type OsLimitsPayload = z.infer<typeof OsLimitsPayloadSchema>

/** Payload of the `failedServices` section. */
export type FailedServicesPayload = z.infer<typeof FailedServicesPayloadSchema>

const REASON_TEXT: Record<OsLimitReason, string> = {
    noInodeAccounting: 'This filesystem has no inode accounting.',
    network: 'Inode counts of network filesystems are not reliable.',
    unreadable: 'The filesystem could not be read.',
}

const MANAGER_LABELS: Record<ServiceManager, string> = {
    systemd: 'systemd',
    launchd: 'launchd',
    windowsServices: 'Windows services',
}

/** One filesystem row. */
export interface InodeRowView {
    readonly key: string
    readonly mount: string
    readonly fsType?: string
    readonly available: boolean
    /** Why the row has no figures. */
    readonly note?: string
    readonly percent?: number
    readonly level: UsageLevel
    readonly used: string
    readonly total: string
}

/** The inode table. */
export interface InodesView {
    readonly rows: readonly InodeRowView[]
    readonly truncated: boolean
    /** Set when the whole table is not available. */
    readonly note?: string
}

/** Usage of a descriptor table against its limit. */
export interface DescriptorRowView {
    readonly key: string
    readonly label: string
    readonly used: string
    readonly limit: string
    readonly percent?: number
    readonly level: UsageLevel
    /** Set when the limit is missing or unlimited. */
    readonly limitNote?: string
}

/** The file descriptor block. */
export interface DescriptorsView {
    readonly system?: DescriptorRowView
    readonly processes: readonly DescriptorRowView[]
    readonly coverage: string
    readonly truncated: boolean
    readonly note?: string
}

/** Everything the OS limits panel shows. */
export interface OsLimitsView {
    readonly inodes: InodesView
    readonly descriptors: DescriptorsView
}

/**
 * Computes the usage share of a descriptor figure. A limit that is missing, zero or unlimited gives no share,
 * so the usage reads as unknown instead of as a small number.
 * @param usage Usage the host reported.
 */
export function descriptorPercent(usage: DescriptorUsage): number | undefined {
    if (usage.unlimited === true) return undefined
    if (usage.percent !== undefined) return usage.percent
    return usage.limit !== undefined && usage.limit > 0 ? (usage.used / usage.limit) * 100 : undefined
}

function limitText(usage: DescriptorUsage): { text: string; note?: string } {
    if (usage.unlimited === true) return { text: 'No limit', note: 'The kernel states no limit.' }
    if (usage.limit === undefined) return { text: MISSING_VALUE, note: 'Limit unknown: the host did not report one.' }
    return { text: formatSectionValue(usage.limit) }
}

function descriptorRow(key: string, label: string, usage: DescriptorUsage): DescriptorRowView {
    const percent = descriptorPercent(usage)
    const limit = limitText(usage)
    return {
        key,
        label,
        used: formatSectionValue(usage.used),
        limit: limit.text,
        percent,
        level: usageLevel(percent),
        limitNote: limit.note,
    }
}

function inodeRow(filesystem: InodeFilesystem): InodeRowView {
    const available = filesystem.state === 'ok' && filesystem.used !== undefined && filesystem.total !== undefined
    return {
        key: `${filesystem.id}:${filesystem.mount}`,
        mount: filesystem.mount,
        fsType: filesystem.fsType,
        available,
        note: available ? undefined : filesystemNote(filesystem),
        percent: available ? filesystem.percent : undefined,
        level: available ? usageLevel(filesystem.percent) : 'unknown',
        used: available ? formatSectionValue(filesystem.used) : MISSING_VALUE,
        total: available ? formatSectionValue(filesystem.total) : MISSING_VALUE,
    }
}

function filesystemNote(filesystem: InodeFilesystem): string {
    if (filesystem.reason) return REASON_TEXT[filesystem.reason]
    return filesystem.state === 'unsupported'
        ? 'Inode usage is not available on this filesystem.'
        : 'Inode usage was not read.'
}

function byUsageDescending(a: { percent?: number }, b: { percent?: number }): number {
    return (b.percent ?? -1) - (a.percent ?? -1)
}

function inodesView(payload: OsLimitsPayload): InodesView {
    const { inodes } = payload
    return {
        rows: inodes.filesystems.map(inodeRow).sort(byUsageDescending),
        truncated: inodes.truncated === true,
        note: inodes.state === 'ok' ? undefined : stateNote('Inode usage', inodes.state),
    }
}

function stateNote(
    subject: string,
    state: 'ok' | 'unsupported' | 'unknown',
    reason?: OsLimitReason,
): string | undefined {
    if (state === 'ok') return undefined
    if (reason) return REASON_TEXT[reason]
    return state === 'unsupported' ? `${subject} is not available on this platform.` : `${subject} was not read.`
}

function rankedProcesses(processes: OsLimitsPayload['fileDescriptors']['processes']): DescriptorRowView[] {
    return processes
        .map((process) => ({
            used: process.used,
            row: descriptorRow(`${process.pid}`, `${process.name} (PID ${process.pid})`, process),
        }))
        .sort((a, b) => byUsageDescending(a.row, b.row) || b.used - a.used)
        .map(({ row }) => row)
}

function coverageText(scanned: number, unreadable: number): string {
    return `Scanned ${scanned} ${scanned === 1 ? 'process' : 'processes'}, ${unreadable} unreadable`
}

function descriptorsView(payload: OsLimitsPayload): DescriptorsView {
    const { fileDescriptors } = payload
    return {
        system: fileDescriptors.system ? descriptorRow('system', 'System', fileDescriptors.system) : undefined,
        processes: rankedProcesses(fileDescriptors.processes),
        coverage: coverageText(fileDescriptors.scanned, fileDescriptors.unreadable),
        truncated: fileDescriptors.truncated === true,
        note: stateNote('File descriptor usage', fileDescriptors.state, fileDescriptors.reason),
    }
}

/**
 * Builds the view of the OS limits section.
 * @param payload Payload of the section.
 */
export function buildOsLimitsView(payload: OsLimitsPayload): OsLimitsView {
    return { inodes: inodesView(payload), descriptors: descriptorsView(payload) }
}

/** One failed service. */
export interface FailedServiceView {
    readonly key: string
    readonly name: string
    readonly displayName?: string
    readonly stateLabel: string
    readonly restarting: boolean
    readonly detail: string
    readonly since?: string
}

/** Everything the failed services panel shows. */
export interface FailedServicesView {
    readonly managerLabel: string
    readonly total: number
    readonly units: readonly FailedServiceView[]
    readonly hiddenCount: number
    readonly excluded: readonly string[]
}

function failureDetail(unit: FailedServiceUnit): string {
    const parts = [
        unit.result,
        unit.exitCode === undefined ? undefined : `exit code ${unit.exitCode}`,
        unit.signal === undefined ? undefined : `signal ${unit.signal}`,
    ]
    return parts.filter((part) => part !== undefined).join(' · ') || 'No failure detail reported'
}

function unitView(unit: FailedServiceUnit): FailedServiceView {
    return {
        key: unit.name,
        name: unit.name,
        displayName: unit.displayName && unit.displayName !== unit.name ? unit.displayName : undefined,
        stateLabel: unit.state === 'restarting' ? 'Restarting' : 'Failed',
        restarting: unit.state === 'restarting',
        detail: failureDetail(unit),
        since: unit.since,
    }
}

function excludedNotes(payload: FailedServicesPayload): string[] {
    const { excluded } = payload
    if (!excluded) return []
    return [
        ...(excluded.triggerStart
            ? [
                  `${excluded.triggerStart} on demand ${excluded.triggerStart === 1 ? 'service' : 'services'} stopped on purpose`,
              ]
            : []),
        ...(excluded.benignExitCode
            ? [
                  `${excluded.benignExitCode} ${excluded.benignExitCode === 1 ? 'service' : 'services'} stopped with a success exit code`,
              ]
            : []),
    ]
}

/**
 * Builds the view of the failed services section. Services stopped on purpose are not failures, so they only
 * appear as a count of what was left out.
 * @param payload Payload of the section.
 */
export function buildFailedServicesView(payload: FailedServicesPayload): FailedServicesView {
    return {
        managerLabel: MANAGER_LABELS[payload.manager],
        total: payload.total,
        units: payload.units.map(unitView),
        hiddenCount: Math.max(0, payload.total - payload.units.length),
        excluded: excludedNotes(payload),
    }
}

/**
 * Whether the payload has anything to show. A platform that supports neither inode nor descriptor accounting
 * has nothing to say, while a read that failed is worth showing.
 * @param payload Payload of the section.
 */
export function osLimitsHasContent(payload: OsLimitsPayload): boolean {
    return payload.inodes.state !== 'unsupported' || payload.fileDescriptors.state !== 'unsupported'
}
