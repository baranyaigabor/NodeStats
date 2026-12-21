import {
    CLEANUP_MAX_ITEMS_PER_JOB,
    CLEANUP_RISK_LEVELS,
    type CleanupAssessment,
    type CleanupInventoryView,
    type CleanupJob,
    type CleanupJobItem,
    type CleanupResourceKind,
    type CleanupResourceView,
    type CleanupRiskLevel,
    type CleanupRiskReason,
} from '@fullstack-starter/shared'
import type { LocalCleanupRisk } from '@/lib/native/desktop'
import { formatBytes } from '../operation-format'
import type { Selection } from './cleanup-model'

/** How the inventory is arranged: by the risk of removing an object, or by what kind of object it is. */
export type InventoryGrouping = 'risk' | 'kind'

/** A key of a risk section: recommended objects first, then one section per level, then objects without a rating. */
export type RiskSectionKey = 'recommended' | CleanupRiskLevel | 'unrated'

/** Objects of the inventory that share a risk section. */
export type RiskSection = {
    key: RiskSectionKey
    label: string
    reclaimableBytes: number
    resources: CleanupResourceView[]
}

/** The objects of one level and the space the selectable ones would free. */
export type LevelTotal = { level: CleanupRiskLevel; count: number; bytes: number }

/** The levels "Select safe" and "Select recommended" are allowed to tick. */
type TickableLevel = Extract<CleanupRiskLevel, 'safe' | 'low'>

/** The outcome of one smart selection: the new selection and what did not fit into it. */
export type SmartSelection = {
    selection: Selection
    added: number
    remaining: number
    note: string
}

/** One object of a dry run together with its assessment in the current inventory. */
export type RiskedItem = { item: CleanupJobItem; assessment: CleanupAssessment }

/** What the approval has to tell the user about risk beyond the plain list. */
export type ApprovalRisk = {
    high: RiskedItem[]
    mediumCount: number
    mediumBytes: number
}

/** Items of a dry run that share a level. */
export type JobItemGroup = { key: CleanupRiskLevel | 'unrated'; label: string; items: CleanupJobItem[] }

const LEVEL_LABELS: Record<CleanupRiskLevel, string> = {
    safe: 'Safe',
    low: 'Low risk',
    medium: 'Medium risk',
    high: 'High risk',
    protected: 'Protected',
}

const LEVEL_WORDS: Record<CleanupRiskLevel, string> = {
    safe: 'safe',
    low: 'low',
    medium: 'medium',
    high: 'high',
    protected: 'protected',
}

const RECOVERABILITY_TEXT: Record<CleanupAssessment['recoverability'], string> = {
    regenerable: 'Comes back by itself',
    repullable: 'Can be pulled again',
    rebuildable: 'Can be rebuilt',
    irrecoverable: 'Cannot be recovered',
    unknown: 'Not known',
}

const STILL_NEEDED_TEXT: Record<CleanupAssessment['stillNeeded'], string> = {
    unlikely: 'Unlikely to be needed',
    possible: 'Possibly still needed',
    likely: 'Likely still needed',
    unknown: 'Not known',
}

const DISRUPTION_TEXT: Record<CleanupAssessment['disruption'], string> = {
    none: 'Nothing stops working',
    restartCost: 'Costs a restart',
    breaksRollback: 'Removes a rollback point',
    breaksService: 'Can break a running service',
    unknown: 'Not known',
}

const SECTION_ORDER: readonly RiskSectionKey[] = ['recommended', ...CLEANUP_RISK_LEVELS, 'unrated']

const JOB_GROUP_ORDER: readonly (CleanupRiskLevel | 'unrated')[] = [
    'high',
    'protected',
    'medium',
    'low',
    'safe',
    'unrated',
]

const REASONS_IN_APPROVAL = 3

