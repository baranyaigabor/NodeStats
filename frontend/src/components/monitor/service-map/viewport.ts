/**
 * Pan and zoom of the service map in the coordinates of its viewBox. A viewport is a translation and a scale of the
 * layout, and every operation returns a new one that stays inside the allowed scale, so neither the wheel nor the
 * keyboard can lose the graph.
 * @module
 */

/** Translation and scale applied to the layout. */
export interface Viewport {
    readonly x: number
    readonly y: number
    readonly scale: number
}

/** A rectangle of the layout, in layout coordinates. */
export interface LayoutRect {
    readonly x: number
    readonly y: number
    readonly width: number
    readonly height: number
}

/** Size of the drawing area in viewBox units. */
export interface ViewSize {
    readonly width: number
    readonly height: number
}

/** A point in viewBox units. */
export interface ViewPoint {
    readonly x: number
    readonly y: number
}

/** Smallest and largest zoom. */
export const MIN_SCALE = 0.15
export const MAX_SCALE = 3

/** Smallest zoom at which the title of a node can still be read. A larger graph starts here and not smaller. */
export const MIN_READABLE_SCALE = 0.7

/** Factor of one zoom step of the keyboard and the buttons. */
export const ZOOM_STEP = 1.25

/** Distance in viewBox units of one keyboard pan step. */
export const PAN_STEP = 80

const FIT_MARGIN = 24
const MAX_FIT_SCALE = 1

/**
 * Keeps a scale in the allowed range.
 * @param scale Requested scale.
 */
export function clampScale(scale: number): number {
    return Math.min(MAX_SCALE, Math.max(MIN_SCALE, scale))
}

/**
 * Viewport that shows a whole layout centered, never larger than its natural size.
 * @param content Size of the layout.
 * @param view Size of the drawing area.
 */
export function fitViewport(content: ViewSize, view: ViewSize): Viewport {
    if (content.width <= 0 || content.height <= 0) return { x: 0, y: 0, scale: 1 }
    const fit = Math.min((view.width - 2 * FIT_MARGIN) / content.width, (view.height - 2 * FIT_MARGIN) / content.height)
    const scale = clampScale(Math.min(MAX_FIT_SCALE, fit))
    return {
        scale,
        x: (view.width - content.width * scale) / 2,
        y: (view.height - content.height * scale) / 2,
    }
}

/**
 * Viewport a graph starts in. A graph that fits at a readable size starts fitted. A larger one starts at the
 * readable size, centered on a node that is worth starting from, or on its top left corner when there is none, and
 * not shrunk into a strip whose titles cannot be read.
 * @param content Size of the layout.
 * @param view Size of the drawing area.
 * @param focus Rectangle to start on when the graph is too large to be fitted.
 */
export function initialViewport(content: ViewSize, view: ViewSize, focus?: LayoutRect): Viewport {
    const fitted = fitViewport(content, view)
    if (fitted.scale >= MIN_READABLE_SCALE) return fitted
    const readable: Viewport = { x: 0, y: 0, scale: MIN_READABLE_SCALE }
    if (focus !== undefined) return centerOn(readable, focus, view)
    return { ...readable, x: Math.max(FIT_MARGIN, (view.width - content.width * readable.scale) / 2), y: FIT_MARGIN }
}

/**
 * Zooms around a point so that the point stays under the pointer.
 * @param viewport Current viewport.
 * @param factor Multiplier of the scale.
 * @param focus Point that stays fixed, in viewBox units.
 */
export function zoomAt(viewport: Viewport, factor: number, focus: ViewPoint): Viewport {
    const scale = clampScale(viewport.scale * factor)
    const ratio = scale / viewport.scale
    return { scale, x: focus.x - (focus.x - viewport.x) * ratio, y: focus.y - (focus.y - viewport.y) * ratio }
}

/**
 * Moves the viewport.
 * @param viewport Current viewport.
 * @param dx Horizontal distance in viewBox units.
 * @param dy Vertical distance in viewBox units.
 */
export function panBy(viewport: Viewport, dx: number, dy: number): Viewport {
    return { ...viewport, x: viewport.x + dx, y: viewport.y + dy }
}

/**
 * Viewport that puts a rectangle of the layout in the middle of the drawing area at the current scale.
 * @param viewport Current viewport.
 * @param target The rectangle in layout coordinates.
 * @param view Size of the drawing area.
 */
export function centerOn(
    viewport: Viewport,
    target: { x: number; y: number; width: number; height: number },
    view: ViewSize,
): Viewport {
    return {
        ...viewport,
        x: view.width / 2 - (target.x + target.width / 2) * viewport.scale,
        y: view.height / 2 - (target.y + target.height / 2) * viewport.scale,
    }
}

/**
 * Viewport that shows a rectangle of the layout in the middle at a readable zoom, so a node found far away from
 * the current view can be read as soon as it is shown.
 * @param viewport Current viewport.
 * @param target The rectangle in layout coordinates.
 * @param view Size of the drawing area.
 */
export function revealViewport(viewport: Viewport, target: LayoutRect, view: ViewSize): Viewport {
    return centerOn({ ...viewport, scale: Math.max(viewport.scale, MIN_READABLE_SCALE) }, target, view)
}

/**
 * Whether a rectangle of the layout is fully inside the drawing area.
 * @param viewport Current viewport.
 * @param target The rectangle in layout coordinates.
 * @param view Size of the drawing area.
 */
export function isVisible(
    viewport: Viewport,
    target: { x: number; y: number; width: number; height: number },
    view: ViewSize,
): boolean {
    const left = target.x * viewport.scale + viewport.x
    const top = target.y * viewport.scale + viewport.y
    return (
        left >= 0 &&
        top >= 0 &&
        left + target.width * viewport.scale <= view.width &&
        top + target.height * viewport.scale <= view.height
    )
}
