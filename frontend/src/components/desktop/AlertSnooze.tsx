'use client'

import { useState, type FormEvent } from 'react'
import type { LocalAlertMuteScope } from '@fullstack-starter/shared/workspace-panel'
import { Button } from '@/components/ui/button'
import { resolveRuleLabel } from '../monitor/insights/rule-labels'
import { useRuleLabels } from '../monitor/insights/use-rule-labels'
import { SNOOZE_RULE_LABELS, snoozeRows, type SnoozeNode } from './alert-routing'
import { SNOOZE_DURATIONS, useAlertSnoozes } from './alert-snooze'

const ALL_ALERTS = 'all'
const NODE_PREFIX = 'node:'
const RULE_PREFIX = 'rule:'
const selectClass = 'h-8 min-w-0 rounded-lg border border-input bg-transparent px-2.5'

function scopesFor(target: string, nodes: readonly SnoozeNode[]): LocalAlertMuteScope[] {
    if (target.startsWith(RULE_PREFIX)) return [{ kind: 'rule', rule: target.slice(RULE_PREFIX.length) }]
    if (target.startsWith(NODE_PREFIX)) {
        const node = nodes.find(({ id }) => id === target.slice(NODE_PREFIX.length))
        return node ? [node.id, ...(node.aliases ?? [])].map((nodeId) => ({ kind: 'node', nodeId })) : []
    }
    return [{ kind: 'account' }]
}

function untilText(mutedUntil: number) {
    return new Date(mutedUntil).toLocaleString()
}

/** Lists the active alert snoozes and lets the user snooze everything, one node or one rule for a chosen time. */
export function AlertSnooze({ user, nodes }: { user?: string; nodes: readonly SnoozeNode[] }) {
    const { entries, serverEvaluation, snooze, quickSnooze, resume } = useAlertSnoozes(user)
    const [target, setTarget] = useState(ALL_ALERTS)
    const [minutes, setMinutes] = useState<number>(SNOOZE_DURATIONS[1].minutes)
    const [busy, setBusy] = useState(false)
    const [error, setError] = useState('')
    const ruleLabels = useRuleLabels(nodes)
    const rows = snoozeRows(entries, nodes, (rule) => resolveRuleLabel(rule, ruleLabels))

    async function run(action: () => Promise<void>) {
        setBusy(true)
        setError('')
        try {
            await action()
        } catch (cause) {
            setError(cause instanceof Error ? cause.message : 'Could not update the snooze.')
        } finally {
            setBusy(false)
        }
    }

    function submit(event: FormEvent<HTMLFormElement>) {
        event.preventDefault()
        void run(() => snooze(scopesFor(target, nodes), minutes))
    }

    return (
        <section aria-labelledby='alert-snoozes' className='grid gap-3 border-t border-border pt-4'>
            <h2 id='alert-snoozes' className='font-semibold'>
                Snoozes
            </h2>
            <p className='text-sm text-muted-foreground'>
                A snooze pauses notifications for everything, one node or one rule until it ends. Incidents stay
                recorded in the inbox.
                {serverEvaluation && ' Snoozes are also applied to alerts evaluated by the server.'}
            </p>
            {rows.length > 0 && (
                <ul className='divide-y divide-border rounded-md border border-border'>
                    {rows.map((row) => (
                        <li key={row.key} className='flex flex-wrap items-center justify-between gap-2 px-3 py-2'>
                            <span className='min-w-0 text-sm'>
                                <span className='font-medium wrap-anywhere'>{row.label}</span>
                                <span className='text-muted-foreground'>
                                    {' · until '}
                                    <time dateTime={new Date(row.mutedUntil).toISOString()}>
                                        {untilText(row.mutedUntil)}
                                    </time>
                                </span>
                            </span>
                            <Button
                                size='sm'
                                type='button'
                                variant='ghost'
                                disabled={busy}
                                aria-label={`Resume alerts for ${row.label}`}
                                onClick={() => void run(() => resume(row.entries))}
                            >
                                Resume
                            </Button>
                        </li>
                    ))}
                </ul>
            )}
            <form className='flex flex-wrap items-end gap-2' onSubmit={submit}>
                <label className='grid min-w-0 gap-1 text-sm'>
                    Snooze
                    <select
                        className={selectClass}
                        value={target}
                        disabled={busy}
                        onChange={(event) => setTarget(event.target.value)}
                    >
                        <option value={ALL_ALERTS}>All alerts</option>
                        <optgroup label='Rules'>
                            {Object.entries(SNOOZE_RULE_LABELS).map(([rule, label]) => (
                                <option key={rule} value={RULE_PREFIX + rule}>
                                    {label}
                                </option>
                            ))}
                            {[...ruleLabels].map(([rule, label]) => (
                                <option key={rule} value={RULE_PREFIX + rule}>
                                    {label}
                                </option>
                            ))}
                        </optgroup>
                        {nodes.length > 0 && (
                            <optgroup label='Nodes'>
                                {nodes.map(({ id, name }) => (
                                    <option key={id} value={NODE_PREFIX + id}>
                                        {name}
                                    </option>
                                ))}
                            </optgroup>
                        )}
                    </select>
                </label>
                <label className='grid gap-1 text-sm'>
                    For
                    <select
                        className={selectClass}
                        value={minutes}
                        disabled={busy}
                        onChange={(event) => setMinutes(Number(event.target.value))}
                    >
                        {SNOOZE_DURATIONS.map(({ label, minutes: value }) => (
                            <option key={value} value={value}>
                                {label}
                            </option>
                        ))}
                    </select>
                </label>
                <Button size='sm' type='submit' variant='outline' disabled={busy}>
                    Snooze
                </Button>
                <Button
                    size='sm'
                    type='button'
                    variant='ghost'
                    disabled={busy}
                    onClick={() => void run(() => quickSnooze([{ kind: 'account' }]))}
                >
                    Snooze all for 1 hour
                </Button>
            </form>
            {error && (
                <p role='alert' className='text-sm text-destructive'>
                    {error}
                </p>
            )}
        </section>
    )
}
