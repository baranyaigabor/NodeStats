/** Frames to wait for a panel that loads its code lazily before giving up on the scroll. */
export const MAX_SCROLL_FRAMES = 60

const PANEL_SELECTOR = 'section.section-panel'

/**
 * Finds the frame of a registered panel by its title, which is its accessible name.
 * @param root Document or subtree to search.
 * @param title Title of the panel.
 */
export function findPanelElement(root: ParentNode, title: string): HTMLElement | undefined {
    const frames = Array.from(root.querySelectorAll<HTMLElement>(PANEL_SELECTOR))
    return frames.find((frame) => frame.getAttribute('aria-label') === title)
}

/**
 * Scrolls the frame of a panel into view once it is rendered. The view that holds the panel may still be switching
 * when this is called, so the frame is looked up on the next animation frames, a bounded number of times.
 * @param title Title of the panel.
 * @param root Document or subtree to search.
 * @returns Cancels the pending lookup.
 */
export function scrollToPanel(title: string, root: ParentNode = document): () => void {
    let frame = 0
    let handle = 0
    const look = () => {
        const element = findPanelElement(root, title)
        if (element) {
            element.scrollIntoView({ block: 'start', behavior: 'smooth' })
            return
        }
        frame += 1
        if (frame < MAX_SCROLL_FRAMES) handle = requestAnimationFrame(look)
    }
    handle = requestAnimationFrame(look)
    return () => cancelAnimationFrame(handle)
}
