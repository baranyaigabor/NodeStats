/* eslint-disable @typescript-eslint/no-require-imports -- Node test for the Electron main process. */
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { createHash } = require('node:crypto')
const {
    existsSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    rmSync,
    statSync,
    writeFileSync,
} = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { PassThrough, Writable } = require('node:stream')
const { test } = require('node:test')
const {
    createAgentSettings,
    escalationsOf,
    parseBacklogToml,
    restartNeeded,
    validateBacklogPatch,
    writeBacklogToml,
} = require('../src/agent-settings.cjs')

const overlayFile = 'desktop-settings.toml'
const server = 'https://nodestats.test'

function pairedDirectory(userData, account) {
    const key = createHash('sha256')
        .update(JSON.stringify([server, account]))
        .digest('hex')
    return join(userData, 'collector', key)
}

function readOverlay(directory) {
    return existsSync(join(directory, overlayFile)) ? readFileSync(join(directory, overlayFile), 'utf8') : null
}

function setup({ account = 'user-1', entryFlags = {}, answers } = {}) {
    const root = mkdtempSync(join(tmpdir(), 'nodestats-agent-settings-'))
    const localDirectory = join(root, 'local')
    const userData = join(root, 'user-data')
    const executable = join(root, 'nodestats')
    mkdirSync(localDirectory)
    mkdirSync(userData)
    writeFileSync(executable, '')
    const calls = []
    const confirmations = []
    const overlayOf = (directory) => {
        const text = readOverlay(directory)
        if (text === null) return {}
        try {
            return JSON.parse(text)
        } catch {
            return {}
        }
    }
    const document = (directory, entry) => {
        const overlay = overlayOf(directory)
        const smart = overlay.enable_smart === true
        return {
            schemaVersion: 1,
            stateDir: directory,
            entry,
            files: { overlay: { path: join(directory, overlayFile), state: 'loaded' } },
            policy: {
                revision: createHash('sha256')
                    .update(JSON.stringify(overlay.allow_cleanup ?? null))
                    .digest('hex'),
            },
            keys: [
                {
                    key: 'allow_cleanup',
                    editable: true,
                    locked: false,
                    raisesPrivilegeWhen: true,
                    restartRequired: false,
                    effective: overlay.allow_cleanup === true,
                },
                {
                    key: 'allow_stress',
                    editable: true,
                    locked: false,
                    raisesPrivilegeWhen: true,
                    restartRequired: false,
                    effective: overlay.allow_stress === true,
                },
                {
                    key: 'read_only',
                    editable: true,
                    locked: false,
                    raisesPrivilegeWhen: false,
                    restartRequired: false,
                    effective: overlay.read_only === true,
                },
                {
                    key: 'allow_traffic_summary',
                    editable: true,
                    locked: false,
                    raisesPrivilegeWhen: null,
                    restartRequired: false,
                    effective: overlay.allow_traffic_summary === true,
                },
                {
                    key: 'allow_docker_control',
                    editable: true,
                    locked: entryFlags.locked === true,
                    raisesPrivilegeWhen: true,
                    restartRequired: false,
                    effective: overlay.allow_docker_control === true,
                },
                {
                    key: 'enable_smart',
                    editable: true,
                    locked: false,
                    raisesPrivilegeWhen: null,
                    restartRequired: entry === 'host',
                    effective: smart,
                },
            ],
        }
    }
    const spawnProcess = (_executable, args, options) => {
        const child = new EventEmitter()
        child.stdout = new PassThrough()
        child.stderr = new PassThrough()
        child.kill = () => true
        let input = ''
        child.stdin = new Writable({
            write(chunk, _encoding, callback) {
                input += chunk.toString()
                callback()
            },
            final(callback) {
                callback()
                respond()
            },
        })
        const stateIndex = args.indexOf('--state-dir')
        const directory = stateIndex === -1 ? localDirectory : args[stateIndex + 1]
        const entry = args[args.indexOf('--entry') + 1]
        const call = { args, options, directory, entry, input }
        calls.push(call)
        function respond() {
            call.input = input
            const subcommand = args[1]
            let body
            if (subcommand === 'show') body = document(directory, entry)
            else if (entry === 'desktop-local' && args[0] === 'config' && subcommand === 'apply') {
                const patch = JSON.parse(input)
                if (patch.reject) {
                    body = {
                        ok: false,
                        errors: [{ key: 'reject', reason: 'not allowed' }],
                        state: document(directory, entry),
                    }
                } else {
                    const before = document(directory, entry)
                    const merged = { ...overlayOf(directory), ...patch }
                    writeFileSync(join(directory, overlayFile), JSON.stringify(merged))
                    body = {
                        ok: true,
                        clamped: patch.clamp ? [{ key: 'medium_interval_secs', requested: 1, applied: 2 }] : [],
                        restartRequired: false,
                        replacedInvalidOverlay: false,
                        previousPolicyRevision: before.policy.revision,
                        state: document(directory, entry),
                    }
                }
            } else body = { ok: false }
            setImmediate(() => {
                child.stdout.end(JSON.stringify(body) + '\n')
                child.emit('close', 0)
            })
        }
        return child
    }
    const settings = createAgentSettings({
        executable,
        userData: () => userData,
        server,
        confirm: async (request) => {
            confirmations.push(request)
            return answers === undefined ? true : answers.shift()
        },
        pairedFlags: () => ({ taskManagement: true, workloadManagement: false }),
        spawnProcess,
        env: { PATH: '/bin', NODESTATS_NAME: 'x', NODESTATS_WORKLOAD: 'y' },
    })
    const paired = pairedDirectory(userData, account)
    return {
        root,
        settings,
        calls,
        confirmations,
        localDirectory,
        userData,
        paired,
        account,
        executable,
        cleanup: () => rmSync(root, { recursive: true, force: true }),
    }
}

