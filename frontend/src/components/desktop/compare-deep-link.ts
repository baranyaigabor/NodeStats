import { compareHref, decodeCompareQuery } from '@/components/monitor/compare/compare-link'

const COMPARE_LINK_HOST = 'compare'
const MAX_LINK_LENGTH = 8192

/** Outcome of reading an application link that may open a comparison. */
export type DesktopCompareLink =
    { readonly ok: true; readonly path: string } | { readonly ok: false; readonly error: string }

/**
 * Reads an application link such as `nodestats://compare?t=…&from=…&to=…&ch=cpu&u=<account>` and builds the path of
 * the comparison page that restores it.
 *
 * The link is decoded with the same strict reader the page uses, so the selection, the fixed window and the channel
 * are validated before navigation, and the canonical query is rebuilt from the decoded state instead of forwarding
 * the received text. The account travels in the `u` parameter. The page compares it with the signed in account when
 * it opens and loads nothing for a different one.
 *
 * @param value Application link as delivered by the desktop shell.
 * @param scheme Application link scheme of the build, such as `nodestats`.
 * @param now Current time in epoch milliseconds, used to reject windows that end in the future.
 * @returns `null` when the link is not a comparison link, the page path when it is valid, or an error message when
 * it is a comparison link that cannot be opened.
 */
export function desktopComparePath(value: string, scheme: string | undefined, now: number): DesktopCompareLink | null {
    if (!scheme || value.length > MAX_LINK_LENGTH) return null
    let url: URL
    try {
        url = new URL(value)
    } catch {
        return null
    }
    if (url.protocol !== `${scheme}:` || url.host !== COMPARE_LINK_HOST) return null
    if (url.username || url.password || url.hash || !['', '/'].includes(url.pathname)) {
        return { ok: false, error: 'The comparison link is not valid.' }
    }
    const decoded = decodeCompareQuery(url.searchParams, now)
    return decoded.ok ? { ok: true, path: compareHref(decoded.state) } : { ok: false, error: decoded.error }
}
