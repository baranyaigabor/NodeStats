/**
 * View model of the section states. It decides how every state is worded and which one a panel with several
 * sections shows, and it keeps a real zero apart from a value that is missing. The components only draw what
 * this module computes.
 * @module
 */
import type { ControlCapability } from '@fullstack-starter/shared'
import { freshnessAt, sectionAgeMs } from '@/lib/monitor/sections/section-freshness'
import {
    DATA_STATES,
    hasSectionData,
    type NodeSection,
    type SectionObservation,
    type SectionState,
} from '@/lib/monitor/sections/section-model'

/** Placeholder of a value the host did not report. A reported zero is never shown as this. */
export const MISSING_VALUE = '—'

/** Explains a partial section. */
export const PARTIAL_DETAIL = 'Partial data: the list is bounded, so an entry that is missing is not necessarily gone.'

const MS_PER_SECOND = 1000
const SECONDS_PER_MINUTE = 60
const MINUTES_PER_HOUR = 60
const HOURS_PER_DAY = 24
const JUST_NOW_SECONDS = 5

const CAPABILITY_LABELS: Record<ControlCapability, string> = {
    processRead: 'process details',
    processKill: 'process control',
    dockerControl: 'Docker control',
    kubernetesControl: 'Kubernetes control',
    logRead: 'log reading',
    benchmark: 'benchmarks',
    stress: 'stress tests',
    updater: 'updates',
    cleanup: 'cleanup',
    serviceControl: 'startup item control',
}

const numberFormat = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 })

/** Visual weight of a state. */
export type StatusTone = 'ok' | 'warn' | 'muted' | 'danger'

/** How one state is shown. */
export interface SectionStatusView {
    readonly state: SectionState
    readonly tone: StatusTone
    /** Short text of the badge. */
    readonly label: string
    /** One sentence for the tooltip and the empty state. */
    readonly detail: string
    /** Whether the value is a bounded part of the whole. */
    readonly partial: boolean
}

/** Facts that refine the wording of a state. */
export interface DescribeOptions {
    /** Age of the value in milliseconds. */
    readonly ageMs?: number
    readonly partial?: boolean
    /** Capability that gates the section, to hint at the policy that has to allow it. */
    readonly capability?: ControlCapability
    /** Replaces the default sentence of the state, for example the reason a capability gate gives. */
    readonly detail?: string
}

/**
 * Formats an age as a short relative phrase.
 * @param ageMs Age in milliseconds.
 */
export function formatAge(ageMs: number): string {
    const seconds = Math.floor(Math.max(0, ageMs) / MS_PER_SECOND)
    if (seconds < JUST_NOW_SECONDS) return 'just now'
    if (seconds < SECONDS_PER_MINUTE) return `${seconds} s ago`
    const minutes = Math.floor(seconds / SECONDS_PER_MINUTE)
    if (minutes < MINUTES_PER_HOUR) return `${minutes} min ago`
    const hours = Math.floor(minutes / MINUTES_PER_HOUR)
    if (hours < HOURS_PER_DAY) return `${hours} h ago`
    return `${Math.floor(hours / HOURS_PER_DAY)} d ago`
}

function policyHint(capability: ControlCapability | undefined): string {
    return capability === undefined
        ? 'Check the agent policy of this host.'
        : `Allow ${CAPABILITY_LABELS[capability]} in the agent policy of this host.`
}

function deniedDetail(capability: ControlCapability | undefined): string {
    return `The host policy does not share this data. ${policyHint(capability)}`
}

function ageText(ageMs: number | undefined): string | undefined {
    return ageMs === undefined ? undefined : formatAge(ageMs)
}

