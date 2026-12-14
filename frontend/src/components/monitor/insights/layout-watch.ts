/** Milliseconds after a jump during which content that finishes loading may still move the target. */
export const SETTLE_WINDOW_MS = 2000

const INTERACTION_EVENTS = ['wheel', 'touchstart', 'pointerdown', 'keydown'] as const

/**
 * Reports layout changes around an element and returns a function that stops reporting.
 */
export type LayoutWatcher = (element: HTMLElement, onChange: () => void) => () => void

/**
 * Reports every size change of an element and of its ancestors, which covers content above the element that
 * finishes loading and pushes it down. Watching ends after a settle window, as soon as the person interacts with
 * the page, or when the returned function is called, so a manual scroll is never overridden.
 * @param element Element whose position must stay put.
 * @param onChange Called when the layout around the element changes.
 * @returns Stops watching.
 */
export const watchLayout: LayoutWatcher = (element, onChange) => {
    let delivered = false
    let timer = 0
    const observer = new ResizeObserver(() => {
        if (delivered) onChange()
        delivered = true
    })
    const stop = () => {
        window.clearTimeout(timer)
        observer.disconnect()
        for (const type of INTERACTION_EVENTS) window.removeEventListener(type, stop)
    }
    for (let node: Element | null = element; node; node = node.parentElement) observer.observe(node)
    for (const type of INTERACTION_EVENTS) window.addEventListener(type, stop, { passive: true })
    timer = window.setTimeout(stop, SETTLE_WINDOW_MS)
    return stop
}
