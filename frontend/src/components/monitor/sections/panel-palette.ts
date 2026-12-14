/**
 * Palette entries that jump to the registered panels of the node on screen. A panel registers nothing itself:
 * the host builds one entry per panel it shows, from the declaration, so adding a panel adds its palette entry
 * with no extra line.
 * @module
 */
import { groupNames } from '../data'
import type { PaletteEntry, PaletteProvider } from '../../palette/palette-types'
import type { SectionPanelDefinition } from './section-types'

/** Badge of a panel entry. */
export const PANEL_ENTRY_BADGE = 'Panel'

/** A panel the viewer can jump to and the action that does it. */
export interface PanelJump {
    readonly definition: SectionPanelDefinition
    run(): void
}

/** Input of {@link buildPanelProvider}. */
export interface PanelProviderInput {
    readonly nodeId: string
    /** Name of the node, for the second line of every entry. */
    readonly nodeName?: string
    /** Account of the current session, or `null` when nobody is signed in. */
    readonly account: string | null
    readonly placement: SectionPanelDefinition['placement']
    readonly jumps: readonly PanelJump[]
}

/**
 * Builds the id of the element a panel is drawn in, so the palette can scroll to it.
 * @param nodeId Node the panel belongs to.
 * @param panelId Id of the panel.
 */
export function panelElementId(nodeId: string, panelId: string): string {
    return `section-panel-${nodeId}-${panelId}`
}

/**
 * Builds the entry that jumps to one panel.
 * @param jump Panel and the action that reveals it.
 * @param input Node and account the entry belongs to.
 */
export function panelEntry(
    { definition, run }: PanelJump,
    input: Pick<PanelProviderInput, 'nodeId' | 'nodeName'>,
): PaletteEntry {
    return {
        id: `panel:${input.nodeId}:${definition.id}`,
        kind: 'view',
        title: definition.title,
        subtitle: [input.nodeName, groupNames[definition.group]].filter(Boolean).join(' · '),
        badge: PANEL_ENTRY_BADGE,
        keywords: [
            definition.id.replace(/-/g, ' '),
            groupNames[definition.group],
            'panel',
            ...(definition.keywords ?? []),
        ],
        icon: 'node',
        availability: () => ({ enabled: true }),
        run,
    }
}

/**
 * Builds the provider of the panels one placement shows for one node.
 * @param input Node, account, placement and the panels.
 */
export function buildPanelProvider(input: PanelProviderInput): PaletteProvider {
    return {
        id: `section-panels:${input.nodeId}:${input.placement}`,
        account: input.account,
        entries: input.jumps.map((jump) => panelEntry(jump, input)),
    }
}
