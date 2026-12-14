import { watchLayout, type LayoutWatcher } from './layout-watch'

/** Milliseconds to wait for a panel that loads its code lazily before giving up on the scroll. */
export const MAX_SCROLL_WAIT_MS = 5000

const PANEL_SELECTOR = 'section.section-panel'
const SCROLL_OPTIONS: ScrollIntoViewOptions = { block: 'start', behavior: 'smooth' }

/** The parts of the browser the scroll depends on, replaceable in tests. */
export interface PanelScrollEnvironment {
    readonly root: ParentNode
    readonly now: () => number
    readonly watch: LayoutWatcher
}

function browserEnvironment(): PanelScrollEnvironment {
    return { root: document, now: () => performance.now(), watch: watchLayout }
}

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
 * Panels above it that finish loading afterwards push it out of view again, so the scroll is repeated while the
 * layout settles, until the person scrolls or types.
 * @param title Title of the panel.
 * @param environment Document, clock and layout watcher, the browser ones by default.
 * @returns Cancels the pending lookup and the settling.
 */
export function scrollToPanel(title: string, environment: PanelScrollEnvironment = browserEnvironment()): () => void {
    const startedAt = environment.now()
    let handle = 0
    let stopWatching = () => {}
    const look = () => {
        const element = findPanelElement(environment.root, title)
        if (element) {
            element.scrollIntoView(SCROLL_OPTIONS)
            stopWatching = environment.watch(element, () => element.scrollIntoView(SCROLL_OPTIONS))
            return
        }
        if (environment.now() - startedAt < MAX_SCROLL_WAIT_MS) handle = requestAnimationFrame(look)
    }
    handle = requestAnimationFrame(look)
    return () => {
        cancelAnimationFrame(handle)
        stopWatching()
    }
}
