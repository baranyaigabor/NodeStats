'use client'

import { useEffect, type ReactNode } from 'react'
import { agentSettingsAnchor, type AgentSettingsState } from '@/lib/native/agent-settings'
import { MegabytesRow, ReportRow, SecondsRow, ToggleRow, type SettingRowProps } from './AgentSettingRows'
import { UpsEditor } from './UpsEditor'
import { UptimeEditor } from './UptimeEditor'
import { SETTING_GROUPS, anchorOf, entryOf, errorsByKey, phaseMessage, type SettingGroup } from './agent-settings-model'
import { useAgentSettings, type AgentSettingsView } from './use-agent-settings'

function FieldRow(props: SettingRowProps & { group: SettingGroup }): ReactNode {
    const kind = props.entry.kind
    switch (kind) {
        case 'bool':
            return props.group.id === 'management' ? <ReportRow {...props} /> : <ToggleRow {...props} />
        case 'seconds':
            return <SecondsRow {...props} />
        case 'mb':
            return <MegabytesRow {...props} />
        case 'port':
        case 'text':
        case 'list':
            return null
        default: {
            const unreachable: never = kind
            return unreachable
        }
    }
}

function GroupBody({
    group,
    view,
    state,
}: {
    group: SettingGroup
    view: AgentSettingsView
    state: AgentSettingsState
}) {
    if (group.id === 'uptime') {
        return <UptimeEditor state={state} busy={view.busy} errors={view.errors} apply={view.apply} />
    }
    if (group.id === 'ups') {
        return <UpsEditor state={state} busy={view.busy} errors={view.errors} apply={view.apply} />
    }
    const reasons = errorsByKey(view.errors)
    return (
        <div className='grid gap-3'>
            {group.fields.map((field) => {
                const entry = entryOf(state, field.key)
                if (!entry) return null
                return (
                    <FieldRow
                        key={field.key}
                        group={group}
                        entry={entry}
                        field={field}
                        busy={view.busy}
                        errors={reasons.get(field.key) ?? []}
                        apply={view.apply}
                    />
                )
            })}
        </div>
    )
}

function GroupSection({
    group,
    view,
    state,
}: {
    group: SettingGroup
    view: AgentSettingsView
    state: AgentSettingsState
}) {
    const present = group.fields.some((field) => entryOf(state, field.key))
    if (!present) return null
    const heading = (
        <>
            <h4 className='text-sm font-medium'>{group.title}</h4>
            <p className='text-xs text-muted-foreground'>{group.summary}</p>
        </>
    )
    const body = <GroupBody group={group} view={view} state={state} />
    if (group.advanced) {
        return (
            <details id={agentSettingsAnchor(group.id)} className='rounded-md border border-border p-3'>
                <summary className='cursor-pointer text-sm font-medium'>{group.title} (advanced)</summary>
                <div className='mt-2 grid gap-3'>
                    <p className='text-xs text-muted-foreground'>{group.summary}</p>
                    {body}
                </div>
            </details>
        )
    }
    return (
        <section
            id={agentSettingsAnchor(group.id)}
            className='grid scroll-mt-4 gap-2 rounded-md border border-border p-3'
        >
            {heading}
            {body}
        </section>
    )
}

function Banner({ tone, children }: { tone: 'info' | 'warn'; children: ReactNode }) {
    return (
        <p
            className={tone === 'warn' ? 'text-xs text-amber-600 dark:text-amber-400' : 'text-xs text-muted-foreground'}
            role='status'
        >
            {children}
        </p>
    )
}

function StateBanners({ view, state }: { view: AgentSettingsView; state: AgentSettingsState }) {
    const overlay = state.files.overlay
    return (
        <>
            {view.phase && (
                <Banner tone={view.phase === 'unconfirmed' ? 'warn' : 'info'}>
                    <span data-phase={view.phase}>{phaseMessage(view.phase)}</span>
                </Banner>
            )}
            {view.notices.map((notice) => (
                <Banner key={notice} tone='warn'>
                    {notice}
                </Banner>
            ))}
            {view.failure && <Banner tone='warn'>{view.failure}</Banner>}
            {overlay.state === 'invalid' && (
                <Banner tone='warn'>
                    The settings file of this app is invalid and is ignored. The next change replaces it.
                </Banner>
            )}
            {state.policy.invalidReason && (
                <Banner tone='warn'>The agent is read-only: {state.policy.invalidReason}</Banner>
            )}
            {view.paired?.error && (
                <Banner tone='warn'>The collector of your account could not be updated: {view.paired.error}</Banner>
            )}
        </>
    )
}

/**
 * Renders the agent settings of a view: groups, limits and the source of every value as the collector reports them.
 * A key that `config.toml`, the environment or a command line switch pins is shown locked, and a stored change reads
 * as applying until the agent has taken it over.
 * @param props.view What `useAgentSettings` returns.
 */
export function AgentSettingsBody({ view }: { view: AgentSettingsView }) {
    if (view.status === 'unavailable') return null
    if (view.status === 'loading') return <p className='text-sm text-muted-foreground'>Loading agent settings</p>
    if (view.status === 'error' || !view.state) {
        return <p className='text-sm text-destructive'>{view.failure ?? 'The agent settings could not be read.'}</p>
    }
    const { state } = view
    return (
        <div id='agent-settings' className='grid gap-3 border-t border-border pt-4'>
            <h3 className='font-semibold'>Agent settings</h3>
            <p className='text-sm text-muted-foreground'>
                Readings and actions of the agent on this computer. They apply within seconds, with no restart.
            </p>
            <StateBanners view={view} state={state} />
            {SETTING_GROUPS.map((group) => (
                <GroupSection key={group.id} group={group} view={view} state={state} />
            ))}
        </div>
    )
}

/**
 * The agent settings of this machine, the keys that used to be edited by hand in `config.toml`. A deep link from a
 * notice scrolls to its group once the settings have loaded. It renders nothing in a desktop build that predates
 * the settings bridge.
 */
export function AgentSettings() {
    const view = useAgentSettings()
    const ready = view.status === 'ready'

    useEffect(() => {
        if (!ready) return
        const id = anchorOf(window.location.hash)
        if (id) document.getElementById(id)?.scrollIntoView({ block: 'start' })
    }, [ready])

    return <AgentSettingsBody view={view} />
}