function stateText(
    state: SectionState,
    { ageMs, capability }: DescribeOptions,
): Pick<SectionStatusView, 'tone' | 'label' | 'detail'> {
    const age = ageText(ageMs)
    switch (state) {
        case 'current':
            return { tone: 'ok', label: 'Current', detail: age ? `Updated ${age}.` : 'Reported by the host.' }
        case 'stale':
            return {
                tone: 'warn',
                label: 'Stale',
                detail: age ? `Last updated ${age}. Showing the last known value.` : 'Showing the last known value.',
            }
        case 'unknown':
            return { tone: 'muted', label: 'Never reported', detail: 'This host has not reported this data yet.' }
        case 'denied':
            return { tone: 'danger', label: 'Permission missing', detail: deniedDetail(capability) }
        case 'unsupported':
            return { tone: 'muted', label: 'Not available', detail: 'This data is not available on this platform.' }
        default: {
            const unreachable: never = state
            return unreachable
        }
    }
}

/**
 * Describes one state for the badge and the empty state.
 * @param state State to describe.
 * @param options Facts that refine the wording.
 */
export function describeState(state: SectionState, options: DescribeOptions = {}): SectionStatusView {
    const text = stateText(state, options)
    return {
        state,
        ...text,
        detail: options.detail ?? text.detail,
        partial: options.partial === true,
    }
}

/**
 * Formats a measured value. A reported zero is shown as zero; only a missing value gets the placeholder.
 * @param value Value the host reported, or `null` or `undefined` when it did not.
 * @param unit Unit appended to the number.
 */
export function formatSectionValue(value: number | null | undefined, unit = ''): string {
    if (value === null || value === undefined || !Number.isFinite(value)) return MISSING_VALUE
    const text = numberFormat.format(value === 0 ? 0 : value)
    return unit ? `${text} ${unit}` : text
}

/** A section that is not shown as data, with the reason. */
export interface SectionIssue {
    readonly name: string
    readonly status: SectionStatusView
}

/** What the body of a panel frame shows. */
export type PanelBody = 'loading' | 'error' | 'content' | 'empty'

/** Everything the frame of a panel needs to draw itself. */
export interface PanelSummary {
    readonly body: PanelBody
    /** State of the whole panel. Absent while loading and when the read failed. */
    readonly status?: SectionStatusView
    /** Age of the oldest value the panel shows. */
    readonly ageMs?: number
    /** Sections that are not shown as data while others are. */
    readonly issues: readonly SectionIssue[]
    /** Message of the read that failed and left nothing to show. */
    readonly error?: string
    /** Message of a refresh that failed while the panel keeps showing an older answer. */
    readonly refreshFailure?: string
}

/** Input of {@link summarizePanel}. */
export interface PanelSummaryInput {
    /** Sections the panel declared, `unknown` when the host did not report them. */
    readonly sections: readonly NodeSection[]
    readonly resource: 'loading' | 'ready' | 'error'
    readonly error?: string
    readonly observation?: SectionObservation
    readonly nowMs: number
    readonly capability?: ControlCapability
    /** The panel explains a missing section itself, so it is mounted even when no section has data. */
    readonly mountsWithoutData?: boolean
}

interface JudgedSection {
    readonly section: NodeSection
    readonly state: SectionState
}

const EMPTY_STATE_PRECEDENCE: readonly SectionState[] = ['denied', 'unknown', 'unsupported']

function judge(section: NodeSection, nowMs: number, observation?: SectionObservation): JudgedSection {
    const state = freshnessAt(section, nowMs, observation)
    return { section, state: DATA_STATES.includes(state) && !hasSectionData(section) ? 'unknown' : state }
}

function isData({ state }: JudgedSection): boolean {
    return DATA_STATES.includes(state)
}

function oldestAgeMs(items: readonly JudgedSection[], nowMs: number): number | undefined {
    const ages = items.flatMap(({ section }) => sectionAgeMs(section, nowMs) ?? [])
    return ages.length > 0 ? Math.max(...ages) : undefined
}

function emptyState(items: readonly JudgedSection[]): SectionState {
    return EMPTY_STATE_PRECEDENCE.find((state) => items.some((item) => item.state === state)) ?? 'unknown'
}

