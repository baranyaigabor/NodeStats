import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'
import ts from 'typescript'

function likelyCause() {
    const exports = {}
    const source = readFileSync(new URL('../src/components/desktop/likely-cause.ts', import.meta.url), 'utf8')
    const { outputText } = ts.transpileModule(source, {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    })
    vm.runInNewContext(outputText, { exports })
    return exports
}

const api = likelyCause()

test('the switch defaults on for a new email channel and off for every other channel', () => {
    assert.equal(api.defaultIncludeLikelyCause('email'), true)
    for (const channel of ['discord', 'telegram', 'slack', 'ntfy', 'webhook'])
        assert.equal(api.defaultIncludeLikelyCause(channel), false, channel)
})

test('the privacy note says names are sent only while on and that process rules always name their process', () => {
    assert.match(api.likelyCausePrivacyNote, /Process and container names are sent only while this is on/)
    assert.match(api.likelyCausePrivacyNote, /Process alert rules always name the process they watch/)
    assert.doesNotMatch(api.likelyCausePrivacyNote, /caused by/i)
})
