import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const frontendRoot = resolve(import.meta.dirname, '..')

test('proxy protects /user and account routes while leaving / public for the landing page', () => {
    const source = readFileSync(resolve(frontendRoot, 'src/proxy.ts'), 'utf8')
    assert.match(source, /'\/user'/)
    assert.match(source, /'\/user\/:path\*'/)
    assert.match(source, /'\/desktop'/)
    assert.match(source, /'\/downloads'/)
    assert.match(source, /'\/profile'/)
    assert.doesNotMatch(source, /matcher:\s*\[[^\]]*'\/'/)
})

test('auth-redirect routes web workspaces to /user/[id] and keeps native builds at /', () => {
    const source = readFileSync(resolve(frontendRoot, 'src/lib/auth-redirect.ts'), 'utf8')
    assert.match(source, /export const workspacePath = isNative \? '\/' : '\/user'/)
    assert.match(source, /return `\/user\/\$\{encodeURIComponent\(userId\)\}`/)
})

test('user workspace route verifies signed-in user id and root renders Landing on web', () => {
    const rootPage = readFileSync(resolve(frontendRoot, 'src/app/page.tsx'), 'utf8')
    const userWorkspace = readFileSync(resolve(frontendRoot, 'src/components/monitor/UserWorkspace.tsx'), 'utf8')
    const robots = readFileSync(resolve(frontendRoot, 'src/app/robots.ts'), 'utf8')
    assert.match(rootPage, /return <Landing \/>/)
    assert.match(rootPage, /if \(isNative\)/)
    assert.match(userWorkspace, /router\.replace\(workspaceHref\(ownId\)/)
    assert.match(robots, /disallow:\s*\['\/user', '\/user\/'\]/)
})

test('ambient telemetry background is mounted globally for web, desktop app, and tray panel', () => {
    const layout = readFileSync(resolve(frontendRoot, 'src/app/layout.tsx'), 'utf8')
    const globalError = readFileSync(resolve(frontendRoot, 'src/app/global-error.tsx'), 'utf8')
    const workspaceCss = readFileSync(resolve(frontendRoot, 'workspace.css'), 'utf8')
    const panelHtml = readFileSync(resolve(frontendRoot, 'public/desktop-panel/index.html'), 'utf8')
    const panelCss = readFileSync(resolve(frontendRoot, 'public/desktop-panel/panel.css'), 'utf8')
    assert.match(layout, /<AmbientBackdrop \/>/)
    assert.match(globalError, /<AmbientBackdrop \/>/)
    assert.match(workspaceCss, /\.app-ambient/)
    assert.match(panelHtml, /class="panel-ambient"/)
    assert.match(panelCss, /\.panel-ambient/)
})
