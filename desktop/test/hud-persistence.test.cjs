/* eslint-disable @typescript-eslint/no-require-imports -- Node test for the Electron main process. */
const assert = require('node:assert/strict')
const { test } = require('node:test')

const { installApplicationMenu } = require('../src/tray/app-menu.cjs')
const { memoryFiles, savedPreference, startRun } = require('./support/overlay-fixtures.cjs')
const { setup, settle } = require('./support/tray-harness.cjs')

/**
 * Starts one run of the application on the shared preference files, with the real tray controller on top of the real
 * Performance Monitor controller. Only the helper process and the operating system are fake.
 *
 * @param {object} files Preference files that survive between runs.
 * @param {string} [platform] Operating system of the run.
 * @returns {Promise<object>} The run with its tray, controller and helper manager.
 */
async function launch(files, platform = 'win32') {
    const announce = { notify: () => undefined }
    const run = startRun({ files, platform, onChange: () => announce.notify() })
    const fake = setup({ platform, hud: run.controller })
    announce.notify = () => fake.tray.refreshHud()
    await run.controller.restore()
    fake.tray.refreshHud()
    return { ...run, ...fake }
}

const trayItems = (run) => run.trays[0].menus.at(-1).template
const trayLabels = (run) => trayItems(run).map((item) => item.label)
const click = (run, label) =>
    trayItems(run)
        .find((item) => item.label === label)
        .click()
const quit = (run) => {
    run.manager.close()
    run.restore()
}

function applicationMenu(hud) {
    const byId = new Map()
    const register = (template) => {
        if (template.id) byId.set(template.id, template)
        for (const child of Array.isArray(template.submenu) ? template.submenu : []) register(child)
    }
    const menu = { append: (item) => register(item.template), getMenuItemById: (id) => byId.get(id) ?? null }
    installApplicationMenu({
        Menu: { getApplicationMenu: () => menu, buildFromTemplate: () => menu, setApplicationMenu: () => undefined },
        MenuItem: class {
            constructor(template) {
                this.template = template
            }
        },
        platform: 'win32',
        hud,
        openPanel: () => undefined,
    })
    return byId
}

test('the tray toggle keeps the monitor on across a restart and a second toggle keeps it off', async () => {
    const files = memoryFiles()

    const first = await launch(files)
    assert.ok(trayLabels(first).includes('Show Performance Monitor'))
    click(first, 'Show Performance Monitor')
    await settle()
    assert.equal(first.controller.state().running, true)
    assert.ok(trayLabels(first).includes('Hide Performance Monitor'))
    assert.equal(savedPreference(files).enabled, true)
    quit(first)

    const second = await launch(files)
    assert.equal(second.controller.state().running, true)
    assert.deepEqual(
        second.manager.calls.map(([name]) => name),
        ['launch'],
    )
    assert.ok(trayLabels(second).includes('Hide Performance Monitor'))
    click(second, 'Hide Performance Monitor')
    await settle()
    assert.equal(second.controller.state().running, false)
    assert.ok(trayLabels(second).includes('Show Performance Monitor'))
    assert.equal(savedPreference(files).enabled, false)
    quit(second)

    const third = await launch(files)
    assert.equal(third.controller.state().running, false)
    assert.deepEqual(third.manager.calls, [])
    assert.ok(trayLabels(third).includes('Show Performance Monitor'))
    quit(third)
})

test('the Windows docked preset chosen in the tray comes back with the monitor after a restart', async () => {
    const files = memoryFiles()

    const first = await launch(files)
    click(first, 'Show Performance Monitor')
    await settle()
    const positions = trayItems(first).find((item) => item.label === 'Performance Monitor position')
    positions.submenu.find((item) => item.label === 'Above taskbar').click()
    await settle()
    assert.equal(first.controller.state().position, 'above-taskbar')
    quit(first)

    const second = await launch(files)
    const [, settings] = second.manager.calls[0]
    assert.equal(settings.position, 'above-taskbar')
    const restored = trayItems(second).find((item) => item.label === 'Performance Monitor position')
    assert.equal(restored.submenu.find((item) => item.label === 'Above taskbar').checked, true)
    quit(second)
})

test('the monitor can always be moved or turned off, from the tray and from the application menu', async () => {
    const run = await launch(memoryFiles())
    click(run, 'Show Performance Monitor')
    await settle()
    assert.ok(trayLabels(run).includes('Hide Performance Monitor'))
    assert.ok(trayLabels(run).includes('Performance Monitor position'))

    const entries = applicationMenu(run.controller)
    entries.get('nodestats-hud-position-bottom-right').click()
    await settle()
    assert.equal(run.controller.state().position, 'bottom-right')
    entries.get('nodestats-hud-toggle').click()
    await settle()
    assert.equal(run.controller.state().running, false)
    assert.ok(trayLabels(run).includes('Show Performance Monitor'))
    quit(run)
})

test('a session that cannot run the helper shows the entries disabled', async () => {
    const files = memoryFiles()
    const unsupported = startRun({ files, supported: false })
    assert.equal(unsupported.controller.state().supported, false)
    const entries = applicationMenu(unsupported.controller)
    assert.equal(entries.get('nodestats-hud-toggle').enabled, false)
})
