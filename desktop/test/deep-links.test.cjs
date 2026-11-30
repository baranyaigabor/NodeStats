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
