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

export function nativeAuthReturnPath(search: URLSearchParams) {
    const path = search.get('redirectTo')
    return path && nativeConnectPath.test(path) ? path : null
}

export function postAuthPath(search = new URLSearchParams(window.location.search)) {
    const next = search.get('redirectTo')
    const nativePath = nativeAuthReturnPath(search)
    if (nativePath) return nativePath
    if (next === '/profile' || next === '/desktop' || next === '/downloads' || next === '/prometheus') return next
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