const BINARY_UNITS: Record<string, number> = {
    b: 1,
    k: 1024,
    kb: 1024,
    kib: 1024,
    m: 1024 ** 2,
    mb: 1024 ** 2,
    mib: 1024 ** 2,
    g: 1024 ** 3,
    gb: 1024 ** 3,
    gib: 1024 ** 3,
    t: 1024 ** 4,
    tb: 1024 ** 4,
    tib: 1024 ** 4,
}

const MAX_TARGET_BYTES = 1024 ** 5

/** The words of a level, such as "High risk". */
export function levelLabel(level: CleanupRiskLevel): string {
    return LEVEL_LABELS[level]
}

/** The assessment of an object, or `null` when the server predates the assessment. */
export function assessmentOf(resource: Pick<CleanupResourceView, 'assessment'>): CleanupAssessment | null {
    return resource.assessment ?? null
}

/** True when at least one object of the inventory carries an assessment. */
export function hasAssessments(view: CleanupInventoryView): boolean {
    return view.resources.some((resource) => assessmentOf(resource) !== null)
}

/** The position of a level from the safest, `safe`, to `protected`. */
export function levelRank(level: CleanupRiskLevel): number {
    return CLEANUP_RISK_LEVELS.indexOf(level)
}

/** The three dimensions of an assessment in words, in the order the details show them. */
export function dimensionLines(assessment: CleanupAssessment): { label: string; text: string }[] {
    return [
        { label: 'If removed', text: DISRUPTION_TEXT[assessment.disruption] },
        { label: 'Recovery', text: RECOVERABILITY_TEXT[assessment.recoverability] },
        { label: 'Still needed', text: STILL_NEEDED_TEXT[assessment.stillNeeded] },
    ]
}

/** The label that marks a reason as a guess from a name. Observed facts have none. */
export function hintLabel(reason: Pick<CleanupRiskReason, 'strength'>, kind: CleanupResourceKind): string | null {
    if (reason.strength === 'fact') return null
    return kind === 'image' ? 'Tag name suggests' : 'Name suggests'
}

/** The strongest reason of an assessment, shown under the name of the object. */
export function mainReason(assessment: CleanupAssessment): CleanupRiskReason {
    return assessment.reasons[0]
}

/** The reasons behind the strongest one. */
export function otherReasons(assessment: CleanupAssessment): CleanupRiskReason[] {
    return assessment.reasons.slice(1)
}

function bySize(left: CleanupResourceView, right: CleanupResourceView): number {
    return (right.estimatedBytes ?? -1) - (left.estimatedBytes ?? -1)
}

function byName(left: CleanupResourceView, right: CleanupResourceView): number {
    return left.name.localeCompare(right.name) || left.id.localeCompare(right.id)
}

function rankOf(resource: CleanupResourceView): number {
    const assessment = assessmentOf(resource)
    return assessment ? levelRank(assessment.level) : CLEANUP_RISK_LEVELS.length
}

/** Orders objects recommended first, then by level from the safest, then by size, biggest first. */
export function compareByRisk(left: CleanupResourceView, right: CleanupResourceView): number {
    const recommended =
        Number(assessmentOf(right)?.recommended === true) - Number(assessmentOf(left)?.recommended === true)
    return recommended || rankOf(left) - rankOf(right) || bySize(left, right) || byName(left, right)
}

function sectionKeyOf(resource: CleanupResourceView): RiskSectionKey {
    const assessment = assessmentOf(resource)
    if (!assessment) return 'unrated'
    return assessment.recommended ? 'recommended' : assessment.level
}

function sectionLabel(key: RiskSectionKey): string {
    switch (key) {
        case 'recommended':
            return 'Recommended'
        case 'unrated':
            return 'Not rated'
        case 'safe':
        case 'low':
        case 'medium':
        case 'high':
        case 'protected':
            return LEVEL_LABELS[key]
        default: {
            const unreachable: never = key
            return unreachable
        }
    }
}

