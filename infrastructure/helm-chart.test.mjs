import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { parseAllDocuments } from 'yaml'

const helmDirectory = fileURLToPath(new URL('../deploy/helm/', import.meta.url))
const chart = 'nodestats-agent'
const helmImage = 'alpine/helm:3.17.3'
const server = 'https://nodestats.example'
const token = 'nsenr_' + 'A'.repeat(43)

function helmCommand() {
    if (spawnSync('helm', ['version', '--short'], { encoding: 'utf8' }).status === 0) {
        return { command: 'helm', prefix: [], directory: helmDirectory }
    }
    if (spawnSync('docker', ['image', 'inspect', helmImage], { encoding: 'utf8' }).status === 0) {
        return {
            command: 'docker',
            prefix: ['run', '--rm', '-v', `${helmDirectory}:/charts`, '-w', '/charts', helmImage],
            directory: '/charts',
        }
    }
    return null
}

const helm = helmCommand()
const options = { skip: helm ? false : 'neither helm nor the pulled alpine/helm image is available' }

function run(args) {
    const result = spawnSync(helm.command, [...helm.prefix, ...args], { cwd: helmDirectory, encoding: 'utf8' })
    return { status: result.status, output: result.stdout + result.stderr }
}

function render(values, typed = {}) {
    const flags = [
        ...Object.entries(values).flatMap(([key, value]) => ['--set-string', `${key}=${value}`]),
        ...Object.entries(typed).flatMap(([key, value]) => ['--set', `${key}=${value}`]),
    ]
    const { status, output } = run(['template', 'release', chart, ...flags])
    assert.equal(status, 0, output)
    return parseAllDocuments(output).map((document) => document.toJS())
}

const kindOf = (documents, kind) => documents.filter((document) => document?.kind === kind)
const deploymentOf = (documents) => kindOf(documents, 'Deployment')[0]
const container = (documents) => deploymentOf(documents).spec.template.spec.containers[0]
const variable = (documents, name) => container(documents).env.find((entry) => entry.name === name)

test('the chart lints cleanly', options, () => {
    const { status, output } = run(['lint', chart, '--set-string', `server=${server}`])
    assert.equal(status, 0, output)
})

test('a missing server is reported instead of rendering a broken release', options, () => {
    const { status, output } = run(['template', 'release', chart])
    assert.notEqual(status, 0)
    assert.match(output, /server must be set/)
})

test('the token is read from the referenced Secret and never rendered', options, () => {
    const documents = render({
        server,
        'enrollment.existingSecret': 'team-enrollment',
        'enrollment.secretKey': 'agent',
    })
    assert.equal(kindOf(documents, 'Secret').length, 0)
    assert.deepEqual(variable(documents, 'NODESTATS_ENROLL_TOKEN').valueFrom.secretKeyRef, {
        name: 'team-enrollment',
        key: 'agent',
    })
    assert.equal(JSON.stringify(documents).includes(token), false)
})

test('an inline token is stored in a Secret of its own and only referenced by the pod', options, () => {
    const documents = render({ server, 'enrollment.token': token })
    const [secret] = kindOf(documents, 'Secret')
    assert.equal(secret.stringData.token, token)
    assert.equal(variable(documents, 'NODESTATS_ENROLL_TOKEN').valueFrom.secretKeyRef.name, secret.metadata.name)
    assert.equal(JSON.stringify(deploymentOf(documents)).includes(token), false)
})

test('without a token the agent falls back to pairing by code', options, () => {
    const documents = render({ server })
    assert.equal(variable(documents, 'NODESTATS_ENROLL_TOKEN'), undefined)
})

test('the credential lives on a kept persistent volume mounted at the state directory', options, () => {
    const documents = render({ server })
    const [claim] = kindOf(documents, 'PersistentVolumeClaim')
    assert.equal(claim.metadata.annotations['helm.sh/resource-policy'], 'keep')
    const volume = deploymentOf(documents).spec.template.spec.volumes[0]
    assert.equal(volume.persistentVolumeClaim.claimName, claim.metadata.name)
    assert.deepEqual(container(documents).volumeMounts, [{ name: 'state', mountPath: '/state' }])
    assert.equal(deploymentOf(documents).spec.strategy.type, 'Recreate')
})

test('persistence can be replaced by an existing claim or switched off', options, () => {
    const existing = render({ server, 'persistence.existingClaim': 'shared-state' })
    assert.equal(kindOf(existing, 'PersistentVolumeClaim').length, 0)
    assert.equal(deploymentOf(existing).spec.template.spec.volumes[0].persistentVolumeClaim.claimName, 'shared-state')
    const ephemeral = render({ server }, { 'persistence.enabled': 'false' })
    assert.equal(kindOf(ephemeral, 'PersistentVolumeClaim').length, 0)
    assert.ok(deploymentOf(ephemeral).spec.template.spec.volumes[0].emptyDir)
})

test('the read-only policy drives the root file system and the pod stays unprivileged', options, () => {
    assert.equal(container(render({ server })).securityContext.readOnlyRootFilesystem, true)
    const { status, output } = run([
        'template',
        'release',
        chart,
        '--set-string',
        `server=${server}`,
        '--set',
        'readOnly=false',
    ])
    assert.equal(status, 0, output)
    const writable = parseAllDocuments(output).map((document) => document.toJS())
    assert.equal(container(writable).securityContext.readOnlyRootFilesystem, false)
    const spec = deploymentOf(writable).spec.template.spec
    assert.equal(spec.securityContext.runAsNonRoot, true)
    assert.equal(spec.automountServiceAccountToken, false)
    assert.deepEqual(container(writable).securityContext.capabilities.drop, ['ALL'])
})

test('hostile node names stay inside one environment value', options, () => {
    const name = 'Build "box"\n  - name: INJECTED\n    value: yes'
    const documents = render({ server, name })
    assert.equal(variable(documents, 'NODESTATS_NAME').value, name)
    assert.equal(variable(documents, 'INJECTED'), undefined)
})

test('invalid values are rejected by the schema', options, () => {
    for (const flags of [
        ['--set-string', 'server=javascript:alert(1)'],
        ['--set-string', `server=${server}`, '--set-string', 'enrollment.token=nsenr_short'],
        ['--set-string', `server=${server}`, '--set', 'unknownValue=1'],
    ]) {
        const { status } = run(['template', 'release', chart, ...flags])
        assert.notEqual(status, 0, flags.join(' '))
    }
})
