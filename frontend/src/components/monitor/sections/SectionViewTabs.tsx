'use client'

import { LuLayoutPanelTop } from 'react-icons/lu'
import type { HostView } from '../monitor-queries'
import { panelAccess } from './panel-access'
import { panelRegistry, type PanelRegistry } from './registry'
import { sectionViewKey } from './section-view'
import type { SectionHostScope } from './SectionPanels'

/**
 * Tabs of the registered top level views, drawn inside the host navigation next to the built in views. It
 * renders nothing while no view is registered, so the navigation of today stays as it is.
 * @param props.view The selected host view.
 * @param props.local Whether the node is the local desktop machine, which has no section API.
 * @param props.capabilities Capability view of the node, to hide the views the host never offers.
 * @param props.onSelect Called with the key of the view the viewer picked.
 * @param props.registry Registry to read, the application registry by default.
 */
export default function SectionViewTabs({
    view,
    local,
    capabilities,
    onSelect,
    registry = panelRegistry,
}: Pick<SectionHostScope, 'local' | 'capabilities'> & {
    view: HostView
    onSelect: (view: HostView) => void
    registry?: PanelRegistry
}) {
    if (local) return null
    const tabs = registry
        .forPlacement('view')
        .filter((definition) => panelAccess(definition, capabilities).kind !== 'hidden')
    return tabs.map((definition) => {
        const key = sectionViewKey(definition.id)
        return (
            <button key={definition.id} type='button' aria-pressed={view === key} onClick={() => onSelect(key)}>
                <LuLayoutPanelTop aria-hidden='true' />
                {definition.title}
            </button>
        )
    })
}
