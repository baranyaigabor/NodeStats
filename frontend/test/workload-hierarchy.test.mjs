import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'
import ts from 'typescript'

function loadMonitorModule(name, dependencies = {}) {
    const source = readFileSync(new URL(`../src/components/monitor/${name}.ts`, import.meta.url), 'utf8')
    const { outputText } = ts.transpileModule(source, {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    })
    const exports = {}
    vm.runInNewContext(outputText, { exports, require: (module) => dependencies[module] })
    return exports
}

const { findWorkload, workloadHierarchy } = loadMonitorModule('workload-hierarchy', {
    './docker-service': loadMonitorModule('docker-service'),
})
const docker = (id, name, details = {}) => ({ id, name, kind: 'docker', running: true, ...details })

test('Docker groups Compose services by project and keeps reported service and container IDs', () => {
    const [{ children }] = workloadHierarchy([
        docker('frontend-summary', 'cardy-development / frontend', { level: 'Docker service' }),
        docker('frontend-1', 'cardy-development-frontend-1', {
            composeProject: 'cardy-development',
            composeService: 'frontend',
        }),
        docker('backend-1', 'cardy-development-api-backend-1', {
            composeProject: 'cardy-development',
            composeService: 'api-backend',
        }),
        docker('preview-1', 'cardy-preview-frontend-1', {
            composeProject: 'cardy-preview',
            composeService: 'frontend',
        }),
        docker('standalone', 'standalone'),
    ])
    assert.deepEqual(
        Array.from(children, (row) => row.item.name),
        ['cardy-development', 'cardy-preview', 'standalone'],
    )

    const [development, preview] = children
    assert.equal(development.item.level, 'Docker Compose project')
    assert.equal(development.label, 'cardy-development')
    assert.deepEqual(Array.from(development.item.members, ({ id }) => id).sort(), ['backend-1', 'frontend-1'])
    assert.equal(findWorkload(children, development.item.id), development.item)
    assert.deepEqual(
        Array.from(development.children, ({ label }) => label),
        ['api-backend', 'frontend'],
    )
    assert.deepEqual(
        Array.from(preview.children, ({ label }) => label),
        ['frontend'],
    )
    const frontend = development.children[1]
    assert.equal(frontend.item.id, 'frontend-summary')
    assert.equal(frontend.children[0].item.id, 'frontend-1')
    assert.equal(findWorkload(children, 'frontend-1').name, 'cardy-development-frontend-1')
})

test('Docker preserves reported Compose project workload IDs and attaches the real member containers', () => {
    const [{ children }] = workloadHierarchy([
        docker('dev-project', 'cardy-development', {
            level: 'Docker Compose project',
            composeProject: 'cardy-development',
        }),
        docker('frontend-1', 'cardy-development-frontend-1', {
            composeProject: 'cardy-development',
            composeService: 'frontend',
        }),
    ])
    assert.equal(children.length, 1)
    const [development] = children
    assert.equal(development.item.id, 'dev-project')
    assert.equal(development.item.level, 'Docker Compose project')
    assert.deepEqual(
        Array.from(development.item.members, ({ id }) => id),
        ['frontend-1'],
    )
    assert.equal(findWorkload(children, 'dev-project').id, 'dev-project')
})
