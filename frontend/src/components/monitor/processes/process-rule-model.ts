/**
 * Pure model of the process alert rule editor: the draft the form edits, the unit conversions of the threshold, the
 * validation the server repeats, and the notes the editor must show. The functions take plain values so the editor, the
 * Task Manager entry and the tests share one set of rules.
 * @module
 */
import {
    PROCESS_RULE_DEFAULT_CPU_PERCENT,
    PROCESS_RULE_DEFAULT_DURATION_MINUTES,
    PROCESS_RULE_DEFAULT_MEMORY_BYTES,
    PROCESS_RULE_DEFAULT_RESTART_COUNT,
    PROCESS_RULE_MAX_CPU_PERCENT,
    PROCESS_RULE_MAX_DURATION_MINUTES,
    PROCESS_RULE_MAX_MEMORY_BYTES,
    PROCESS_RULE_MAX_RESTART_COUNT,
    PROCESS_RULE_MIN_CPU_PERCENT,
    PROCESS_RULE_MIN_DURATION_MINUTES,
    PROCESS_RULE_MIN_MEMORY_BYTES,
    PROCESS_RULE_MIN_RESTART_COUNT,
    WATCHED_PROCESS_NAME_MAX_LEN,
    type AlertNoDataBehavior,
    type ProcessRule,
    type ProcessRuleKind,
} from '@fullstack-starter/shared'

/** Units the memory threshold can be typed in. The stored value is always bytes. */
export type MemoryUnit = 'MB' | 'GB'

const MIB = 1024 ** 2
const GIB = 1024 ** 3
const DECIMALS = 2
const CPU_DECIMALS = 1

/** Above this many instances of one name, a restart rule fires too often to be useful. */
export const RESTART_INSTANCE_WARNING_THRESHOLD = 5

/** Shown beside the CPU threshold: the unit that Task Manager and the agent use. */
export const CPU_CORE_NOTE = '100% = 1 full core. A process that keeps four cores busy shows 400%.'

/** Shown in every process rule editor: the name is sent on every channel, whatever the likely-cause switch says. */
export const PROCESS_NAME_PRIVACY_NOTE =
    'The watched process name is always sent on every enabled notification channel, even where a channel has the ' +
    '"Include likely cause" switch off. You created this rule for that name, so the name is part of the alert.'

/** Choices of the rule kind with the wording the editor shows. */
export const PROCESS_RULE_KIND_OPTIONS: readonly { value: ProcessRuleKind; label: string; hint: string }[] = [
    { value: 'cpuAbove', label: 'CPU above', hint: 'Sum of the CPU of all instances stays above the threshold.' },
    {
        value: 'memoryAbove',
        label: 'Memory above',
        hint: 'Sum of the memory of all instances stays above the threshold.',
    },
    { value: 'notRunning', label: 'Not running', hint: 'No instance of the name runs for the set time.' },
    { value: 'restarting', label: 'Restarting', hint: 'New starts of the process within the window reach the count.' },
]

/** Draft of the editor: what the form holds before it is checked and sent. */
export interface ProcessRuleDraft {
    readonly kind: ProcessRuleKind
    readonly nodeId: string
    readonly processName: string
    /** CPU percent, memory amount in `memoryUnit`, or restart count. Unused for `notRunning`. */
    readonly thresholdValue: number
    readonly memoryUnit: MemoryUnit
    readonly durationMinutes: number
    readonly noData: AlertNoDataBehavior
    readonly enabled: boolean
    readonly confirmed: boolean
}

/** Body the create and update calls send. It mirrors the server input, so the server applies the same bounds. */
export interface ProcessRulePayload {
    readonly kind: ProcessRuleKind
    readonly nodeId: string
    readonly processName: string
    readonly threshold: number | null
    readonly durationMinutes: number
    readonly noData: AlertNoDataBehavior
    readonly enabled: boolean
    readonly confirmed: boolean
}

/** A process as the Task Manager knows it when the user asks for an alert. */
export interface ProcessSeed {
    readonly nodeId: string
    readonly name: string
    readonly appName?: string | null
    readonly cpu?: number | null
    readonly memory?: number | null
    /** Instances of the same name on the node right now. */
    readonly instances?: number | null
}

