/* eslint-disable @typescript-eslint/no-require-imports -- Node test for the Electron main process. */
const assert = require('node:assert/strict')
const { join } = require('node:path')
const { test } = require('node:test')

const { createOverlayController } = require('../src/overlay-controller.cjs')
const { overlayPositionsFor, normalizeOverlaySettings } = require('../src/overlay-manager.cjs')
const { createOverlayPreferences } = require('../src/overlay-preferences.cjs')

const directory = '/user-data'
const preferencePath = join(directory, 'overlay-preferences.json')

function memoryFiles(initial = {}) {
    const store = new Map(Object.entries(initial))
    const writes = []
    return {
        store,
        writes,
        readFile: async (path) => {
            if (!store.has(path)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
            return store.get(path)
        },
        writeFile: async (path, body) => {
            writes.push(path)
            store.set(path, body)
        },
        rename: async (from, to) => {
            store.set(to, store.get(from))
            store.delete(from)
        },
        mkdir: async () => undefined,
    }
}

function fakeManager({ supported = true } = {}) {
    let running = false
    const calls = []
    const status = () => ({ running, supported })
    return {
        calls,
        status,
        launch(settings) {
            calls.push(['launch', settings])
            running = supported
            return status()
        },
        async stop() {
            calls.push(['stop'])
            running = false
            return status()
        },
        configure: (settings) => calls.push(['configure', settings]),
        close() {
            running = false
        },
    }
}

function setup({ platform = 'win32', files = memoryFiles(), supported = true, onChange = () => undefined } = {}) {
    const manager = fakeManager({ supported })
    const preferences = createOverlayPreferences({ directory: () => directory, platform, files })
    const errors = []
    const controller = createOverlayController({
        manager,
        preferences,
        platform,
        isSupported: () => supported,
        onChange,
        log: (message) => errors.push(message),
    })
    return { manager, controller, files, errors }
}

const savedPreference = (files) => JSON.parse(files.store.get(preferencePath))

test('a launched monitor is stored as enabled together with its settings', async () => {
    const { controller, files } = setup()
    const status = await controller.launch({ metrics: ['cpu', 'gpu'], position: 'above-taskbar', size: 'Large' })
    assert.equal(status.running, true)
    const stored = savedPreference(files)
    assert.equal(stored.enabled, true)
    assert.deepEqual(stored.settings.metrics, ['cpu', 'gpu'])
    assert.equal(stored.settings.position, 'above-taskbar')
    assert.equal(stored.settings.size, 'Large')
    assert.deepEqual(files.writes, [preferencePath + '.tmp'])
    assert.equal(files.store.has(preferencePath + '.tmp'), false)
})

test('the monitor returns after a restart with the stored settings', async () => {
    const files = memoryFiles()
    const first = setup({ files })
    await first.controller.launch({ metrics: ['cpu'], position: 'bottom-right', opacity: 60 })
    first.manager.close()

    const second = setup({ files })
    assert.equal(await second.controller.restore(), true)
    assert.equal(second.manager.calls.length, 1)
    const [name, settings] = second.manager.calls[0]
    assert.equal(name, 'launch')
    assert.deepEqual(settings.metrics, ['cpu'])
    assert.equal(settings.position, 'bottom-right')
    assert.equal(settings.opacity, 60)
    assert.equal(second.controller.state().running, true)
})

test('a monitor that was turned off stays off after a restart', async () => {
    const files = memoryFiles()
    const first = setup({ files })
    await first.controller.launch({ metrics: ['cpu'] })
    await first.controller.stop()
    assert.equal(savedPreference(files).enabled, false)

    const second = setup({ files })
    assert.equal(await second.controller.restore(), false)
    assert.deepEqual(second.manager.calls, [])
})

test('a first launch without any stored preference starts nothing', async () => {
    const { controller, manager } = setup()
    assert.equal(await controller.restore(), false)
    assert.deepEqual(manager.calls, [])
    assert.deepEqual(controller.describe(), { position: 'top-left', configured: false })
})

test('restoring does nothing when the helper cannot run in this session', async () => {
    const files = memoryFiles()
    await setup({ files }).controller.launch({ metrics: ['cpu'] })
    const second = setup({ files, supported: false })
    assert.equal(await second.controller.restore(), false)
    assert.deepEqual(second.manager.calls, [])
})

test('a failed launch is not remembered as enabled', async () => {
    const { controller, files } = setup({ supported: false })
    const status = await controller.launch({ metrics: ['cpu'] })
    assert.equal(status.running, false)
    assert.equal(savedPreference(files).enabled, false)
})

test('the tray toggle starts and stops the monitor and keeps the stored settings', async () => {
    const changes = []
    const { controller, manager, files } = setup({ onChange: () => changes.push('change') })
    await controller.configure({ metrics: ['gpu'], position: 'top-right' })
    assert.equal(controller.state().running, false)

    await controller.toggle()
    assert.equal(controller.state().running, true)
    assert.deepEqual(manager.calls.at(-1)[1].metrics, ['gpu'])
    assert.equal(savedPreference(files).enabled, true)

    await controller.toggle()
    assert.equal(controller.state().running, false)
    assert.equal(savedPreference(files).enabled, false)
    assert.equal(savedPreference(files).settings.position, 'top-right')
    assert.ok(changes.length >= 3)
})

test('toggling with an empty metric list falls back to the default metrics', async () => {
    const { controller, manager } = setup()
    await controller.configure({ metrics: [] })
    await controller.toggle()
    assert.deepEqual(manager.calls.at(-1)[1].metrics, ['fps', 'cpu', 'gpu', 'memory', 'temperature'])
})

test('rapid toggles are applied one after another without losing a state', async () => {
    const { controller } = setup()
    const results = await Promise.all([controller.toggle(), controller.toggle(), controller.toggle()])
    assert.deepEqual(
        results.map((status) => status.running),
        [true, false, true],
    )
    assert.equal(controller.state().running, true)
})

test('moving the monitor from the tray stores the position and reconfigures a running helper', async () => {
    const { controller, manager, files } = setup()
    await controller.launch({ metrics: ['cpu'], position: 'top-left' })
    await controller.setPosition('above-taskbar')
    assert.equal(manager.calls.at(-1)[0], 'configure')
    assert.equal(manager.calls.at(-1)[1].position, 'above-taskbar')
    assert.equal(controller.state().position, 'above-taskbar')
    assert.equal(savedPreference(files).settings.position, 'above-taskbar')
    assert.equal(savedPreference(files).enabled, true)
})

test('an unknown position is rejected and the stored preference is untouched', async () => {
    const { controller, manager } = setup({ platform: 'linux' })
    await assert.rejects(controller.setPosition('above-taskbar'), TypeError)
    await assert.rejects(controller.setPosition('middle'), TypeError)
    assert.deepEqual(manager.calls, [])
    assert.equal(controller.state().position, 'top-left')
})

test('only Windows offers the above-taskbar preset', () => {
    assert.deepEqual(overlayPositionsFor('win32'), [
        'top-left',
        'top-right',
        'bottom-left',
        'bottom-right',
        'above-taskbar',
    ])
    for (const platform of ['darwin', 'linux']) {
        assert.equal(overlayPositionsFor(platform).includes('above-taskbar'), false)
        assert.equal(normalizeOverlaySettings({ position: 'above-taskbar' }, platform).position, 'top-left')
    }
    assert.equal(normalizeOverlaySettings({ position: 'above-taskbar' }, 'win32').position, 'above-taskbar')
    const { controller } = setup({ platform: 'win32' })
    assert.deepEqual(
        controller.state().positions.map(({ label }) => label),
        ['Top left', 'Top right', 'Bottom left', 'Bottom right', 'Above taskbar'],
    )
})

test('a stored Windows preset is replaced by the default when the file is read on another platform', async () => {
    const files = memoryFiles({
        [preferencePath]: JSON.stringify({ enabled: true, settings: { position: 'above-taskbar', metrics: ['cpu'] } }),
    })
    const { controller } = setup({ platform: 'linux', files })
    await controller.restore()
    assert.equal(controller.state().position, 'top-left')
})

test('corrupt, oversized and malformed files fall back to the defaults', async () => {
    for (const content of ['not json', '[]', 'null', JSON.stringify({ enabled: true, pad: 'x'.repeat(70_000) })]) {
        const files = memoryFiles({ [preferencePath]: content })
        const preferences = createOverlayPreferences({ directory: () => directory, platform: 'win32', files })
        const loaded = await preferences.load()
        assert.equal(loaded.enabled, false)
        assert.equal(loaded.stored, false)
        assert.equal(loaded.settings.position, 'top-left')
    }
})

test('untrusted stored values are validated field by field', async () => {
    const files = memoryFiles({
        [preferencePath]: JSON.stringify({
            enabled: 'yes',
            settings: { metrics: ['cpu', 'bogus', 'cpu'], color: 'pink', opacity: 5000, size: 7 },
        }),
    })
    const preferences = createOverlayPreferences({ directory: () => directory, platform: 'win32', files })
    const loaded = await preferences.load()
    assert.equal(loaded.stored, true)
    assert.equal(loaded.enabled, false)
    assert.deepEqual(loaded.settings.metrics, ['cpu'])
    assert.equal(loaded.settings.color, 'green')
    assert.equal(loaded.settings.opacity, 100)
    assert.equal(loaded.settings.size, 'Standard')
})

test('a failing disk write is logged and the monitor keeps working', async () => {
    const files = memoryFiles()
    files.writeFile = async () => {
        throw new Error('disk full')
    }
    const { controller, errors } = setup({ files })
    const status = await controller.launch({ metrics: ['cpu'] })
    assert.equal(status.running, true)
    assert.deepEqual(errors, ['Could not save the Performance Monitor preference'])
})

test('mutations wait for the stored preference to load before they change anything', async () => {
    const files = memoryFiles({
        [preferencePath]: JSON.stringify({
            enabled: false,
            settings: { metrics: ['network'], position: 'bottom-left' },
        }),
    })
    const { controller } = setup({ files })
    await controller.setPosition('top-right')
    assert.deepEqual(controller.settings().metrics, ['network'])
    assert.equal(controller.settings().position, 'top-right')
})

test('the dialog learns whether a preference exists and which position is stored', async () => {
    const { controller } = setup()
    assert.equal(controller.describe().configured, false)
    await controller.configure({ metrics: ['cpu'], position: 'bottom-left' })
    assert.deepEqual(controller.describe(), { position: 'bottom-left', configured: true })
})
