import { desktopPlatform } from '@/lib/native/desktop'
import type { LocalAgent } from '../insights/opt-in'

/**
 * Describes the agent behind a panel for the explanation of a missing section.
 * @param local Whether the panel shows the local desktop machine.
 * @returns The local agent with the platform of the desktop shell, or `undefined` for a node of a server.
 */
export function localAgentOf(local: boolean | undefined): LocalAgent | undefined {
    return local ? { platform: desktopPlatform()?.platform } : undefined
}