/** Field names of the editor that validation can report on. */
export type ProcessRuleField = 'nodeId' | 'processName' | 'threshold' | 'durationMinutes' | 'confirmed'

/** Validation messages keyed by field. A field without a message is valid. */
export type ProcessRuleErrors = Partial<Record<ProcessRuleField, string>>

/** What validation needs to know about the rule and the node. */
export interface ProcessRuleContext {
    /** When the process was last seen on the node, or null when the rule has not seen it yet. */
    readonly seenAt?: string | null
    /** Instances of the name on the node now, or null when unknown. */
    readonly instances?: number | null
}

/** The memory bytes of one unit. */
export function memoryUnitBytes(unit: MemoryUnit): number {
    return unit === 'GB' ? GIB : MIB
}

/**
 * Converts a typed memory amount to bytes. The result is always a whole number of bytes.
 * @param value Amount in the unit, may have a decimal part such as `1.5`.
 * @param unit Unit of the amount.
 */
export function bytesFromMemoryInput(value: number, unit: MemoryUnit): number {
    return Math.round(value * memoryUnitBytes(unit))
}

/**
 * Chooses the unit and the amount that show a stored byte count: GB from one GiB up, MB below.
 * @param bytes Stored memory threshold or reading.
 */
export function memoryInputFromBytes(bytes: number): { value: number; unit: MemoryUnit } {
    const unit: MemoryUnit = bytes >= GIB ? 'GB' : 'MB'
    return { value: roundTo(bytes / memoryUnitBytes(unit), DECIMALS), unit }
}

/**
 * A byte count as the rule wording shows it, for example `4 GB` or `512 MB`.
 * @param bytes Byte count.
 */
export function formatMemoryBytes(bytes: number): string {
    const { value, unit } = memoryInputFromBytes(bytes)
    return `${value} ${unit}`
}

/**
 * A CPU reading in the Task Manager unit, for example `12.5%`. 100% is one full core.
 * @param cpu CPU percent.
 */
export function formatCpuPercent(cpu: number): string {
    return `${roundTo(cpu, CPU_DECIMALS)}%`
}

/**
 * The name the rule watches for a process: its app name when it has one, otherwise its process name. The agent matches
 * both, so either choice finds the same instances.
 * @param seed Process from the Task Manager.
 */
export function watchedNameOf(seed: Pick<ProcessSeed, 'name' | 'appName'>): string {
    const app = seed.appName?.trim()
    return app ? app : seed.name.trim()
}

/**
 * Current values of a process as one line for the editor, for example `CPU 3.2% · Memory 1.86 GB · 7 instances`.
 * Values that are unknown are left out.
 * @param seed Process from the Task Manager.
 */
export function currentValuesText(seed: Pick<ProcessSeed, 'cpu' | 'memory' | 'instances'>): string {
    const parts: string[] = []
    if (seed.cpu != null) parts.push(`CPU ${formatCpuPercent(seed.cpu)}`)
    if (seed.memory != null) parts.push(`Memory ${formatMemoryBytes(seed.memory)}`)
    if (seed.instances != null) parts.push(`${seed.instances} ${seed.instances === 1 ? 'instance' : 'instances'}`)
    return parts.join(' · ')
}

/**
 * Unit that follows the threshold input of a kind, empty when the kind has no threshold.
 * @param kind Rule kind.
 * @param memoryUnit Unit chosen for memory rules.
 */
export function thresholdUnitLabel(kind: ProcessRuleKind, memoryUnit: MemoryUnit): string {
    switch (kind) {
        case 'cpuAbove':
            return '%'
        case 'memoryAbove':
            return memoryUnit
        case 'restarting':
            return 'starts'
        case 'notRunning':
            return ''
    }
}

/**
 * Starting values of a new rule of one kind: the defaults of the server.
 * @param kind Rule kind.
 */