test('read returns the local state and omits the paired collector without an account or state directory', async () => {
    const harness = setup()
    try {
        const signedOut = await harness.settings.read(null)
        assert.equal(signedOut.local.schemaVersion, 1)
        assert.equal(signedOut.paired, null)
        const unpaired = await harness.settings.read(harness.account)
        assert.equal(unpaired.paired, null)
        assert.deepEqual(harness.calls[0].args, ['config', 'show', '--entry', 'desktop-local', '--json'])
    } finally {
        harness.cleanup()
    }
})

test('read asks the paired state directory of the account with the switches of its collector', async () => {
    const harness = setup()
    try {
        mkdirSync(harness.paired, { recursive: true })
        const result = await harness.settings.read(harness.account)
        assert.equal(result.paired.state.entry, 'host')
        const call = harness.calls.at(-1)
        assert.deepEqual(call.args, [
            'config',
            'show',
            '--state-dir',
            harness.paired,
            '--entry',
            'host',
            '--allow-task-management',
            '--json',
        ])
        assert.equal(call.options.env.NODESTATS_NAME, undefined)
        assert.equal(call.options.env.NODESTATS_WORKLOAD, undefined)
        assert.equal(call.options.env.PATH, '/bin')
        const local = harness.calls[0]
        assert.equal(local.options.env.NODESTATS_NAME, 'x')
    } finally {
        harness.cleanup()
    }
})

test('read makes the paired settings file identical to the local one and removes it when the local one is gone', async () => {
    const harness = setup()
    try {
        mkdirSync(harness.paired, { recursive: true })
        writeFileSync(join(harness.localDirectory, overlayFile), '{"allow_traffic_summary":true}')
        writeFileSync(join(harness.paired, overlayFile), '{"allow_traffic_summary":false}')
        await harness.settings.read(harness.account)
        assert.equal(readOverlay(harness.paired), '{"allow_traffic_summary":true}')

        rmSync(join(harness.localDirectory, overlayFile))
        await harness.settings.read(harness.account)
        assert.equal(readOverlay(harness.paired), null)
    } finally {
        harness.cleanup()
    }
})

test('apply writes the local settings and mirrors them to the paired collector', async () => {
    const harness = setup()
    try {
        mkdirSync(harness.paired, { recursive: true })
        const result = await harness.settings.apply(harness.account, { allow_traffic_summary: true, clamp: true })
        assert.equal(result.ok, true)
        assert.deepEqual(result.clamped, [{ key: 'medium_interval_secs', requested: 1, applied: 2 }])
        assert.equal(readOverlay(harness.paired), readOverlay(harness.localDirectory))
        assert.equal(result.paired.state.entry, 'host')
        assert.equal(result.local.entry, 'desktop-local')
        assert.notEqual(result.previousRevision.local, undefined)
        assert.equal(typeof result.previousRevision.paired, 'string')
        assert.deepEqual(result.restart, { local: false, paired: false })
        const applyCall = harness.calls.find((call) => call.args[1] === 'apply')
        assert.deepEqual(applyCall.args, ['config', 'apply', '--entry', 'desktop-local'])
        assert.deepEqual(JSON.parse(applyCall.input), { allow_traffic_summary: true, clamp: true })
    } finally {
        harness.cleanup()
    }
})