function issuesOf(items: readonly JudgedSection[], capability?: ControlCapability): SectionIssue[] {
    return items.map(({ section, state }) => ({
        name: section.name,
        status: describeState(state, { capability, partial: section.partial }),
    }))
}

function contentSummary(items: readonly JudgedSection[], input: PanelSummaryInput): PanelSummary {
    const shown = items.filter(isData)
    const ageMs = oldestAgeMs(shown, input.nowMs)
    const state = shown.some((item) => item.state === 'stale') ? 'stale' : 'current'
    return {
        body: 'content',
        status: describeState(state, { ageMs, partial: shown.some(({ section }) => section.partial) }),
        ageMs,
        issues: issuesOf(
            items.filter((item) => !isData(item)),
            input.capability,
        ),
        refreshFailure: input.observation?.failure,
    }
}

/** State of one section together with the age of its value. */
export interface SectionReading {
    readonly status: SectionStatusView
    /** Age of the value in milliseconds, absent when the section carries no data. */
    readonly ageMs?: number
}

/**
 * Describes one section for a status badge: its state at the given time and the age of its value.
 * @param section Section to describe.
 * @param nowMs Current time in epoch milliseconds.
 * @param observation Facts about the last read of the section.
 * @param capability Capability that gates the section, for the hint of a denied section.
 */
export function describeSection(
    section: NodeSection,
    nowMs: number,
    observation?: SectionObservation,
    capability?: ControlCapability,
): SectionReading {
    const { state } = judge(section, nowMs, observation)
    const ageMs = DATA_STATES.includes(state) ? sectionAgeMs(section, nowMs) : undefined
    return { status: describeState(state, { ageMs, partial: section.partial, capability }), ageMs }
}

function mountedWithoutData(items: readonly JudgedSection[], input: PanelSummaryInput): PanelSummary {
    return {
        body: 'content',
        status: items.length > 0 ? describeState(emptyState(items), { capability: input.capability }) : undefined,
        issues: [],
        refreshFailure: input.observation?.failure,
    }
}

/**
 * Decides what the frame of a panel shows. It shows the data when at least one section has any, and
 * otherwise explains why there is none: permission missing first, then never reported, then not available. A panel
 * that explains a missing section itself is mounted without data too and keeps that state as its badge.
 * @param input The sections of the panel and the state of their read.
 */
export function summarizePanel(input: PanelSummaryInput): PanelSummary {
    if (input.resource === 'loading') return { body: 'loading', issues: [] }
    if (input.resource === 'error') return { body: 'error', issues: [], error: input.error }
    const items = input.sections.map((section) => judge(section, input.nowMs, input.observation))
    if (items.some(isData)) return contentSummary(items, input)
    if (input.mountsWithoutData) return mountedWithoutData(items, input)
    return {
        body: 'empty',
        status: describeState(emptyState(items), { capability: input.capability }),
        issues: [],
    }
}

/** Explains a panel of the local desktop machine that works through a server. */
export const SERVER_REQUIRED_DETAIL = 'Requires a connected server and a paired agent.'

/**
 * Builds the summary of a server backed panel on the local desktop machine: nothing is read or requested, the
 * frame only says what the panel requires.
 */
export function serverRequiredSummary(): PanelSummary {
    return {
        body: 'empty',
        status: describeState('unsupported', { detail: SERVER_REQUIRED_DETAIL }),
        issues: [],
    }
}

/**
 * Builds the summary of a panel the host may not offer: the section data is not even read.
 * @param reason Why the capability gate denies the panel.
 * @param capability Capability the panel needs.
 */
export function deniedSummary(reason: string | undefined, capability: ControlCapability | undefined): PanelSummary {
    return {
        body: 'empty',
        status: describeState('denied', {
            capability,
            detail: reason ? `${reason} ${policyHint(capability)}` : undefined,
        }),
        issues: [],
    }
}