function reclaimableBytesOf(resources: readonly CleanupResourceView[]): number {
    return resources.reduce((sum, resource) => (resource.selectable ? sum + (resource.estimatedBytes ?? 0) : sum), 0)
}

/** Arranges the objects in sections: the recommended ones first, then one section per level. Empty sections are left out. */
export function groupByRisk(resources: readonly CleanupResourceView[]): RiskSection[] {
    const sorted = [...resources].sort(compareByRisk)
    return SECTION_ORDER.flatMap((key) => {
        const members = sorted.filter((resource) => sectionKeyOf(resource) === key)
        return members.length === 0
            ? []
            : [{ key, label: sectionLabel(key), reclaimableBytes: reclaimableBytesOf(members), resources: members }]
    })
}

/**
 * How many objects sit on each level and how much space the ones that can be selected would free. Protected
 * objects are counted but never add reclaimable space.
 */
export function levelTotals(resources: readonly CleanupResourceView[]): LevelTotal[] {
    return CLEANUP_RISK_LEVELS.map((level) => {
        const members = resources.filter((resource) => assessmentOf(resource)?.level === level)
        const counted = level === 'protected' ? members : members.filter((resource) => resource.selectable)
        const bytes = level === 'protected' ? 0 : reclaimableBytesOf(counted)
        return { level, count: counted.length, bytes }
    })
}

/** True when the list holds every object the host reported, so sums over it are not a lower bound. */
export function listIsComplete(view: CleanupInventoryView): boolean {
    const total = view.summary.reduce((sum, entry) => sum + entry.count, 0)
    return total <= view.resources.length
}

/** The summary bar in words: the reclaimable space and how it splits over the levels. */
export function riskSummaryText(totals: readonly LevelTotal[], complete: boolean): string {
    const reclaimable = totals.filter((entry) => entry.level !== 'protected')
    const bytes = reclaimable.reduce((sum, entry) => sum + entry.bytes, 0)
    const parts = reclaimable
        .filter((entry) => entry.count > 0)
        .map((entry) =>
            entry.bytes > 0
                ? `${formatBytes(entry.bytes)} ${LEVEL_WORDS[entry.level]}`
                : `${entry.count} ${LEVEL_WORDS[entry.level]} without a size`,
        )
    const protectedCount = totals.find((entry) => entry.level === 'protected')?.count ?? 0
    const kept = protectedCount > 0 ? `${protectedCount} protected` : null
    if (parts.length === 0) return kept ? `Nothing can be reclaimed. ${kept}.` : 'Nothing can be reclaimed.'
    const lead = `${complete ? '' : 'At least '}${formatBytes(bytes)} reclaimable`
    return `${lead}: ${[...parts, ...(kept ? [kept] : [])].join(', ')}.`
}

function isTickable(
    resource: CleanupResourceView,
    levels: readonly TickableLevel[],
    needsRecommended: boolean,
): boolean {
    const assessment = assessmentOf(resource)
    if (!assessment || !resource.selectable) return false
    if (needsRecommended && !assessment.recommended) return false
    return (levels as readonly CleanupRiskLevel[]).includes(assessment.level)
}

function selectedBytes(view: CleanupInventoryView, selection: Selection): number {
    return view.resources.reduce(
        (sum, resource) => (resource.id in selection ? sum + (resource.estimatedBytes ?? 0) : sum),
        0,
    )
}

function ticked(selection: Selection, resource: CleanupResourceView): Selection {
    return { ...selection, [resource.id]: { instance: resource.instance, name: resource.name } }
}

function byTickOrder(left: CleanupResourceView, right: CleanupResourceView): number {
    return rankOf(left) - rankOf(right) || bySize(left, right) || byName(left, right)
}

function remainderNote(remaining: number): string {
    return remaining > 0
        ? ` ${remaining} more did not fit into one job of ${CLEANUP_MAX_ITEMS_PER_JOB} items. Run the cleanup, then select again for them.`
        : ''
}