test('apply writes only the local directory without an account or paired state directory', async () => {
    const harness = setup()
    try {
        const signedOut = await harness.settings.apply(null, { allow_traffic_summary: true })
        assert.equal(signedOut.ok, true)
        assert.equal(signedOut.paired, null)
        const unpaired = await harness.settings.apply(harness.account, { allow_traffic_summary: false })
        assert.equal(unpaired.paired, null)
        assert.equal(existsSync(harness.paired), false)
    } finally {
        harness.cleanup()
    }
})

test('apply reports a restart of the paired collector when a start-time key changed there', async () => {
    const harness = setup()
    try {
        mkdirSync(harness.paired, { recursive: true })
        const result = await harness.settings.apply(harness.account, { enable_smart: true })
        assert.deepEqual(result.restart, { local: false, paired: true })
    } finally {
        harness.cleanup()
    }
})

test('apply returns the errors per key and leaves the paired collector alone', async () => {
    const harness = setup()
    try {
        mkdirSync(harness.paired, { recursive: true })
        writeFileSync(join(harness.paired, overlayFile), 'before')
        const result = await harness.settings.apply(harness.account, { reject: true })
        assert.equal(result.ok, false)
        assert.deepEqual(result.errors, [{ key: 'reject', reason: 'not allowed' }])
        assert.equal(readOverlay(harness.paired), 'before')
        assert.equal(readOverlay(harness.localDirectory), null)
    } finally {
        harness.cleanup()
    }
})

test('enabling a write capability needs the native confirmation, which names the capability', async () => {
    const harness = setup()
    try {
        const result = await harness.settings.apply(null, { allow_cleanup: true, allow_traffic_summary: true })
        assert.equal(result.ok, true)
        assert.equal(harness.confirmations.length, 1)
        assert.match(harness.confirmations[0].detail, /Delete unused Docker images/)
        assert.doesNotMatch(harness.confirmations[0].detail, /traffic/i)
    } finally {
        harness.cleanup()
    }
})

test('enabling the stress tests asks for its own confirmation that warns about the load', async () => {
    const harness = setup()
    try {
        const result = await harness.settings.apply(null, { allow_stress: true })
        assert.equal(result.ok, true)
        assert.equal(harness.confirmations.length, 1)
        assert.match(harness.confirmations[0].detail, /stress and stability tests/)
        assert.match(harness.confirmations[0].detail, /for minutes/)
        await harness.settings.apply(null, { allow_stress: false })
        assert.equal(harness.confirmations.length, 1)
    } finally {
        harness.cleanup()
    }
})

test('a declined confirmation stores nothing and never calls the collector to apply', async () => {
    const harness = setup({ answers: [false] })
    try {
        const result = await harness.settings.apply(null, { allow_cleanup: true })
        assert.equal(result.ok, false)
        assert.equal(result.cancelled, true)
        assert.equal(
            harness.calls.some((call) => call.args[1] === 'apply'),
            false,
        )
        assert.equal(readOverlay(harness.localDirectory), null)
    } finally {
        harness.cleanup()
    }
})

test('no confirmation for restrictions, unchanged values, locked keys or other settings', async () => {
    const harness = setup()
    try {
        await harness.settings.apply(null, { allow_cleanup: false })
        await harness.settings.apply(null, { read_only: true })
        await harness.settings.apply(null, { allow_traffic_summary: true, medium_interval_secs: 30 })
        assert.equal(harness.confirmations.length, 0)
        await harness.settings.apply(null, { read_only: false })
        assert.equal(harness.confirmations.length, 1)
        assert.match(harness.confirmations[0].detail, /read-only/)
    } finally {
        harness.cleanup()
    }
    const locked = setup({ entryFlags: { locked: true } })
    try {
        await locked.settings.apply(null, { allow_docker_control: true })
        assert.equal(locked.confirmations.length, 0)
    } finally {
        locked.cleanup()
    }
})

