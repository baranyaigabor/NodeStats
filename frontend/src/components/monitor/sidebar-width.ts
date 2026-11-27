export const SIDEBAR_STORAGE_KEY = 'nodestats:sidebar-width'
export const SIDEBAR_MIN_WIDTH = 200
export const SIDEBAR_MAX_WIDTH = 480
export const SIDEBAR_DEFAULT_WIDTH = 248
export const SIDEBAR_MAIN_MIN_WIDTH = 320

export function clampSidebarWidth(width: number, viewportWidth?: number): number {
    const viewportCap =
        typeof viewportWidth === 'number' && Number.isFinite(viewportWidth) && viewportWidth > 0
            ? Math.max(
                  SIDEBAR_MIN_WIDTH,
                  Math.min(SIDEBAR_MAX_WIDTH, Math.floor(viewportWidth - SIDEBAR_MAIN_MIN_WIDTH)),
              )
            : SIDEBAR_MAX_WIDTH
    if (!Number.isFinite(width)) return SIDEBAR_MIN_WIDTH
    return Math.round(Math.min(viewportCap, Math.max(SIDEBAR_MIN_WIDTH, width)))
}

export function readSavedSidebarWidth(viewportWidth?: number): number | null {
    try {
        const raw = window.localStorage.getItem(SIDEBAR_STORAGE_KEY)
        if (!raw) return null
        const parsed = Number(raw)
        return Number.isFinite(parsed) ? clampSidebarWidth(parsed, viewportWidth) : null
    } catch {
        return null
    }
}

export function writeSavedSidebarWidth(width: number | null): void {
    try {
        if (width == null) {
            window.localStorage.removeItem(SIDEBAR_STORAGE_KEY)
        } else {
            window.localStorage.setItem(SIDEBAR_STORAGE_KEY, String(width))
        }
    } catch {
        // Ignore storage quota or privacy-mode failures.
    }
}
