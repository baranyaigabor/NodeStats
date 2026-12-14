'use client'

import { useId, useState, type ReactNode } from 'react'
import type { AuditRule, AuditRuleInput } from '@fullstack-starter/shared'
import { Button } from '@/components/ui/button'
import { NO_DATA_OPTIONS } from '../anomaly/NoDataSelect'
import { InsightNotice, InsightPill } from '../insights/InsightParts'
import { auditRuleLabel } from '../insights/rule-labels'
import { useNodeResource } from '../insights/use-node-resource'
import { SERVER_REQUIRED_DETAIL } from '../sections/section-status-model'
import AuditRuleForm from './AuditRuleForm'
import { createAuditRule, deleteAuditRule, readAuditRules, updateAuditRule } from './audit-client'
import type { CounterSource } from './audit-model'
import {
    draftFromRule,
    evaluationNote,
    kindsText,
    newRuleDraft,
    otherNodeRuleCount,
    ruleLimitReached,
    ruleToInput,
    rulesForNode,
} from './audit-rules-model'

type Mode =
    { readonly kind: 'closed' } | { readonly kind: 'create' } | { readonly kind: 'edit'; readonly rule: AuditRule }

const CLOSED: Mode = { kind: 'closed' }

function failureMessage(error: unknown): string {
    return error instanceof Error ? error.message : 'The change could not be saved.'
}

function noDataText(rule: AuditRule): string {
    return NO_DATA_OPTIONS.find((option) => option.value === rule.noData)?.label ?? rule.noData
}

function RuleRow({
    rule,
    nodeId,
    busy,
    confirming,
    onToggle,
    onEdit,
    onAskDelete,
    onCancelDelete,
    onDelete,
}: {
    rule: AuditRule
    nodeId: string
    busy: boolean
    confirming: boolean
    onToggle: () => void
    onEdit: () => void
    onAskDelete: () => void
    onCancelDelete: () => void
    onDelete: () => void
}) {
    const label = auditRuleLabel(rule, new Map([[nodeId, 'this node']]))
    return (
        <li data-enabled={rule.enabled ? 'true' : 'false'}>
            <span className='audit-rule-text'>
                <b>{label}</b>
                <small>
                    Counts {kindsText(rule.kinds)}. When the events are unknown: {noDataText(rule)}.
                </small>
            </span>
            <span className='audit-rule-actions'>
                <InsightPill tone={rule.enabled ? 'ok' : 'muted'}>{rule.enabled ? 'Enabled' : 'Disabled'}</InsightPill>
                {confirming ? (
                    <>
                        <button type='button' className='insight-link' disabled={busy} onClick={onDelete}>
                            Confirm delete
                        </button>
                        <button type='button' className='insight-link' disabled={busy} onClick={onCancelDelete}>
                            Keep rule
                        </button>
                    </>
                ) : (
                    <>
                        <button type='button' className='insight-link' disabled={busy} onClick={onToggle}>
                            {rule.enabled ? 'Disable' : 'Enable'}
                        </button>
                        <button type='button' className='insight-link' disabled={busy} onClick={onEdit}>
                            Edit
                        </button>
                        <button type='button' className='insight-link' disabled={busy} onClick={onAskDelete}>
                            Delete
                        </button>
                    </>
                )}
            </span>
        </li>
    )
}

function RuleList({
    rules,
    nodeId,
    busy,
    onChange,
    onEdit,
}: {
    rules: readonly AuditRule[]
    nodeId: string
    busy: boolean
    onChange: (action: () => Promise<unknown>) => void
    onEdit: (rule: AuditRule) => void
}) {
    const [deleting, setDeleting] = useState<string>()
    return (
        <ul className='audit-rule-list' aria-label='Failed login rules'>
            {rules.map((rule) => (
                <RuleRow
                    key={rule.id}
                    rule={rule}
                    nodeId={nodeId}
                    busy={busy}
                    confirming={deleting === rule.id}
                    onToggle={() =>
                        onChange(() => updateAuditRule(rule.id, { ...ruleToInput(rule), enabled: !rule.enabled }))
                    }
                    onEdit={() => onEdit(rule)}
                    onAskDelete={() => setDeleting(rule.id)}
                    onCancelDelete={() => setDeleting(undefined)}
                    onDelete={() => {
                        setDeleting(undefined)
                        onChange(() => deleteAuditRule(rule.id))
                    }}
                />
            ))}
        </ul>
    )
}

