/* eslint-disable @typescript-eslint/no-require-imports -- Electron Builder loads the package check as CommonJS. */
const assert = require('node:assert/strict')
const { readFileSync } = require('node:fs')
const { createRequire } = require('node:module')
const { normalize, resolve } = require('node:path')

// Resolve Electron Builder's own ASAR dependency under pnpm's isolated layout.
const builderRequire = createRequire(require.resolve('electron-builder/package.json'))
const packagerRequire = createRequire(builderRequire.resolve('app-builder-lib/package.json'))
const { extractFile } = packagerRequire('@electron/asar')
const configPath = resolve(__dirname, '.generated/config.json')

function checkAuthPackage(archive, expected = JSON.parse(readFileSync(configPath, 'utf8'))) {
    const read = (file) => extractFile(archive, normalize(file)).toString('utf8')
    const config = JSON.parse(read('.generated/config.json'))
    const manifest = JSON.parse(read('renderer/native-manifest.json'))
    for (const field of ['appId', 'apiUrl', 'webUrl', 'scheme']) {
        assert.equal(config[field], expected[field], `Packaged desktop ${field} differs from the build settings`)
        assert.equal(manifest[field], config[field], `Packaged renderer and Electron ${field} differ`)
    }
    for (const field of ['bundleId', 'appVersion'])
        assert.equal(config[field], expected[field], `Packaged desktop ${field} differs from the build settings`)

    const emailBridge = read('src/email-sign-in.cjs')
    for (const path of ['native-auth/oauth/poll', 'auth/sign-in/email', 'auth/two-factor/verify-otp'])
        assert.ok(emailBridge.includes(path), `Packaged desktop sign-in bridge is missing ${path}`)
    for (const file of ['src/main.cjs', 'src/preload.cjs'])
        assert.ok(read(file).includes('native:email-sign-in'), `${file} is missing the desktop sign-in bridge`)

    for (const page of ['login', 'register']) {
        const html = read(`renderer/${page}/index.html`)
        const scripts = [...html.matchAll(/<script\b[^>]*\bsrc="(\/_next\/static\/[^"]+\.js)"/g)]
        const code = scripts.map(([, path]) => read(`renderer${path}`)).join('\n')
        assert.ok(code.includes('/api/native-auth/oauth/'), `Packaged /${page} cannot start desktop OAuth`)
        assert.ok(code.includes('oauthCode'), `Packaged /${page} cannot return to the desktop email-code screen`)
    }
}

module.exports = { checkAuthPackage }

if (require.main === module) {
    const [archive, settings] = process.argv.slice(2)
    if (!archive) throw new Error('Use node desktop/check-auth-package.cjs <app.asar> [expected config.json]')
    checkAuthPackage(resolve(archive), settings ? JSON.parse(readFileSync(settings, 'utf8')) : undefined)
    console.log('Packaged desktop sign-in and build identity verified.')
}
