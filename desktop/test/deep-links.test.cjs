/* eslint-disable @typescript-eslint/no-require-imports -- Electron main process tests use CommonJS. */
const test = require('node:test')
const assert = require('node:assert/strict')
const { createDeepLinks } = require('../src/deep-links.cjs')

test('registered workspace and auth links queue before renderer startup and deliver after startup', () => {
    const sent = []
    let ready = false
    const links = createDeepLinks('nodestats', (url) => {
        if (ready) sent.push(url)
        return ready
    })
    const workspace = 'nodestats://workspace?node=this-machine&range=30m'
    const auth = 'nodestats://auth/callback?flow=fixture'
    for (const url of [workspace, auth]) assert.equal(links.receive(url), true)
    assert.equal(links.hasPending(), true)
    ready = true
    assert.deepEqual([links.next(), links.next(), links.next()], [workspace, auth, null])
    assert.equal(links.receive(workspace), true)
    assert.deepEqual(sent, [workspace])
    for (const invalid of [
        'https://workspace',
        'nodestats://workspace/other',
        'nodestats://a@workspace/',
        'nodestats://workspace:123',
        'nodestats://workspace/#fragment',
    ])
        assert.equal(links.receive(invalid), false)
    assert.equal(links.hasPending(), false)
})

test('comparison links are accepted only with known, single parameters and no extras', () => {
    const delivered = []
    const links = createDeepLinks('nodestats', (url) => delivered.push(url) > 0)
    const node = '00000000-0000-4000-8000-000000000001'
    const accepted = [
        'nodestats://compare',
        `nodestats://compare?t=${node}&from=2026-12-14T11:00:00.000Z&to=2026-12-14T12:00:00.000Z&ch=cpu&u=user-alice`,
        'nodestats://compare/?ch=memory',
    ]
    for (const url of accepted) assert.equal(links.receive(url), true, url)
    const refused = [
        'nodestats://compare?unknown=1',
        'nodestats://compare?t=a&t=b',
        'nodestats://compare?ch=cpu#fragment',
        'nodestats://compare/other',
        'nodestats://user@compare?ch=cpu',
        'nodestats://compare:99?ch=cpu',
        'nodestats://compared?ch=cpu',
        'otherscheme://compare?ch=cpu',
        `nodestats://compare?t=${'a'.repeat(2100)}`,
        `nodestats://compare?u=${'a'.repeat(9000)}`,
    ]
    for (const url of refused) assert.equal(links.receive(url), false, url.slice(0, 80))
    assert.deepEqual(delivered, accepted)
})

test('a comparison link received before startup is queued and delivered once', () => {
    let ready = false
    const links = createDeepLinks('nodestats', () => ready)
    const url = 'nodestats://compare?ch=network'
    assert.equal(links.receive(url), true)
    assert.equal(links.hasPending(), true)
    ready = true
    assert.deepEqual([links.next(), links.next()], [url, null])
})