function Rules({
    reload,
    rules,
    nodeId,
    source,
    coverage,
}: {
    reload: () => void
    rules: readonly AuditRule[]
    nodeId: string
    source: CounterSource
    coverage: string | undefined
}) {
    const [mode, setMode] = useState<Mode>(CLOSED)
    const [busy, setBusy] = useState(false)
    const [error, setError] = useState<string>()
    const covering = rulesForNode(rules, nodeId)
    const elsewhere = otherNodeRuleCount(rules, nodeId)
    const full = ruleLimitReached(rules)
    const note = evaluationNote(source, coverage)
    const change = async (action: () => Promise<unknown>) => {
        setBusy(true)
        setError(undefined)
        try {
            await action()
            reload()
        } catch (failure) {
            setError(failureMessage(failure))
        } finally {
            setBusy(false)
        }
    }
    const save = (input: AuditRuleInput) => {
        const target = mode.kind === 'edit' ? mode.rule.id : undefined
        const request = target === undefined ? createAuditRule(input) : updateAuditRule(target, input)
        return request.then(() => {
            setMode(CLOSED)
            reload()
        })
    }
    return (
        <>
            {note && (
                <InsightNotice tone='info' title={note.title}>
                    {note.detail}
                </InsightNotice>
            )}
            {covering.length === 0 && mode.kind === 'closed' && (
                <p className='insight-muted'>No failed login rule covers this node.</p>
            )}
            {covering.length > 0 && (
                <RuleList
                    rules={covering}
                    nodeId={nodeId}
                    busy={busy}
                    onChange={change}
                    onEdit={(rule) => setMode({ kind: 'edit', rule })}
                />
            )}
            {elsewhere > 0 && (
                <span className='insight-count'>
                    {elsewhere} more {elsewhere === 1 ? 'rule covers' : 'rules cover'} other nodes only
                </span>
            )}
            {error && (
                <p role='alert' className='audit-rule-error'>
                    {error}
                </p>
            )}
            {mode.kind === 'create' && (
                <AuditRuleForm
                    initial={newRuleDraft()}
                    nodeId={nodeId}
                    title='New failed login rule'
                    submitLabel='Create rule'
                    onSave={save}
                    onCancel={() => setMode(CLOSED)}
                />
            )}
            {mode.kind === 'edit' && (
                <AuditRuleForm
                    key={mode.rule.id}
                    initial={draftFromRule(mode.rule)}
                    nodeId={nodeId}
                    title='Edit failed login rule'
                    submitLabel='Save rule'
                    onSave={save}
                    onCancel={() => setMode(CLOSED)}
                />
            )}
            {mode.kind === 'closed' && (
                <div className='audit-rule-actions'>
                    <Button
                        type='button'
                        size='sm'
                        variant='outline'
                        disabled={busy || full}
                        onClick={() => setMode({ kind: 'create' })}
                    >
                        Add failed login rule
                    </Button>
                    {full && <span className='insight-count'>The account keeps at most 50 rules.</span>}
                </div>
            )}
        </>
    )
}

function RulesFrame({ children }: { children: ReactNode }) {
    return (
        <div className='audit-rules'>
            <h3 className='insight-subtitle'>Failed login alert rules</h3>
            <p className='insight-muted'>
                A rule fires once the failed events of a node reach the threshold inside the window. Each node is its
                own incident.
            </p>
            {children}
        </div>
    )
}

function RulesNeedServer() {
    const explanationId = useId()
    return (
        <>
            <p id={explanationId} className='insight-muted'>
                {SERVER_REQUIRED_DETAIL}
            </p>
            <div className='audit-rule-actions'>
                <Button type='button' size='sm' variant='outline' disabled aria-describedby={explanationId}>
                    Add failed login rule
                </Button>
            </div>
        </>
    )
}

function ServerRules({
    nodeId,
    source,
    coverage,
    active,
}: {
    nodeId: string
    source: CounterSource
    coverage: string | undefined
    active: boolean
}) {
    const resource = useNodeResource(['audit-rules'], (signal) => readAuditRules(signal), { enabled: active })
    return (
        <>
            {resource.status === 'loading' && (
                <p className='insight-muted' role='status'>
                    Loading the rules…
                </p>
            )}
            {resource.status === 'error' && (
                <InsightNotice tone='warn' title='The rules could not be read'>
                    {resource.error}
                </InsightNotice>
            )}
            {resource.value !== undefined && (
                <Rules
                    reload={resource.reload}
                    rules={resource.value}
                    nodeId={nodeId}
                    source={source}
                    coverage={coverage}
                />
            )}
        </>
    )
}

/**
 * The failed authentication burst rules that cover a node: what each one counts, whether it is enabled, and the
 * controls to add, change, switch off and delete them. The rules belong to the account, so a rule that covers other
 * nodes only is counted but not listed. A node whose events the server cannot trust says so, because the rule then
 * treats the node as unknown instead of quiet. The local desktop machine is not a node of a server, so there the
 * block is disabled, says what it requires and reads nothing.
 * @param props.nodeId Node whose panel is open.
 * @param props.source Status and reason of the latest delivery of the node.
 * @param props.coverage Coverage the agent reports.
 * @param props.active Whether the workspace is visible, the rules are read only then.
 * @param props.local Whether the node is the local desktop machine.
 */
export default function AuditRulesBlock({
    nodeId,
    source,
    coverage,
    active,
    local,
}: {
    nodeId: string
    source: CounterSource
    coverage: string | undefined
    active: boolean
    local: boolean
}) {
    return (
        <RulesFrame>
            {local ? (
                <RulesNeedServer />
            ) : (
                <ServerRules nodeId={nodeId} source={source} coverage={coverage} active={active} />
            )}
        </RulesFrame>
    )
}
