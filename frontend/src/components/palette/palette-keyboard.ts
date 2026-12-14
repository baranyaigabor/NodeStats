import type { PaletteEntry } from './palette-types'

/** Number of rows the Page Up and Page Down keys move. */
export const PAGE_STEP = 8

const MAC_PLATFORM = /mac|iphone|ipad|ipod/i
const SHORTCUT_KEY = 'k'

/** Subset of `KeyboardEvent` the shortcut detection reads. */
export interface ShortcutEventLike {
    readonly key: string
    readonly metaKey: boolean
    readonly ctrlKey: boolean
    readonly altKey: boolean
    readonly shiftKey: boolean
    readonly repeat: boolean
    readonly isComposing: boolean
}

/** Outcome of running an entry. */
export type ActivationResult =
    | { readonly status: 'ran' }
    | { readonly status: 'blocked'; readonly reason: string }
    | { readonly status: 'failed'; readonly error: unknown }

/**
 * Tells whether a platform string belongs to an Apple device, where the shortcut uses Command.
 * @param platform Value of `navigator.platform` or the user agent.
 * @returns `true` for macOS and iOS family platforms.
 */
export function isMacPlatform(platform: string): boolean {
    return MAC_PLATFORM.test(platform)
}

/**
 * Tells whether a key event is the palette shortcut: Command+K on macOS, Control+K elsewhere.
 * Shift and Alt variants, held keys and IME composition are ignored, and so is the foreign modifier,
 * because Control+K edits text on macOS and the Windows key is reserved by the system.
 * @param event Key event or an equivalent object.
 * @param mac Whether the platform is macOS.
 * @returns `true` when the event should toggle the palette.
 */
export function isPaletteShortcut(event: ShortcutEventLike, mac: boolean): boolean {
    if (event.repeat || event.isComposing || event.altKey || event.shiftKey) return false
    if (event.key.toLowerCase() !== SHORTCUT_KEY) return false
    return mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey
}

/**
 * Names the shortcut for the hint line of the palette.
 * @param mac Whether the platform is macOS.
 * @returns `⌘K` on macOS, `Ctrl+K` elsewhere.
 */
export function shortcutLabel(mac: boolean): string {
    return mac ? '⌘K' : 'Ctrl+K'
}

/**
 * Computes the highlighted row after a navigation key.
 * Arrow keys wrap around, Home and End jump to the ends, Page keys move by {@link PAGE_STEP} and stop at the ends.
 * @param key Value of `KeyboardEvent.key`.
 * @param current Currently highlighted row.
 * @param count Number of rows.
 * @returns New row, `-1` for an empty list, or `null` when the key is not a navigation key.
 */
export function nextActiveIndex(key: string, current: number, count: number): number | null {
    switch (key) {
        case 'ArrowDown':
            return count === 0 ? -1 : (current + 1) % count
        case 'ArrowUp':
            return count === 0 ? -1 : current <= 0 ? count - 1 : current - 1
        case 'Home':
            return count === 0 ? -1 : 0
        case 'End':
            return count - 1
        case 'PageDown':
            return count === 0 ? -1 : Math.min(count - 1, current + PAGE_STEP)
        case 'PageUp':
            return count === 0 ? -1 : Math.max(0, current - PAGE_STEP)
        default:
            return null
    }
}

/**
 * Runs an entry after checking its availability once more, so an entry that became unavailable while the
 * palette was open never starts its flow. A failing flow is reported instead of thrown.
 * @param entry Entry chosen by the user.
 * @returns `ran`, `blocked` with the reason, or `failed` with the error.
 */
export function activateEntry(entry: PaletteEntry): ActivationResult {
    const availability = entry.availability()
    if (!availability.enabled) return { status: 'blocked', reason: availability.reason }
    try {
        entry.run()
        return { status: 'ran' }
    } catch (error) {
        return { status: 'failed', error }
    }
}
