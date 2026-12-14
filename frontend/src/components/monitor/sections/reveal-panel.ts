import { panelElementId } from './panel-palette'

/**
 * Brings a panel of the host overview into view and moves the keyboard focus to it. The scroll is instant for
 * a viewer who asked for reduced motion.
 * @param nodeId Node the panel belongs to.
 * @param panelId Id of the panel.
 */
export function revealPanel(nodeId: string, panelId: string): void {
    const element = document.getElementById(panelElementId(nodeId, panelId))
    if (element === null) return
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches
    element.scrollIntoView({ behavior: reduced ? 'auto' : 'smooth', block: 'start' })
    element.focus({ preventScroll: true })
}
