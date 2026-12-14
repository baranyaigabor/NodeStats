const screenMargin = 8
const menuBarGap = 4
const minimumTaskbarThickness = 8
const edges = ['bottom', 'top', 'left', 'right']

/**
 * @typedef {{ x: number, y: number, width: number, height: number }} Rect
 * @typedef {'bottom' | 'top' | 'left' | 'right'} Edge
 * @typedef {{ bounds: Rect, workArea: Rect }} DisplayArea
 */

/**
 * Tells whether a rectangle reported by `tray.getBounds()` or a click event describes a real icon.
 * Windows reports an empty rectangle for icons in the overflow flyout, and Linux has no bounds at all.
 *
 * @param {Rect | null | undefined} rect Candidate anchor.
 * @returns {boolean} `true` when the rectangle has a positive area.
 */
function isUsableAnchor(rect) {
    return Boolean(rect) && rect.width > 0 && rect.height > 0
}

/**
 * Finds the side of the display that the taskbar, dock or top bar occupies by comparing the full display bounds
 * with the work area. The thickest reserved band wins.
 *
 * @param {Rect} bounds Full display bounds in DIPs.
 * @param {Rect} workArea Display work area in DIPs.
 * @returns {Edge | null} The reserved edge, or `null` when the bar is hidden or absent.
 */
function detectTaskbarEdge(bounds, workArea) {
    const insets = {
        left: workArea.x - bounds.x,
        top: workArea.y - bounds.y,
        right: bounds.x + bounds.width - (workArea.x + workArea.width),
        bottom: bounds.y + bounds.height - (workArea.y + workArea.height),
    }
    let found = null
    for (const edge of edges) {
        if (insets[edge] >= minimumTaskbarThickness && (found === null || insets[edge] > insets[found])) found = edge
    }
    return found
}

/**
 * Finds the display edge closest to the anchor center. Used when the taskbar auto-hides.
 *
 * @param {Rect} anchor Anchor rectangle.
 * @param {Rect} bounds Full display bounds.
 * @returns {Edge} The nearest edge. Ties resolve to the bottom edge first.
 */
function nearestEdge(anchor, bounds) {
    const centerX = anchor.x + anchor.width / 2
    const centerY = anchor.y + anchor.height / 2
    const distances = {
        bottom: bounds.y + bounds.height - centerY,
        top: centerY - bounds.y,
        left: centerX - bounds.x,
        right: bounds.x + bounds.width - centerX,
    }
    return edges.reduce((best, edge) => (distances[edge] < distances[best] ? edge : best), 'bottom')
}

/**
 * Keeps a span of `length` inside `[min, max]` and as close to `wanted` as possible.
 *
 * @param {number} wanted Preferred start of the span.
 * @param {number} length Length of the span.
 * @param {number} min Lower limit.
 * @param {number} max Upper limit.
 * @returns {number} The clamped start.
 */
function clampSpan(wanted, length, min, max) {
    return Math.max(min, Math.min(max - length, wanted))
}

/**
 * Computes the panel size that fits inside a work area.
 *
 * @param {{ width: number, height: number }} desired Preferred size.
 * @param {Rect} area Work area.
 * @returns {{ width: number, height: number }} The size after fitting.
 */
function fitSize(desired, area) {
    return {
        width: Math.min(desired.width, Math.max(1, area.width - screenMargin * 2)),
        height: Math.min(desired.height, Math.max(1, area.height - screenMargin * 2)),
    }
}

/**
 * Places the panel below a macOS menu bar item, matching the native popover behavior.
 *
 * @param {Rect | null} anchor Menu bar item bounds.
 * @param {Rect} area Work area.
 * @param {{ width: number, height: number }} size Fitted panel size.
 * @returns {Rect} Panel bounds.
 */
function menuBarBounds(anchor, area, size) {
    const centerX = anchor ? anchor.x + anchor.width / 2 : area.x + area.width / 2
    const top = anchor ? anchor.y + anchor.height + menuBarGap : area.y + (area.height - size.height) / 2
    return {
        ...size,
        x: Math.round(
            clampSpan(centerX - size.width / 2, size.width, area.x + screenMargin, area.x + area.width - screenMargin),
        ),
        y: Math.round(clampSpan(top, size.height, area.y, area.y + area.height - screenMargin)),
    }
}

/**
 * Places the panel against the taskbar edge, aligned with the tray icon along that edge.
 *
 * @param {Edge} edge Edge the taskbar sits on.
 * @param {Rect | null} anchor Tray icon bounds or a cursor point, when known.
 * @param {Rect} area Work area, which already excludes the taskbar.
 * @param {{ width: number, height: number }} size Fitted panel size.
 * @returns {Rect} Panel bounds.
 */
function taskbarBounds(edge, anchor, area, size) {
    const right = area.x + area.width
    const bottom = area.y + area.height
    const horizontal = edge === 'bottom' || edge === 'top'
    const wantedX = anchor ? anchor.x + anchor.width / 2 - size.width / 2 : right - size.width - screenMargin
    const wantedY = anchor ? anchor.y + anchor.height / 2 - size.height / 2 : bottom - size.height - screenMargin
    const x = horizontal ? wantedX : edge === 'left' ? area.x + screenMargin : right - size.width - screenMargin
    const y = horizontal ? (edge === 'top' ? area.y + screenMargin : bottom - size.height - screenMargin) : wantedY
    return {
        ...size,
        x: Math.round(clampSpan(x, size.width, area.x + screenMargin, right - screenMargin)),
        y: Math.round(clampSpan(y, size.height, area.y + screenMargin, bottom - screenMargin)),
    }
}

/**
 * Computes where the quick panel opens.
 *
 * macOS keeps the native popover placement below the menu bar item. Windows and Linux dock the panel to the
 * taskbar edge found from the display work area, falling back to the edge nearest to the anchor when the bar
 * auto-hides, and to the lower right corner when no anchor is known.
 *
 * @param {{
 *   platform: string,
 *   anchor: Rect | null,
 *   display: DisplayArea,
 *   desired: { width: number, height: number },
 * }} input Platform, tray icon bounds or cursor point, the display that holds the anchor, and the wanted size.
 * @returns {Rect} Panel bounds in DIPs.
 */
function computePanelBounds({ platform, anchor, display, desired }) {
    const usable = isUsableAnchor(anchor) ? anchor : null
    const size = fitSize(desired, display.workArea)
    if (platform === 'darwin') return menuBarBounds(usable, display.workArea, size)
    const edge =
        detectTaskbarEdge(display.bounds, display.workArea) ?? (usable ? nearestEdge(usable, display.bounds) : 'bottom')
    return taskbarBounds(edge, usable, display.workArea, size)
}

/**
 * Picks the display that holds the anchor, or the display under the cursor when there is no usable anchor.
 *
 * @param {{
 *   getDisplayMatching(rect: Rect): DisplayArea,
 *   getDisplayNearestPoint(point: { x: number, y: number }): DisplayArea,
 *   getCursorScreenPoint(): { x: number, y: number },
 * }} screen Electron `screen` module.
 * @param {Rect | null} anchor Tray icon bounds, when known.
 * @returns {DisplayArea} The display to place the panel on.
 */
function pickDisplay(screen, anchor) {
    return isUsableAnchor(anchor)
        ? screen.getDisplayMatching(anchor)
        : screen.getDisplayNearestPoint(screen.getCursorScreenPoint())
}

module.exports = { computePanelBounds, detectTaskbarEdge, isUsableAnchor, nearestEdge, pickDisplay }
