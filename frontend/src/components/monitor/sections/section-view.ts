/**
 * Host view keys of registered top level panels. A panel with the `view` placement gets its own tab in the host
 * navigation. The tab is addressed as `section:<panel id>` in the `view` parameter of the workspace address, so
 * a reload and a shared link open the same view.
 * @module
 */
import { hostViews, type HostView } from '../monitor-queries'
import { PANEL_ID_PATTERN, panelRegistry, type PanelRegistry } from './registry'

/** Prefix of the key of a registered view. */
export const SECTION_VIEW_PREFIX = 'section:'

/** Key of a registered view in the host view state and in the address. */
export type SectionViewKey = `${typeof SECTION_VIEW_PREFIX}${string}`

/**
 * Builds the key of the view of a panel.
 * @param panelId Id of the panel.
 */
export function sectionViewKey(panelId: string): SectionViewKey {
    return `${SECTION_VIEW_PREFIX}${panelId}`
}

/**
 * Reads the panel id out of a view key.
 * @param view Host view or any text from the address.
 * @returns The panel id, or `undefined` when the value is not the key of a registered view.
 */
export function sectionViewPanelId(view: string | null | undefined): string | undefined {
    if (!view?.startsWith(SECTION_VIEW_PREFIX)) return undefined
    const id = view.slice(SECTION_VIEW_PREFIX.length)
    return PANEL_ID_PATTERN.test(id) ? id : undefined
}

/**
 * Reads the requested host view from the address. An unknown view, and the view of a panel that is not
 * registered, fall back to the overview.
 * @param requested Value of the `view` parameter.
 * @param registry Registry that decides which view panels exist.
 */
export function resolveHostView(requested: string | null, registry: PanelRegistry = panelRegistry): HostView {
    const builtIn = hostViews.find((view) => view === requested)
    if (builtIn) return builtIn
    const panelId = sectionViewPanelId(requested)
    const panel = panelId === undefined ? undefined : registry.find(panelId)
    return panel?.placement === 'view' ? sectionViewKey(panel.id) : 'overview'
}
