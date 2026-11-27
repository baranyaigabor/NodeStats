import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

function readFrontendFile(relativePath) {
    return readFileSync(new URL(`../${relativePath}`, import.meta.url), 'utf8')
}

test('web and desktop styles never render orange focus outlines or rings', () => {
    const workspaceCss = readFrontendFile('workspace.css')
    const globalsCss = readFrontendFile('globals.css')
    const panelCss = readFrontendFile('public/desktop-panel/panel.css')
    const buttonTsx = readFrontendFile('src/components/ui/button.tsx')
    const inputTsx = readFrontendFile('src/components/ui/input.tsx')

    assert.doesNotMatch(workspaceCss, /--ring\s*:\s*#(ff783d|f27a44)/i)
    assert.match(workspaceCss, /--ring\s*:\s*#6e7075\s*;/)
    assert.match(workspaceCss, /^:focus,\s*\r?\n:focus-visible\s*\{\s*\r?\n\s*outline:\s*none;\s*\r?\n\}/m)

    for (const [name, css] of [
        ['workspace.css', workspaceCss],
        ['public/desktop-panel/panel.css', panelCss],
    ]) {
        assert.doesNotMatch(
            css,
            /outline\s*:[^;\n]*(var\(--(ring|primary)|#(ff783d|f27a44))/i,
            `${name} must not define an orange outline`,
        )
    }

    assert.match(
        panelCss,
        /\.quick-view\s+:focus,\s*\r?\n\.quick-view\s+:focus-visible\s*\{\s*\r?\n\s*outline:\s*none;\s*\r?\n\}/,
    )
    assert.doesNotMatch(globalsCss, /\boutline-ring\b/)

    for (const [name, source] of [
        ['button.tsx', buttonTsx],
        ['input.tsx', inputTsx],
    ]) {
        assert.doesNotMatch(
            source,
            /\bfocus-visible:(ring|border)-ring\b/,
            `${name} must not apply focus-visible ring tokens`,
        )
    }
})