test('escalationsOf only lists keys that raise privilege now', () => {
    const state = {
        keys: [
            { key: 'a', editable: true, locked: false, raisesPrivilegeWhen: true, effective: false },
            { key: 'b', editable: true, locked: false, raisesPrivilegeWhen: true, effective: true },
            { key: 'c', editable: false, locked: false, raisesPrivilegeWhen: true, effective: false },
            { key: 'd', editable: true, locked: false, raisesPrivilegeWhen: false, effective: true },
        ],
    }
    assert.deepEqual(
        escalationsOf(state, { a: true, b: true, c: true, d: false, e: true }).map(({ key }) => key),
        ['a', 'd'],
    )
    assert.deepEqual(escalationsOf(state, { a: 'true' }), [])
})

test('restartNeeded compares only keys that need a restart', () => {
    const before = {
        keys: [
            { key: 'x', restartRequired: true, effective: false },
            { key: 'y', restartRequired: false, effective: false },
        ],
    }
    const after = {
        keys: [
            { key: 'x', restartRequired: true, effective: false },
            { key: 'y', restartRequired: false, effective: true },
        ],
    }
    assert.equal(restartNeeded(before, after), false)
    after.keys[0].effective = true
    assert.equal(restartNeeded(before, after), true)
})

test('apply refuses a change that is not an object or is too large', async () => {
    const harness = setup()
    try {
        for (const patch of [null, undefined, [], 'x', 5]) {
            await assert.rejects(() => harness.settings.apply(null, patch), /Invalid settings change/)
        }
        await assert.rejects(() => harness.settings.apply(null, { pad: 'x'.repeat(70_000) }), /too large/)
        assert.equal(harness.calls.length, 0)
    } finally {
        harness.cleanup()
    }
})

test('syncAccount copies the local file into the paired directory of each account before it starts', async () => {
    const harness = setup()
    try {
        writeFileSync(join(harness.localDirectory, overlayFile), '{"allow_traffic_summary":true}')
        await harness.settings.syncAccount(harness.account)
        assert.equal(readOverlay(harness.paired), '{"allow_traffic_summary":true}')
        if (process.platform !== 'win32') {
            assert.equal(statSync(harness.paired).mode & 0o777, 0o700)
            assert.equal(statSync(join(harness.paired, overlayFile)).mode & 0o777, 0o600)
        }

        const other = pairedDirectory(harness.userData, 'user-2')
        await harness.settings.syncAccount('user-2')
        assert.equal(readOverlay(other), '{"allow_traffic_summary":true}')
        assert.notEqual(other, harness.paired)

        writeFileSync(join(harness.localDirectory, overlayFile), '{"allow_traffic_summary":false}')
        await harness.settings.syncAccount('user-2')
        assert.equal(readOverlay(other), '{"allow_traffic_summary":false}')
        assert.equal(readOverlay(harness.paired), '{"allow_traffic_summary":true}')

        const calls = harness.calls.length
        await harness.settings.syncAccount(null)
        assert.equal(harness.calls.length, calls)
    } finally {
        harness.cleanup()
    }
})

test('syncAccount leaves no temporary files and creates nothing without a local settings file', async () => {
    const harness = setup()
    try {
        await harness.settings.syncAccount(harness.account)
        assert.equal(existsSync(harness.paired), false)
        writeFileSync(join(harness.localDirectory, overlayFile), '{}')
        await harness.settings.syncAccount(harness.account)
        assert.deepEqual(readdirSync(harness.paired), [overlayFile])
    } finally {
        harness.cleanup()
    }
})

test('a missing collector and unreadable output become readable errors', async () => {
    const harness = setup()
    try {
        rmSync(harness.executable)
        await assert.rejects(() => harness.settings.read(null), /collector is missing/)
    } finally {
        harness.cleanup()
    }

    const broken = setup()
    try {
        const settings = createAgentSettings({
            executable: broken.executable,
            userData: () => broken.userData,
            server,
            confirm: async () => true,
            spawnProcess: () => {
                const child = new EventEmitter()
                child.stdout = new PassThrough()
                child.stderr = new PassThrough()
                child.stdin = new Writable({ write: (_chunk, _encoding, callback) => callback() })
                child.kill = () => true
                setImmediate(() => {
                    child.stderr.write('unexpected argument\n')
                    child.stdout.end('not json')
                    child.emit('close', 2)
                })
                return child
            },
        })
        await assert.rejects(() => settings.read(null), /unexpected argument/)
    } finally {
        broken.cleanup()
    }
})

