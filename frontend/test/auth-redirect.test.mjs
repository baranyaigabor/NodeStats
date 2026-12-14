import test from 'node:test'
import assert from 'node:assert/strict'
import { loadTsModule } from './ts-graph.mjs'

const load = (platform) =>
    loadTsModule(new URL('../src/lib/auth-redirect.ts', import.meta.url), {
        './native/platform': platform,
    })
const web = load({ isDesktop: false, isNative: false })
const desktop = load({ isDesktop: true, isNative: true })
const compareLink = loadTsModule(new URL('../src/components/monitor/compare/compare-link.ts', import.meta.url))

const NODE = '00000000-0000-4000-8000-000000000001'
const redirect = (module, value) => module.postAuthPath(new URLSearchParams({ redirectTo: value }))

test('a comparison deep link survives the login redirect with its query', () => {
    const query = `t=${NODE}&from=2026-12-14T11%3A00%3A00.000Z&to=2026-12-14T12%3A00%3A00.000Z&ch=cpu.usage&u=user-1`
    assert.equal(redirect(web, `/compare?${query}`), `/compare?${query}`)
    assert.equal(redirect(web, '/compare'), '/compare')
    assert.equal(redirect(desktop, `/compare?${query}`), `/compare?${query}`)
})

test('the login address of a comparison returns to the same comparison', () => {
    const query = `t=${NODE}&ch=cpu.usage`
    const href = compareLink.compareLoginHref(query)
    const params = new URL(href, 'http://localhost').searchParams
    assert.equal(params.get('redirectTo'), `/compare?${query}`)
    assert.equal(web.postAuthPath(params), `/compare?${query}`)
    assert.equal(
        new URL(compareLink.compareLoginHref(''), 'http://localhost').searchParams.get('redirectTo'),
        '/compare',
    )
})

test('the fragment of a comparison link is dropped and the query is bounded', () => {
    assert.equal(redirect(web, '/compare?ch=cpu.usage#section'), '/compare?ch=cpu.usage')
    const longest = `/compare?q=${'a'.repeat(compareLink.COMPARE_MAX_QUERY_LENGTH - 3)}`
    assert.equal(redirect(web, longest), longest)
    assert.equal(redirect(web, `${longest}a`), web.workspacePath)
})

test('only the comparison page may carry a query, and no redirect leaves the origin', () => {
    const rejected = [
        '//evil.example/compare',
        '/\\evil.example/compare',
        'https://evil.example/compare',
        'javascript:alert(1)',
        '/compare/',
        '/compare/../user',
        '/compare%2f..',
        '/comparison?x=1',
        '/user?x=1',
        '/profile?x=1',
        'compare?x=1',
        '',
    ]
    for (const value of rejected) assert.equal(redirect(web, value), web.workspacePath, JSON.stringify(value))
})

test('an encoded dot segment is resolved before the check, so the result is always an allowed page', () => {
    assert.equal(redirect(web, '/%2e%2e/compare?ch=cpu.usage'), '/compare?ch=cpu.usage')
    assert.equal(redirect(web, '/%2e%2e/user'), web.workspacePath)
})

test('the fixed redirects and the native connect flow keep working', () => {
    for (const page of ['/profile', '/desktop', '/downloads', '/prometheus']) assert.equal(redirect(web, page), page)
    assert.equal(redirect(web, '/?connect=1'), web.workspacePath)
    assert.equal(redirect(desktop, '/?connect=1'), '/?connect=1')
    const flow = `/native/connect?flow=${'a'.repeat(64)}`
    assert.equal(redirect(web, flow), flow)
    assert.equal(web.postAuthPath(new URLSearchParams()), web.workspacePath)
})

test('a signed out visitor of a comparison is sent to the login page that returns to the same comparison', () => {
    const query = `?t=${NODE}&ch=cpu.usage`
    const params = new URL(web.loginPathFor('/compare', query), 'http://localhost').searchParams
    assert.equal(params.get('redirectTo'), `/compare${query}`)
    assert.equal(web.postAuthPath(params), `/compare${query}`)
    assert.equal(web.loginPathFor('/compare', ''), '/login?redirectTo=%2Fcompare')
})

test('every other page opens the plain login page', () => {
    for (const pathname of ['/user', '/user/abc', '/profile', '/compare/', '/downloads'])
        assert.equal(web.loginPathFor(pathname, '?x=1'), '/login', pathname)
})
