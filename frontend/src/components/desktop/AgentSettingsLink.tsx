import Link from 'next/link'
import { agentSettingsHref, type AgentSettingsGroupId } from '@/lib/native/agent-settings'
import { desktopPlatform } from '@/lib/native/desktop'

/**
 * Jumps from a notice about a switched-off reading to the group of the agent settings that switches it on. It exists
 * only in the desktop app, whose shell provides the settings: the browser and a shell that predates them render
 * nothing, so the notice keeps telling how to edit the config file of the agent.
 * @param props.group Group of the settings to open.
 * @param props.label Words of the link.
 */
export function AgentSettingsLink({
    group,
    label = 'Enable in Settings',
}: {
    group: AgentSettingsGroupId
    label?: string
}) {
    if (desktopPlatform()?.agentSettings === undefined) return null
    return (
        <Link className='underline underline-offset-2' href={agentSettingsHref(group)} data-settings-group={group}>
            {label}
        </Link>
    )
}
