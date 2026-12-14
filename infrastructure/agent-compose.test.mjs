import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { parse } from 'yaml'

const composeFile = fileURLToPath(new URL('../deploy/compose/nodestats-agent.yaml', import.meta.url))
const composeAvailable = spawnSync('docker', ['compose', 'version'], { encoding: 'utf8' }).status === 0

function readComposeSource() {
    return readFileSync(composeFile, 'utf8')
}

function render(directory) {
    const result = spawnSync(
        'docker',
        ['compose', '-f', join(directory, 'nodestats-agent.yaml'), 'config', '--format', 'json'],
        {
            cwd: directory,
            encoding: 'utf8',
            env: { ...process.env, COMPOSE_PROJECT_NAME: 'shop' },
        },
    )
    assert.equal(result.status, 0, result.stderr)
    return JSON.parse(result.stdout)
}

test('the example keeps the credential on a named volume and runs unprivileged', () => {
    const { services, volumes } = parse(readComposeSource())
    const service = services['nodestats-agent']
    assert.deepEqual(service.volumes, ['nodestats-identity:/state'])
    assert.ok('nodestats-identity' in volumes)
    assert.equal(service.read_only, true)
    assert.deepEqual(service.cap_drop, ['ALL'])
    assert.equal(service.restart, 'unless-stopped')
    assert.equal(JSON.stringify(service).includes('nsenr_'), false)
})

test(
    'the environment file is optional and carries the token and server into the container',
    { skip: !composeAvailable },
    () => {
        const directory = mkdtempSync(join(tmpdir(), 'agent-compose-'))
        try {
            copyFileSync(composeFile, join(directory, 'nodestats-agent.yaml'))
            const without = render(directory).services['nodestats-agent']
            assert.equal(without.environment.NODESTATS_ENROLL_TOKEN, undefined)
            assert.equal(without.environment.NODESTATS_WORKLOAD, 'shop/nodestats-agent')
            const token = 'nsenr_' + 'B'.repeat(43)
            writeFileSync(
                join(directory, 'nodestats.env'),
                `NODESTATS_SERVER=https://nodestats.example\nNODESTATS_ENROLL_TOKEN=${token}\n`,
            )
            const withFile = render(directory).services['nodestats-agent']
            assert.equal(withFile.environment.NODESTATS_ENROLL_TOKEN, token)
            assert.equal(withFile.environment.NODESTATS_SERVER, 'https://nodestats.example')
        } finally {
            rmSync(directory, { recursive: true, force: true })
        }
    },
)