function tickCandidates(
    selection: Selection,
    candidates: readonly CleanupResourceView[],
    noun: string,
): SmartSelection {
    const open = candidates.filter((resource) => !(resource.id in selection)).sort(byTickOrder)
    const room = Math.max(0, CLEANUP_MAX_ITEMS_PER_JOB - Object.keys(selection).length)
    const taken = open.slice(0, room)
    const next = taken.reduce(ticked, selection)
    const remaining = open.length - taken.length
    if (open.length === 0) {
        const note =
            candidates.length === 0 ? `There are no ${noun} objects to select.` : `All ${noun} objects are selected.`
        return { selection, added: 0, remaining: 0, note }
    }
    if (taken.length === 0) {
        const note = `The job already holds ${CLEANUP_MAX_ITEMS_PER_JOB} items, so no ${noun} object was added.${remainderNote(remaining)}`
        return { selection, added: 0, remaining, note }
    }
    const bytes = taken.reduce((sum, resource) => sum + (resource.estimatedBytes ?? 0), 0)
    const size = bytes > 0 ? `, about ${formatBytes(bytes)}` : ''
    const note = `Selected ${taken.length} ${noun} ${taken.length === 1 ? 'object' : 'objects'}${size}.${remainderNote(remaining)}`
    return { selection: next, added: taken.length, remaining, note }
}

/** "Select safe": ticks the objects rated `safe` that can be selected. It adds to the selection and never unticks. */
export function selectSafe(view: CleanupInventoryView, selection: Selection): SmartSelection {
    const candidates = view.resources.filter((resource) => isTickable(resource, ['safe'], false))
    return tickCandidates(selection, candidates, 'safe')
}

/** "Select recommended": ticks the recommended objects, which are rated `safe` or `low`. It never unticks. */
export function selectRecommended(view: CleanupInventoryView, selection: Selection): SmartSelection {
    const candidates = view.resources.filter((resource) => isTickable(resource, ['safe', 'low'], true))
    return tickCandidates(selection, candidates, 'recommended')
}

/** The outcome of "Free up a target". `met` says whether the selection reaches the target. */
export type TargetPlan = SmartSelection & { met: boolean; targetBytes: number; selectedBytes: number }

function harderBytes(view: CleanupInventoryView, selection: Selection): { medium: number; high: number } {
    const sum = (level: CleanupRiskLevel) =>
        view.resources
            .filter((resource) => resource.selectable && !(resource.id in selection))
            .filter((resource) => assessmentOf(resource)?.level === level)
            .reduce((total, resource) => total + (resource.estimatedBytes ?? 0), 0)
    return { medium: sum('medium'), high: sum('high') }
}

function targetNote(
    view: CleanupInventoryView,
    plan: Pick<TargetPlan, 'selection' | 'met' | 'targetBytes' | 'selectedBytes' | 'remaining'>,
    remainingBytes: number,
): string {
    const { selection, met, targetBytes, selectedBytes: reached, remaining } = plan
    if (met)
        return `Selected objects free about ${formatBytes(reached)}, which meets the target of ${formatBytes(targetBytes)}.`
    const head = `The selection frees about ${formatBytes(reached)} of the ${formatBytes(targetBytes)} you asked for.`
    if (remaining > 0) {
        return `${head} The limit of ${CLEANUP_MAX_ITEMS_PER_JOB} items per job is reached. ${remaining} more safe or low risk objects (about ${formatBytes(remainingBytes)}) remain for a second run.`
    }
    const { medium, high } = harderBytes(view, selection)
    const needs = [
        medium > 0 ? `medium risk objects (up to ${formatBytes(medium)})` : null,
        high > 0 ? `high risk objects (up to ${formatBytes(high)})` : null,
    ].filter((part) => part !== null)
    const rest =
        needs.length > 0
            ? `The rest needs ${needs.join(' and ')}, which are never selected for you.`
            : 'No other object can be selected.'
    return `${head} Safe and low risk objects are used up. ${rest}`
}

