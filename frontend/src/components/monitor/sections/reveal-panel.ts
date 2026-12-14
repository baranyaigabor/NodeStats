import { panelElementId } from './panel-palette'

function bringIntoView(element: HTMLElement): void {
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches
    element.scrollIntoView({ behavior: reduced ? 'auto' : 'smooth', block: 'start' })
    element.focus({ preventScroll: true })
}

/**
 * Brings a panel of the host overview into view and moves the keyboard focus to it. The scroll is instant for
 * a viewer who asked for reduced motion. The work waits one task, so a dialog that started the jump, such as
 * the command palette, has released the focus by then and cannot take it back.
 * @param nodeId Node the panel belongs to.
 * @param panelId Id of the panel.
 */
export function revealPanel(nodeId: string, panelId: string): void {
    window.setTimeout(() => {
        const element = document.getElementById(panelElementId(nodeId, panelId))
        if (element !== null) bringIntoView(element)
    }, 0)
}
