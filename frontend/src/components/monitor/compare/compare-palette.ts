/**
 * Command palette entries of the comparison page. They are registered while the page is open, so the palette
 * offers sharing and exporting exactly where they apply.
 * @module
 */
import type { PaletteAvailability, PaletteEntry, PaletteProvider } from '@/components/palette/palette-types'

/** Identifier of the provider. Registering it again replaces the previous snapshot. */
export const COMPARE_PALETTE_PROVIDER_ID = 'compare'

const ENABLED: PaletteAvailability = { enabled: true }
const NEEDS_SELECTION: PaletteAvailability = {
    enabled: false,
    code: 'unsupported',
    reason: 'Select at least one node or workload first.',
}

/** What the page lets the palette do. */
export interface ComparePaletteSource {
    readonly account: string
    readonly hasTargets: boolean
    readonly copyLink: () => void
    readonly exportSnapshot: () => void
}

/**
 * Builds the provider of the comparison page.
 * @param source Account, selection state and the page actions.
 */
export function buildComparePaletteProvider(source: ComparePaletteSource): PaletteProvider {
    const availability = () => (source.hasTargets ? ENABLED : NEEDS_SELECTION)
    const entries: PaletteEntry[] = [
        {
            id: 'action:compare:copy-link',
            kind: 'action',
            title: 'Copy comparison link',
            subtitle: 'Compare',
            keywords: ['share', 'url', 'deep link', 'permalink'],
            icon: 'link',
            availability,
            run: source.copyLink,
        },
        {
            id: 'action:compare:export-snapshot',
            kind: 'action',
            title: 'Export snapshot',
            subtitle: 'Compare · ZIP with manifest, metrics and logs',
            keywords: ['incident', 'zip', 'manifest', 'download', 'report', 'evidence'],
            icon: 'download',
            availability,
            run: source.exportSnapshot,
        },
    ]
    return { id: COMPARE_PALETTE_PROVIDER_ID, account: source.account, entries }
}