/**
 * "Free up a target": ticks safe and low risk objects, the safest level first and the biggest objects first within
 * a level, until the selection frees the target. What is already selected counts towards the target and stays
 * selected. Objects without a size are skipped, medium, high and protected objects are never ticked.
 * @param view The inventory.
 * @param selection The objects ticked so far.
 * @param targetBytes The space the user wants to free.
 */
export function freeUpTarget(view: CleanupInventoryView, selection: Selection, targetBytes: number): TargetPlan {
    const candidates = view.resources
        .filter((resource) => isTickable(resource, ['safe', 'low'], true))
        .filter((resource) => !(resource.id in selection) && (resource.estimatedBytes ?? 0) > 0)
        .sort(byTickOrder)
    let next = selection
    let total = selectedBytes(view, selection)
    let used = 0
    for (const resource of candidates) {
        if (total >= targetBytes || Object.keys(next).length >= CLEANUP_MAX_ITEMS_PER_JOB) break
        next = ticked(next, resource)
        total += resource.estimatedBytes ?? 0
        used += 1
    }
    const left = candidates.slice(used)
    const met = total >= targetBytes
    const plan = { selection: next, met, targetBytes, selectedBytes: total, remaining: met ? 0 : left.length }
    const leftBytes = left.reduce((sum, resource) => sum + (resource.estimatedBytes ?? 0), 0)
    return { ...plan, added: used, note: targetNote(view, plan, leftBytes) }
}

/**
 * Reads the size a user typed, such as `10 GB`, `500mb` or `1.5`. A number without a unit is gigabytes. Units are
 * binary, like the sizes the wizard shows.
 * @param text What the user typed.
 * @returns The bytes, or `null` when the text is not a positive size.
 */
export function parseTargetBytes(text: string): number | null {
    const match = /^\s*(\d+(?:[.,]\d+)?)\s*([a-z]*)\s*$/i.exec(text)
    if (!match) return null
    const factor = BINARY_UNITS[(match[2] || 'g').toLowerCase()]
    if (factor === undefined) return null
    const bytes = Math.floor(Number(match[1].replace(',', '.')) * factor)
    return bytes > 0 && bytes <= MAX_TARGET_BYTES ? bytes : null
}

/** The assessment of an inventory object by id, or `null` when it is unknown or the inventory has none. */
export function assessmentById(view: CleanupInventoryView | undefined, id: string): CleanupAssessment | null {
    const resource = view?.resources.find((entry) => entry.id === id)
    return resource ? assessmentOf(resource) : null
}

/**
 * What an approval has to say about risk, from the items the dry run would remove and the inventory as it is
 * now. High risk and protected items must be acknowledged one by one, medium items get a summary line.
 * @param items The items the approval would remove.
 * @param view The inventory, or `undefined` while it is not read.
 * @returns `null` when no item is medium or high risk, or none is rated: the dialog stays as it is.
 */
export function approvalRisk(
    items: readonly CleanupJobItem[],
    view: CleanupInventoryView | undefined,
): ApprovalRisk | null {
    const high: RiskedItem[] = []
    let mediumCount = 0
    let mediumBytes = 0
    for (const item of items) {
        const assessment = assessmentById(view, item.id)
        if (!assessment) continue
        if (assessment.level === 'high' || assessment.level === 'protected') high.push({ item, assessment })
        else if (assessment.level === 'medium') {
            mediumCount += 1
            mediumBytes += item.estimatedBytes ?? 0
        }
    }
    return high.length === 0 && mediumCount === 0 ? null : { high, mediumCount, mediumBytes }
}

