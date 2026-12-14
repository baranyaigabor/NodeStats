import { COMPARE_MAX_QUERY_LENGTH, COMPARE_PATH } from '@/components/monitor/compare/compare-link'
import { isDesktop, isNative } from './native/platform'

/** Native builds keep the workspace at the root; the web serves the landing page there. */
export const workspacePath = isNative ? '/' : '/user'
export function workspaceHref(userId?: string | null) {
    if (isNative || !userId) return workspacePath
    return `/user/${encodeURIComponent(userId)}`
}
export const connectNodePath = '/?connect=1'
export const connectNodeLoginPath = '/login?redirectTo=' + encodeURIComponent(connectNodePath)
const nativeConnectPath = /^\/native\/connect\?flow=[a-f0-9]{64}$/
const fixedRedirectPaths: readonly string[] = ['/profile', '/desktop', '/downloads', '/prometheus']
const queryRedirectPaths: readonly string[] = [COMPARE_PATH]
const redirectBase = 'http://redirect.invalid'

export function nativeAuthReturnPath(search: URLSearchParams) {
    const path = search.get('redirectTo')
    return path && nativeConnectPath.test(path) ? path : null
}

/**
 * Reads a redirect that may carry a query, for example the deep link of a comparison. Only same origin paths
 * of the allowed pages are accepted and the query is bounded; the fragment is dropped.
 * @param next Value of the `redirectTo` parameter.
 * @returns The path with its query, or `null` when the redirect is not allowed.
 */
export function queryRedirectPath(next: string | null) {
    if (!next?.startsWith('/') || next.startsWith('//') || next.includes('\\')) return null
    const target = new URL(next, redirectBase)
    const allowed = target.origin === redirectBase && queryRedirectPaths.includes(target.pathname)
    return allowed && target.search.length <= COMPARE_MAX_QUERY_LENGTH ? target.pathname + target.search : null
}

/**
 * Builds the login page address for a signed out visitor of a page. A comparison deep link keeps its query, so
 * the visitor returns to the same comparison after signing in; every other page opens the plain login page.
 * @param pathname Path of the page the visitor opened.
 * @param search Query string of that page, with its leading question mark or empty.
 */
export function loginPathFor(pathname: string, search: string) {
    const returnTo = queryRedirectPath(pathname + search)
    return returnTo === null ? '/login' : `/login?${new URLSearchParams({ redirectTo: returnTo })}`
}

export function postAuthPath(search = new URLSearchParams(window.location.search)) {
    const next = search.get('redirectTo')
    const nativePath = nativeAuthReturnPath(search)
    if (nativePath) return nativePath
    if (next && fixedRedirectPaths.includes(next)) return next
    const queryPath = queryRedirectPath(next)
    if (queryPath) return queryPath
    return isDesktop && next === connectNodePath ? next : workspacePath
}
export function authPagePath(page: 'login' | 'register') {
    const search = new URLSearchParams(window.location.search)
    const redirectTo = postAuthPath(search)
    if (redirectTo === workspacePath) return `/${page}`
    const next = new URLSearchParams({ redirectTo })
    if (nativeAuthReturnPath(search) && search.get('method') === 'email') next.set('method', 'email')
    return `/${page}?${next}`
}
