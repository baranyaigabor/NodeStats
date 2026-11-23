export function postAuthPath() {
    const path = new URLSearchParams(window.location.search).get('redirectTo')
    if (path === '/profile' || (path && /^\/native\/connect\?flow=[a-f0-9]{64}$/.test(path))) return path
    return '/'
}
export function authPagePath(page: 'login' | 'register') {
    const redirectTo = postAuthPath()
    return redirectTo === '/' ? `/${page}` : `/${page}?${new URLSearchParams({ redirectTo })}`
}