/** True when every high risk item of the approval has its checkbox ticked, or when there is none. */
export function isApprovalConfirmed(risk: ApprovalRisk | null, acknowledged: ReadonlySet<string>): boolean {
    return (risk?.high ?? []).every(({ item }) => acknowledged.has(item.id))
}

/** The reasons shown in the approval for one high risk item: the strongest first, with a count of the rest. */
export function approvalReasons(assessment: CleanupAssessment): string[] {
    const shown = assessment.reasons.slice(0, REASONS_IN_APPROVAL).map((reason) => reason.text)
    const more = assessment.reasons.length - shown.length
    return more > 0 ? [...shown, `and ${more} more ${more === 1 ? 'reason' : 'reasons'}`] : shown
}

/** The sentence of the checkbox the user ticks to approve one high risk item. */
export function acknowledgementText(name: string, assessment: CleanupAssessment): string {
    if (assessment.recoverability === 'irrecoverable') return `I know ${name} holds data that cannot be recovered.`
    if (assessment.disruption === 'breaksService') return `I know removing ${name} can break a running service.`
    if (assessment.disruption === 'breaksRollback') return `I know removing ${name} removes a rollback point.`
    return `I know removing ${name} is high risk.`
}

/** The line that says how many medium risk items an approval includes. */
export function mediumSummaryText(count: number, bytes: number): string {
    const noun = count === 1 ? 'item is' : 'items are'
    const size = bytes > 0 ? ` (about ${formatBytes(bytes)})` : ''
    return `${count} ${noun} medium risk${size}: they can be needed again or are only recovered with effort.`
}

const NATIVE_RISK_REASONS = 3
const NATIVE_RISK_TEXT = 200

/**
 * The risk of every rated item of an approval, in the words the desktop shell puts in its native confirmation.
 * The shell takes it as display data: it can only add warnings, so an item is never dropped or unconfirmed because
 * of it. A reason from a name keeps its label, as in the wizard.
 * @param items The items the approval would remove.
 * @param view The inventory as it is now, which holds the assessments.
 * @returns One entry per item that has an assessment, with its strongest reasons.
 */
export function nativeRisks(
    items: readonly CleanupJobItem[],
    view: CleanupInventoryView | undefined,
): LocalCleanupRisk[] {
    return items
        .flatMap((item) => {
            const resource = view?.resources.find((entry) => entry.id === item.id)
            const assessment = resource ? assessmentOf(resource) : null
            if (!resource || !assessment) return []
            const reasons = assessment.reasons.slice(0, NATIVE_RISK_REASONS).map((reason) => {
                const label = hintLabel(reason, resource.kind)
                const text = label ? `${label}: ${reason.text}` : reason.text
                return text.length > NATIVE_RISK_TEXT ? `${text.slice(0, NATIVE_RISK_TEXT - 1)}…` : text
            })
            return [{ id: item.id, level: assessment.level, reasons }]
        })
        .slice(0, CLEANUP_MAX_ITEMS_PER_JOB)
}

/** The heading of a group of dry run items. */
export function jobGroupLabel(key: JobItemGroup['key']): string {
    return key === 'unrated' ? 'Not rated' : LEVEL_LABELS[key]
}

/**
 * Splits the items of a dry run by level, the riskiest group first.
 * @param job The job.
 * @param view The inventory as it is now, which holds the assessments.
 * @returns The groups, or `null` when no item has an assessment and the job is shown as one list.
 */
export function groupJobItemsByRisk(job: CleanupJob, view: CleanupInventoryView | undefined): JobItemGroup[] | null {
    const levels = new Map(
        job.items.map((item) => [item.id, assessmentById(view, item.id)?.level ?? 'unrated'] as const),
    )
    if ([...levels.values()].every((level) => level === 'unrated')) return null
    return JOB_GROUP_ORDER.flatMap((key) => {
        const items = job.items.filter((item) => levels.get(item.id) === key)
        return items.length === 0 ? [] : [{ key, label: jobGroupLabel(key), items }]
    })
}