export function defaultThresholdFor(kind: ProcessRuleKind): { thresholdValue: number; memoryUnit: MemoryUnit } {
    switch (kind) {
        case 'cpuAbove':
            return { thresholdValue: PROCESS_RULE_DEFAULT_CPU_PERCENT, memoryUnit: 'GB' }
        case 'memoryAbove': {
            const { value, unit } = memoryInputFromBytes(PROCESS_RULE_DEFAULT_MEMORY_BYTES)
            return { thresholdValue: value, memoryUnit: unit }
        }
        case 'restarting':
            return { thresholdValue: PROCESS_RULE_DEFAULT_RESTART_COUNT, memoryUnit: 'GB' }
        case 'notRunning':
            return { thresholdValue: 0, memoryUnit: 'GB' }
    }
}

/**
 * Draft of a new rule opened from the Task Manager. The name and the node come from the process, the kind starts as
 * CPU. The threshold is the default, not the current value, since a rule set to the current value would fire at once.
 * @param seed Process and node the user chose.
 */
export function draftForNewRule(seed: ProcessSeed): ProcessRuleDraft {
    const kind: ProcessRuleKind = 'cpuAbove'
    return {
        kind,
        nodeId: seed.nodeId,
        processName: watchedNameOf(seed),
        ...defaultThresholdFor(kind),
        durationMinutes: PROCESS_RULE_DEFAULT_DURATION_MINUTES[kind],
        noData: 'keep',
        enabled: true,
        confirmed: false,
    }
}

/**
 * The draft after the user picks another kind: the threshold and the duration return to that kind's defaults.
 * @param draft Current form values.
 * @param kind Kind the user picked.
 */
export function withKind(draft: ProcessRuleDraft, kind: ProcessRuleKind): ProcessRuleDraft {
    return {
        ...draft,
        kind,
        ...defaultThresholdFor(kind),
        durationMinutes: PROCESS_RULE_DEFAULT_DURATION_MINUTES[kind],
    }
}

/**
 * How many processes on a node carry the watched name, matched the way the agent matches it: the process name or the
 * app name, exactly.
 * @param processes Processes of the node.
 * @param watchedName Name the rule watches.
 */
export function countInstances(
    processes: readonly Pick<ProcessSeed, 'name' | 'appName'>[],
    watchedName: string,
): number {
    return processes.filter((process) => process.name === watchedName || process.appName === watchedName).length
}

/**
 * Draft of an existing rule, so the editor can change it.
 * @param rule Rule as the server stores it.
 */
export function draftFromRule(rule: ProcessRule): ProcessRuleDraft {
    const threshold =
        rule.kind === 'memoryAbove' && rule.threshold != null
            ? memoryInputFromBytes(rule.threshold)
            : { value: rule.threshold ?? 0, unit: 'GB' as MemoryUnit }
    return {
        kind: rule.kind,
        nodeId: rule.nodeId,
        processName: rule.processName,
        thresholdValue: threshold.value,
        memoryUnit: threshold.unit,
        durationMinutes: rule.durationMinutes,
        noData: rule.noData,
        enabled: rule.enabled,
        confirmed: rule.confirmed,
    }
}

/**
 * Threshold the server stores for a draft: `null` for `notRunning`, bytes for `memoryAbove`, otherwise the number as typed.
 * @param draft Form values.
 */
export function thresholdOf(draft: ProcessRuleDraft): number | null {
    switch (draft.kind) {
        case 'notRunning':
            return null
        case 'memoryAbove':
            return bytesFromMemoryInput(draft.thresholdValue, draft.memoryUnit)
        case 'cpuAbove':
        case 'restarting':
            return draft.thresholdValue
    }
}

/**
 * Body the create and update calls send for a draft.
 * @param draft Form values, already checked by {@link validateProcessRuleDraft}.
 */
export function payloadOf(draft: ProcessRuleDraft): ProcessRulePayload {
    return {
        kind: draft.kind,
        nodeId: draft.nodeId,
        processName: draft.processName.trim(),
        threshold: thresholdOf(draft),
        durationMinutes: draft.durationMinutes,
        noData: draft.noData,
        enabled: draft.enabled,
        confirmed: draft.confirmed,
    }
}

/**
 * Whether the editor must ask the user to confirm the name of a `notRunning` rule. Such a rule only starts to count
 * after the process was seen, so a rule for a misspelled name would otherwise never fire and never say why.
 * @param kind Rule kind.
 * @param context Last sighting of the process and its current instances.
 */
export function needsNotRunningConfirmation(kind: ProcessRuleKind, context: ProcessRuleContext): boolean {
    if (kind !== 'notRunning') return false
    return context.seenAt == null && !((context.instances ?? 0) > 0)
}

