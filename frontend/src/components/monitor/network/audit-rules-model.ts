/**
 * View model of the failed authentication burst rules: the form draft and its validation, which rules cover a node,
 * the wording of what a rule counts, and whether the server can evaluate a node at all. The functions are pure.
 * @module
 */
import {
    AUDIT_BURST_DEFAULT_KINDS,
    AUDIT_BURST_DEFAULT_THRESHOLD,
    AUDIT_BURST_DEFAULT_WINDOW_MINUTES,
    AUDIT_BURST_MAX_THRESHOLD,
    AUDIT_BURST_MAX_WINDOW_MINUTES,
    AUDIT_BURST_MIN_THRESHOLD,
    AUDIT_BURST_MIN_WINDOW_MINUTES,
    AUDIT_MAX_RULES,
    AuditRuleInputSchema,
    type AlertNoDataBehavior,
    type AuditBurstKind,
    type AuditEventService,
    type AuditRule,
    type AuditRuleInput,
} from '@fullstack-starter/shared'
import { kindView, type CounterSource } from './audit-model'

/** Which nodes a rule covers, seen from the node whose panel is open. */
export type RuleScope = 'node' | 'all'

/** The form state of a rule. The numbers stay text until the draft is checked, so a half typed value is kept. */
export interface AuditRuleDraft {
    readonly threshold: string
    readonly windowMinutes: string
    readonly kinds: readonly AuditBurstKind[]
    readonly services: readonly AuditEventService[]
    readonly scope: RuleScope
    readonly noData: AlertNoDataBehavior
    readonly enabled: boolean
}

/** The result of checking a draft: the input the server accepts, or the sentence that says what to fix. */
export type DraftResult =
    { readonly ok: true; readonly input: AuditRuleInput } | { readonly ok: false; readonly message: string }

/**
 * The draft of a new rule: the defaults of the contract, covering this node only.
 */
export function newRuleDraft(): AuditRuleDraft {
    return {
        threshold: String(AUDIT_BURST_DEFAULT_THRESHOLD),
        windowMinutes: String(AUDIT_BURST_DEFAULT_WINDOW_MINUTES),
        kinds: [...AUDIT_BURST_DEFAULT_KINDS],
        services: [],
        scope: 'node',
        noData: 'keep',
        enabled: true,
    }
}

/**
 * The draft that edits an existing rule.
 * @param rule Rule to edit.
 */
export function draftFromRule(rule: AuditRule): AuditRuleDraft {
    return {
        threshold: String(rule.threshold),
        windowMinutes: String(rule.windowMinutes),
        kinds: rule.kinds,
        services: rule.services,
        scope: rule.nodeId === null ? 'all' : 'node',
        noData: rule.noData,
        enabled: rule.enabled,
    }
}

function rangeMessage(label: string, min: number, max: number): string {
    return `${label} must be a whole number from ${min} to ${max}.`
}

function wholeNumberInRange(text: string, min: number, max: number): number | undefined {
    const trimmed = text.trim()
    if (!/^\d+$/.test(trimmed)) return undefined
    const value = Number(trimmed)
    return value >= min && value <= max ? value : undefined
}

/**
 * Checks a draft against the contract and builds the input of the server.
 * @param draft Form state.
 * @param nodeId Node whose panel is open, used when the rule covers this node only.
 */
export function draftToInput(draft: AuditRuleDraft, nodeId: string): DraftResult {
    const threshold = wholeNumberInRange(draft.threshold, AUDIT_BURST_MIN_THRESHOLD, AUDIT_BURST_MAX_THRESHOLD)
    if (threshold === undefined) {
        return {
            ok: false,
            message: rangeMessage('Threshold', AUDIT_BURST_MIN_THRESHOLD, AUDIT_BURST_MAX_THRESHOLD),
        }
    }
    const windowMinutes = wholeNumberInRange(
        draft.windowMinutes,
        AUDIT_BURST_MIN_WINDOW_MINUTES,
        AUDIT_BURST_MAX_WINDOW_MINUTES,
    )
    if (windowMinutes === undefined) {
        return {
            ok: false,
            message: rangeMessage('Window', AUDIT_BURST_MIN_WINDOW_MINUTES, AUDIT_BURST_MAX_WINDOW_MINUTES),
        }
    }
    if (draft.kinds.length === 0) return { ok: false, message: 'Pick at least one kind of event to count.' }
    const parsed = AuditRuleInputSchema.safeParse({
        threshold,
        windowMinutes,
        kinds: draft.kinds,
        services: draft.services,
        nodeId: draft.scope === 'node' ? nodeId : null,
        noData: draft.noData,
        enabled: draft.enabled,
    })
    return parsed.success
        ? { ok: true, input: parsed.data }
        : { ok: false, message: 'The rule does not match what the server accepts.' }
}

/**
 * The input that stores a rule as it is, the base of a change that touches one field.
 * @param rule Stored rule.
 */
export function ruleToInput(rule: AuditRule): AuditRuleInput {
    return {
        threshold: rule.threshold,
        windowMinutes: rule.windowMinutes,
        kinds: rule.kinds,
        services: rule.services,
        nodeId: rule.nodeId,
        noData: rule.noData,
        enabled: rule.enabled,
    }
}

/**
 * Adds a value to a list that holds it once, or removes it when it is there.
 * @param values Current values.
 * @param value Value to switch.
 */
export function toggleValue<Value>(values: readonly Value[], value: Value): Value[] {
    return values.includes(value) ? values.filter((entry) => entry !== value) : [...values, value]
}

/**
 * The rules that apply to a node: those for every node and those for this node.
 * @param rules Rules of the account.
 * @param nodeId Node whose panel is open.
 */
export function rulesForNode(rules: readonly AuditRule[], nodeId: string): AuditRule[] {
    return rules.filter((rule) => rule.nodeId === null || rule.nodeId === nodeId)
}

/**
 * Number of rules that cover only other nodes and so are not listed on this panel.
 * @param rules Rules of the account.
 * @param nodeId Node whose panel is open.
 */
export function otherNodeRuleCount(rules: readonly AuditRule[], nodeId: string): number {
    return rules.length - rulesForNode(rules, nodeId).length
}

/**
 * Tells whether the account has no room for another rule.
 * @param rules Rules of the account.
 */
export function ruleLimitReached(rules: readonly AuditRule[]): boolean {
    return rules.length >= AUDIT_MAX_RULES
}

/**
 * The kinds a rule counts in words, for example `Login failed, Invalid user`.
 * @param kinds Kinds of the rule.
 */
export function kindsText(kinds: readonly string[]): string {
    return kinds.map((kind) => kindView(kind).label).join(', ')
}

/** What an evaluation of a node is held back by. */
export interface EvaluationNote {
    readonly title: string
    readonly detail: string
}

/**
 * Says why the server cannot evaluate the rules of a node, or nothing when it can. A node whose events are not `ok`
 * or whose coverage is `none` is unknown to the server, never quiet: a rule neither fires nor resolves for it.
 * @param source Status and reason of the latest delivery of the node.
 * @param coverage Coverage the agent reports.
 */
export function evaluationNote(source: CounterSource, coverage: string | undefined): EvaluationNote | undefined {
    if (coverage === 'none') {
        return {
            title: 'Rules cannot be evaluated for this node',
            detail: 'The agent can read no event source on this host, so a rule treats the node as unknown and follows its no-data setting.',
        }
    }
    if (source.status !== 'ok') {
        return {
            title: 'Rules are not evaluated while the source is not ok',
            detail: `The login events of this node are ${source.status}, so a rule treats the node as unknown and follows its no-data setting.`,
        }
    }
    return undefined
}
