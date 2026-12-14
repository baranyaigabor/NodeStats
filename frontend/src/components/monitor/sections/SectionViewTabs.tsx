'use client'

import { LuLayoutPanelTop } from 'react-icons/lu'
import type { HostView } from '../monitor-queries'
import { panelAccess } from './panel-access'
import { panelRegistry, type PanelRegistry } from './registry'
import { sectionViewKey } from './section-view'
import { usePanelPalette } from './use-panel-palette'
import type { SectionHostScope } from './SectionPanels'

/**
 * Tabs of the registered top level views, drawn inside the host navigation next to the built in views. It
 * renders nothing while no view is registered, so the navigation of today stays as it is.
 * @param props.view The selected host view.
 * @param props.nodeId Node the tabs belong to.
 * @param props.nodeName Name of the node, for the palette entries of the views.
 * @param props.capabilities Capability view of the node, to hide the views the host never offers.
 * @param props.onSelect Called with the key of the view the viewer picked.
 * @param props.registry Registry to read, the application registry by default.
 */
export default function SectionViewTabs({
    view,
    nodeId,
    nodeName,
    capabilities,
    onSelect,
    registry = panelRegistry,
}: Pick<SectionHostScope, 'nodeId' | 'nodeName' | 'capabilities'> & {
    view: HostView
    onSelect: (view: HostView) => void
    registry?: PanelRegistry
}) {
    const tabs = registry
        .forPlacement('view')
        .filter((definition) => panelAccess(definition, capabilities).kind !== 'hidden')
    usePanelPalette({
        nodeId,
        nodeName,
        placement: 'view',
        registry,
        panelIds: tabs.map(({ id }) => id),
        reveal: ({ id }) => onSelect(sectionViewKey(id)),
    })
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