/**
 * Warning shown for a restart rule when the name currently has more than {@link RESTART_INSTANCE_WARNING_THRESHOLD}
 * instances. Programs with many short-lived children are not suited to restart counting.
 * @param kind Rule kind.
 * @param instances Instances of the name right now.
 * @returns The warning, or null when there is nothing to warn about.
 */
export function restartInstanceWarning(kind: ProcessRuleKind, instances: number | null | undefined): string | null {
    if (kind !== 'restarting' || instances == null || instances <= RESTART_INSTANCE_WARNING_THRESHOLD) return null
    return (
        `${instances} instances of this name are running. A restart rule counts new starts, which suits programs ` +
        'with a few long-running processes. Many short-lived children start again all the time, so this rule would ' +
        'fire without a real problem.'
    )
}

/**
 * Checks a draft the way the server does, so the editor can explain a problem before it is sent.
 * @param draft Form values.
 * @param context Last sighting of the process and its current instances.
 * @returns Messages by field. An empty object means the draft can be sent.
 */
export function validateProcessRuleDraft(draft: ProcessRuleDraft, context: ProcessRuleContext = {}): ProcessRuleErrors {
    const errors: ProcessRuleErrors = {}
    if (!draft.nodeId) errors.nodeId = 'Choose the node the process runs on.'

    const name = draft.processName.trim()
    if (name.length === 0) errors.processName = 'Enter the process name.'
    else if (name.length > WATCHED_PROCESS_NAME_MAX_LEN) {
        errors.processName = `The name can be at most ${WATCHED_PROCESS_NAME_MAX_LEN} characters.`
    }

    const thresholdError = thresholdProblem(draft)
    if (thresholdError) errors.threshold = thresholdError

    if (!isWholeNumberIn(draft.durationMinutes, PROCESS_RULE_MIN_DURATION_MINUTES, PROCESS_RULE_MAX_DURATION_MINUTES)) {
        errors.durationMinutes = `Use a whole number of minutes from ${PROCESS_RULE_MIN_DURATION_MINUTES} to ${PROCESS_RULE_MAX_DURATION_MINUTES}.`
    }

    if (needsNotRunningConfirmation(draft.kind, context) && !draft.confirmed) {
        errors.confirmed = 'This process has not been seen on the node yet. Confirm the name is spelled correctly.'
    }
    return errors
}

function thresholdProblem(draft: ProcessRuleDraft): string | null {
    switch (draft.kind) {
        case 'notRunning':
            return null
        case 'cpuAbove':
            return isInRange(draft.thresholdValue, PROCESS_RULE_MIN_CPU_PERCENT, PROCESS_RULE_MAX_CPU_PERCENT)
                ? null
                : `Use a CPU value from ${PROCESS_RULE_MIN_CPU_PERCENT}% to ${PROCESS_RULE_MAX_CPU_PERCENT}%.`
        case 'memoryAbove': {
            if (!Number.isFinite(draft.thresholdValue)) return 'Enter a memory amount.'
            const bytes = bytesFromMemoryInput(draft.thresholdValue, draft.memoryUnit)
            return bytes >= PROCESS_RULE_MIN_MEMORY_BYTES && bytes <= PROCESS_RULE_MAX_MEMORY_BYTES
                ? null
                : 'Use a memory amount above zero and below 10 TB.'
        }
        case 'restarting':
            return isWholeNumberIn(draft.thresholdValue, PROCESS_RULE_MIN_RESTART_COUNT, PROCESS_RULE_MAX_RESTART_COUNT)
                ? null
                : `Use a whole number of starts from ${PROCESS_RULE_MIN_RESTART_COUNT} to ${PROCESS_RULE_MAX_RESTART_COUNT}.`
    }
}

function isInRange(value: number, min: number, max: number): boolean {
    return Number.isFinite(value) && value >= min && value <= max
}

function isWholeNumberIn(value: number, min: number, max: number): boolean {
    return Number.isInteger(value) && value >= min && value <= max
}

function roundTo(value: number, decimals: number): number {
    const factor = 10 ** decimals
    return Math.round(value * factor) / factor
}
