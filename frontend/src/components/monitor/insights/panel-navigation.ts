/** Milliseconds to wait for a panel that loads its code lazily before giving up on the scroll. */
export const MAX_SCROLL_WAIT_MS = 5000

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
 * and the panel may load its code lazily, so the frame is looked up on the next animation frames for a bounded time.
 * @param title Title of the panel.
 * @param root Document or subtree to search.
 * @param now Clock in milliseconds, replaceable in tests.
 * @returns Cancels the pending lookup.
 */
export function scrollToPanel(
    title: string,
    root: ParentNode = document,
    now: () => number = () => performance.now(),
): () => void {
    const startedAt = now()
    let handle = 0
    const look = () => {
        const element = findPanelElement(root, title)
        if (element) {
            element.scrollIntoView({ block: 'start', behavior: 'smooth' })
            return
        }
        if (now() - startedAt < MAX_SCROLL_WAIT_MS) handle = requestAnimationFrame(look)
    }
    handle = requestAnimationFrame(look)
    return () => cancelAnimationFrame(handle)
}
