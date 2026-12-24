'use client'

import { useEffect, useMemo, useState } from 'react'
import { PROCESS_RULE_MAX_RULES, type ProcessRule } from '@fullstack-starter/shared'
import { Button } from '@/components/ui/button'
import { useSession } from '@/lib/use-session'
import { processRuleLabel, type NodeNames } from '../insights/rule-labels'
import { ProcessRuleEditor, type ProcessRuleNode } from './ProcessRuleEditor'
import { readProcessRules, removeProcessRule, setProcessRuleEnabled } from './process-rule-client'
import { draftForNewRule, draftFromRule, type ProcessRuleDraft } from './process-rule-model'

interface Editing {
    readonly rule: ProcessRule | null
    readonly draft: ProcessRuleDraft
}

function messageOf(error: unknown, fallback: string): string {
    return error instanceof Error && error.message ? error.message : fallback
}

function withSaved(rules: readonly ProcessRule[], saved: ProcessRule): ProcessRule[] {
    return rules.some((rule) => rule.id === saved.id)
        ? rules.map((rule) => (rule.id === saved.id ? saved : rule))
        : [...rules, saved]
}

/**
 * Lists the process alert rules of the signed-in account and lets the user create, change, switch and delete them. The
 * server evaluates the rules, so the section is only shown to a signed-in account.
 * @param props.nodes Nodes the rules can be placed on.
 */
export function ProcessAlertRules({ nodes }: { nodes: readonly ProcessRuleNode[] }) {
    const user = useSession().data?.user.id
    const [rules, setRules] = useState<ProcessRule[] | null>(null)
    const [loadError, setLoadError] = useState('')
    const [editing, setEditing] = useState<Editing | null>(null)
    const [pendingDelete, setPendingDelete] = useState<string | null>(null)
    const [busyId, setBusyId] = useState<string | null>(null)
    const [actionError, setActionError] = useState('')
    const nodeNames = useMemo<NodeNames>(() => new Map(nodes.map((node) => [node.id, node.name])), [nodes])

    useEffect(() => {
        if (!user) return
        const controller = new AbortController()
        readProcessRules(controller.signal).then(
            (loaded) => {
                setRules(loaded)
                setLoadError('')
            },
            (error: unknown) => {
                if (!controller.signal.aborted)
                    setLoadError(messageOf(error, 'Process alert rules could not be loaded.'))
            },
        )
        return () => controller.abort()
    }, [user])

    if (!user) return null

    async function toggle(rule: ProcessRule) {
        setBusyId(rule.id)
        setActionError('')
        try {
            const updated = await setProcessRuleEnabled(rule.id, !rule.enabled)
            setRules((prev) => (prev ? withSaved(prev, updated) : prev))
        } catch (error) {
            setActionError(messageOf(error, 'The rule could not be changed.'))
        } finally {
            setBusyId(null)
        }
    }

    async function remove(id: string) {
        setBusyId(id)
        setActionError('')
        try {
            await removeProcessRule(id)
            setRules((prev) => (prev ? prev.filter((rule) => rule.id !== id) : prev))
            setPendingDelete(null)
        } catch (error) {
            setActionError(messageOf(error, 'The rule could not be deleted.'))
        } finally {
            setBusyId(null)
        }
    }

    const canCreate = rules !== null && rules.length < PROCESS_RULE_MAX_RULES && nodes.length > 0

    return (
        <section aria-labelledby='process-alert-rules' className='grid gap-3 border-t border-border pt-4'>
            <h2 id='process-alert-rules' className='font-semibold'>
                Process alerts
            </h2>
            <p className='text-sm text-muted-foreground'>
                Alerts when one named process on one node stops running, uses too much CPU or memory, or starts again
                too often. The NodeStats server checks these rules. They only notify; they never stop or restart a
                process.
            </p>

            {loadError && (
                <p role='alert' className='text-sm text-destructive'>
                    {loadError}
                </p>
            )}
            {rules === null && !loadError && (
                <p role='status' className='text-sm text-muted-foreground'>
                    Loading rules…
                </p>
            )}
            {rules?.length === 0 && <p className='text-sm text-muted-foreground'>No process alert rules yet.</p>}

            {rules && rules.length > 0 && (
                <ul className='grid gap-2'>
                    {rules.map((rule) => (
                        <li
                            key={rule.id}
                            className='flex flex-wrap items-center justify-between gap-3 rounded-md border border-border p-3'
                        >
                            <div className='min-w-0'>
                                <div className='break-words text-sm'>{processRuleLabel(rule, nodeNames)}</div>
                                <div className='text-xs text-muted-foreground'>
                                    {rule.enabled ? 'On' : 'Off'} ·{' '}
                                    {rule.seenAt
                                        ? `Last seen ${new Date(rule.seenAt).toLocaleString()}`
                                        : 'Not seen on the node yet'}
                                </div>
                            </div>
                            <div className='flex flex-wrap items-center gap-2'>
                                <label className='flex items-center gap-2 text-sm'>
                                    <input
                                        className='accent-primary'
                                        type='checkbox'
                                        checked={rule.enabled}
                                        disabled={busyId === rule.id}
                                        aria-label={`Enabled: ${processRuleLabel(rule, nodeNames)}`}
                                        onChange={() => void toggle(rule)}
                                    />
                                    Enabled
                                </label>
                                <Button
                                    type='button'
                                    variant='outline'
                                    size='sm'
                                    disabled={busyId === rule.id || editing !== null}
                                    onClick={() => setEditing({ rule, draft: draftFromRule(rule) })}
                                >
                                    Edit
                                </Button>
                                {pendingDelete === rule.id ? (
                                    <>
                                        <Button
                                            type='button'
                                            variant='outline'
                                            size='sm'
                                            disabled={busyId === rule.id}
                                            onClick={() => void remove(rule.id)}
                                        >
                                            Confirm delete
                                        </Button>
                                        <Button
                                            type='button'
                                            variant='outline'
                                            size='sm'
                                            onClick={() => setPendingDelete(null)}
                                        >
                                            Keep
                                        </Button>
                                    </>
                                ) : (
                                    <Button
                                        type='button'
                                        variant='outline'
                                        size='sm'
                                        disabled={busyId === rule.id || editing !== null}
                                        onClick={() => setPendingDelete(rule.id)}
                                    >
                                        Delete
                                    </Button>
                                )}
                            </div>
                        </li>
                    ))}
                </ul>
            )}

            {actionError && (
                <p role='alert' className='text-sm text-destructive'>
                    {actionError}
                </p>
            )}

            {editing ? (
                <ProcessRuleEditor
                    key={editing.rule?.id ?? 'new'}
                    nodes={nodes}
                    rule={editing.rule}
                    initial={editing.draft}
                    onSaved={(saved) => {
                        setRules((prev) => withSaved(prev ?? [], saved))
                        setEditing(null)
                    }}
                    onCancel={() => setEditing(null)}
                />
            ) : (
                <div>
                    <Button
                        type='button'
                        variant='outline'
                        disabled={!canCreate}
                        title={nodes.length === 0 ? 'Add a node first.' : undefined}
                        onClick={() =>
                            setEditing({ rule: null, draft: draftForNewRule({ nodeId: nodes[0]?.id ?? '', name: '' }) })
                        }
                    >
                        New process alert
                    </Button>
                    {rules !== null && rules.length >= PROCESS_RULE_MAX_RULES && (
                        <p className='mt-2 text-xs text-muted-foreground'>
                            An account can keep at most {PROCESS_RULE_MAX_RULES} process alert rules.
                        </p>
                    )}
                </div>
            )}
        </section>
    )
}