test('the local collector is asked for its own default state directory unless one is given', async () => {
    const harness = setup()
    try {
        await harness.settings.read(null)
        assert.equal(harness.calls[0].args.includes('--state-dir'), false)
    } finally {
        harness.cleanup()
    }
    const root = mkdtempSync(join(tmpdir(), 'nodestats-agent-settings-dir-'))
    try {
        const calls = []
        const settings = createAgentSettings({
            executable: join(root, 'missing'),
            userData: () => root,
            server,
            confirm: async () => true,
            localStateDirectory: '/state',
            spawnProcess: (_executable, args) => {
                calls.push(args)
                throw new Error('stop')
            },
        })
        writeFileSync(join(root, 'missing'), '')
        await assert.rejects(() => settings.read(null), /stop/)
        assert.deepEqual(calls[0].slice(0, 4), ['config', 'show', '--state-dir', '/state'])
    } finally {
        rmSync(root, { recursive: true, force: true })
    }
})

test('every agent settings IPC handler authorizes the sender first and the preload exposes both calls', () => {
    const main = readFileSync(join(__dirname, '../src/main.cjs'), 'utf8')
    for (const channel of ['desktop:agent-settings-read', 'desktop:agent-settings-apply']) {
        const start = main.indexOf(`ipcMain.handle('${channel}'`)
        assert.notEqual(start, -1, channel)
        const body = main.slice(start, main.indexOf('\n})', start))
        const lines = body.split('\n')
        assert.match(lines[1], /^\s+authorize\(event\)$/, channel)
    }
    const preload = readFileSync(join(__dirname, '../src/preload.cjs'), 'utf8')
    assert.match(preload, /agentSettings: \{[\s\S]*desktop:agent-settings-read[\s\S]*desktop:agent-settings-apply/)
})

test('backlog TOML helpers parse, update, preserve other sections, and validate bounds', () => {
    const initial = '[vpn]\nwireguard = true\n\n[audit]\ninclude_sources = false\n'
    const added = writeBacklogToml(initial, { enabled: false, max_mb: 128 })
    assert.match(added, /\[vpn\]\nwireguard = true/)
    assert.match(added, /\[audit\]\ninclude_sources = false/)
    assert.match(added, /\[backlog\]\nenabled = false\nmax_mb = 128\n$/)
    assert.deepEqual(parseBacklogToml(added), { enabled: false, max_mb: 128 })

    const updated = writeBacklogToml(`${added}\n[nut]\nhost = "ups.local"\n`, { enabled: true, max_mb: 256 })
    assert.deepEqual(parseBacklogToml(updated), { enabled: true, max_mb: 256 })
    assert.match(updated, /\[nut\]\nhost = "ups\.local"/)

    const commented = '[backlog]\nenabled = true # keep\nmax_mb = 64 # default\n[other]\nflag = 1\n'
    assert.deepEqual(parseBacklogToml(commented), { enabled: true, max_mb: 64 })

    const removed = writeBacklogToml(added, {})
    assert.doesNotMatch(removed, /\[backlog\]/)
    assert.match(removed, /\[vpn\]\nwireguard = true/)

    assert.deepEqual(validateBacklogPatch({ enabled: false, max_mb: 1 }).errors, [])
    assert.deepEqual(validateBacklogPatch({ max_mb: 4096 }).errors, [])
    assert.deepEqual(validateBacklogPatch(null).updates, { enabled: null, max_mb: null })
    assert.equal(validateBacklogPatch({ enabled: 'yes' }).errors[0].key, 'backlog.enabled')
    assert.equal(validateBacklogPatch({ max_mb: 0 }).errors[0].key, 'backlog.max_mb')
    assert.equal(validateBacklogPatch({ max_mb: 4097 }).errors[0].key, 'backlog.max_mb')
    assert.equal(validateBacklogPatch({ max_mb: 12.5 }).errors[0].key, 'backlog.max_mb')
    assert.equal(validateBacklogPatch({ extra: true }).errors[0].key, 'backlog.extra')
})

test('agentSettings reads, validates, writes, mirrors, and locks [backlog] in desktop-settings.toml', async () => {
    const harness = setup()
    try {
        mkdirSync(harness.paired, { recursive: true })
        const initial = await harness.settings.read(harness.account)
        const enabledDefault = initial.local.keys.find((entry) => entry.key === 'backlog.enabled')
        const maxMbDefault = initial.local.keys.find((entry) => entry.key === 'backlog.max_mb')
        assert.equal(enabledDefault.effective, true)
        assert.equal(enabledDefault.source, 'default')
        assert.equal(maxMbDefault.effective, 64)
        assert.equal(maxMbDefault.source, 'default')
        assert.deepEqual(maxMbDefault.bounds, { min: 1, max: 4096, default: 64 })

        const invalid = await harness.settings.apply(harness.account, { backlog: { max_mb: 5000 } })
        assert.equal(invalid.ok, false)
        assert.equal(invalid.errors[0].key, 'backlog.max_mb')
        assert.equal(readOverlay(harness.localDirectory), null)

        const applied = await harness.settings.apply(harness.account, { backlog: { enabled: false, max_mb: 256 } })
        assert.equal(applied.ok, true)
        const localOverlay = readOverlay(harness.localDirectory)
        assert.match(localOverlay, /\[backlog\]\nenabled = false\nmax_mb = 256/)
        assert.equal(readOverlay(harness.paired), localOverlay)
        assert.equal(applied.local.keys.find((entry) => entry.key === 'backlog.enabled').effective, false)
        assert.equal(applied.local.keys.find((entry) => entry.key === 'backlog.enabled').source, 'overlay')
        assert.equal(applied.local.keys.find((entry) => entry.key === 'backlog.max_mb').effective, 256)
        assert.equal(applied.paired.state.keys.find((entry) => entry.key === 'backlog.max_mb').effective, 256)

        // Updating another collector key preserves existing [backlog] in desktop-settings.toml.
        const withOther = await harness.settings.apply(harness.account, { allow_traffic_summary: true })
        assert.equal(withOther.ok, true)
        assert.deepEqual(parseBacklogToml(readOverlay(harness.localDirectory)), { enabled: false, max_mb: 256 })

        // Clearing [backlog] restores defaults.
        const cleared = await harness.settings.apply(harness.account, { backlog: null })
        assert.equal(cleared.ok, true)
        assert.equal(cleared.local.keys.find((entry) => entry.key === 'backlog.enabled').effective, true)
        assert.equal(cleared.local.keys.find((entry) => entry.key === 'backlog.max_mb').effective, 64)
    } finally {
        harness.cleanup()
    }
})

test('agentSettings locks [backlog] keys pinned in config.toml and refuses edits', async () => {
    const root = mkdtempSync(join(tmpdir(), 'nodestats-agent-settings-lock-'))
    const localDirectory = join(root, 'local')
    const userData = join(root, 'user-data')
    const executable = join(root, 'nodestats')
    mkdirSync(localDirectory)
    mkdirSync(userData)
    writeFileSync(executable, '')
    const configPath = join(localDirectory, 'config.toml')
    const overlayPath = join(localDirectory, overlayFile)
    writeFileSync(configPath, '[backlog]\nenabled = false\nmax_mb = 512\n')
    try {
        const settings = createAgentSettings({
            executable,
            userData: () => userData,
            server,
            confirm: async () => true,
            spawnProcess: () => {
                const child = new EventEmitter()
                child.stdout = new PassThrough()
                child.stderr = new PassThrough()
                child.stdin = new Writable({ write: (_chunk, _encoding, callback) => callback() })
                child.kill = () => true
                setImmediate(() => {
                    child.stdout.end(
                        JSON.stringify({
                            schemaVersion: 1,
                            stateDir: localDirectory,
                            entry: 'desktop-local',
                            files: {
                                overlay: { path: overlayPath, state: 'missing' },
                                file: { path: configPath, state: 'loaded' },
                            },
                            policy: { revision: 'rev-1' },
                            keys: [],
                        }),
                    )
                    child.emit('close', 0)
                })
                return child
            },
        })
        const read = await settings.read(null)
        const enabled = read.local.keys.find((entry) => entry.key === 'backlog.enabled')
        const maxMb = read.local.keys.find((entry) => entry.key === 'backlog.max_mb')
        assert.equal(enabled.locked, true)
        assert.equal(enabled.source, 'file')
        assert.equal(enabled.effective, false)
        assert.equal(maxMb.locked, true)
        assert.equal(maxMb.effective, 512)

        const refused = await settings.apply(null, { backlog: { enabled: true } })
        assert.equal(refused.ok, false)
        assert.equal(refused.errors[0].key, 'backlog.enabled')
        assert.match(refused.errors[0].reason, /config\.toml/)
    } finally {
        rmSync(root, { recursive: true, force: true })
    }
})
