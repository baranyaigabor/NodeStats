import test from 'node:test'
import assert from 'node:assert/strict'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { loadTsModule } from './ts-graph.mjs'
import { linuxOsLimits, section, systemdFailedServices, windowsFailedServices } from './support/host-fixtures.mjs'

const dir = new URL('../src/components/monitor/os-limits/', import.meta.url)
const replacements = { './hardware.css': {}, '../hardware/hardware.css': {}, './sections.css': {} }
const load = (name) => loadTsModule(new URL(name, dir), replacements)

const model = load('os-limits-model.ts')
const panels = load('os-limits-panels.ts')
const limitsPanel = load('OsLimitsPanel.tsx').default
const servicesPanel = load('FailedServicesPanel.tsx').default

const render = (component, name, payload) =>
    renderToStaticMarkup(createElement(component, { sections: { [name]: section(name, payload) } }))

test('filesystems are ranked by inode usage, and one without accounting is unsupported and not zero', () => {
    const { inodes } = model.buildOsLimitsView(linuxOsLimits)
    assert.deepEqual(
        inodes.rows.map(({ mount }) => mount),
        ['/var/lib/data', '/', '/boot/efi'],
    )
    const efi = inodes.rows.find(({ mount }) => mount === '/boot/efi')
    assert.equal(efi.available, false)
    assert.equal(efi.percent, undefined)
    assert.equal(efi.used, '—')
    assert.equal(efi.level, 'unknown')
    assert.equal(efi.note, 'This filesystem has no inode accounting.')
    const data = inodes.rows[0]
    assert.equal(data.level, 'high')
    assert.equal(data.percent, 94)
})

test('a network filesystem and an unreadable mount each give their own reason', () => {
    const payload = {
        ...linuxOsLimits,
        inodes: {
            state: 'ok',
            filesystems: [
                { mount: '/mnt/nas', id: 'a1', state: 'unsupported', reason: 'network' },
                { mount: '/mnt/usb', id: 'b2', state: 'unknown', reason: 'unreadable' },
                { mount: '/mnt/other', id: 'c3', state: 'unknown' },
            ],
        },
    }
    const notes = model.buildOsLimitsView(payload).inodes.rows.map(({ note }) => note)
    assert.deepEqual(notes, [
        'Inode counts of network filesystems are not reliable.',
        'The filesystem could not be read.',
        'Inode usage was not read.',
    ])
})

test('the system descriptor table states no limit and shows no share instead of a tiny one', () => {
    const { system } = model.buildOsLimitsView(linuxOsLimits).descriptors
    assert.equal(system.limit, 'No limit')
    assert.equal(system.percent, undefined)
    assert.equal(system.level, 'unknown')
    assert.equal(system.limitNote, 'The kernel states no limit.')
})

test('a process without a readable limit has an unknown usage and is ranked after the measured ones', () => {
    const { processes } = model.buildOsLimitsView(linuxOsLimits).descriptors
    assert.deepEqual(
        processes.map(({ key }) => key),
        ['812', '77', '31'],
    )
    const sshd = processes.find(({ key }) => key === '31')
    assert.equal(sshd.limit, '—')
    assert.equal(sshd.percent, undefined)
    assert.equal(sshd.level, 'unknown')
    assert.match(sshd.limitNote, /Limit unknown/)
    assert.equal(sshd.used, '40')
})

test('the share of a descriptor figure is unknown unless the limit is known and bounded', () => {
    assert.equal(model.descriptorPercent({ used: 5, limit: 10 }), 50)
    assert.equal(model.descriptorPercent({ used: 5, limit: 10, percent: 49.5 }), 49.5)
    assert.equal(model.descriptorPercent({ used: 5 }), undefined)
    assert.equal(model.descriptorPercent({ used: 5, limit: 0 }), undefined)
    assert.equal(model.descriptorPercent({ used: 5, limit: 100, unlimited: true }), undefined)
    assert.equal(model.descriptorPercent({ used: 0, limit: 10 }), 0)
})

test('the scan says how complete the ranking is', () => {
    const { coverage } = model.buildOsLimitsView(linuxOsLimits).descriptors
    assert.equal(coverage, 'Scanned 214 processes, 12 unreadable')
    const one = { ...linuxOsLimits, fileDescriptors: { ...linuxOsLimits.fileDescriptors, scanned: 1, unreadable: 0 } }
    assert.equal(model.buildOsLimitsView(one).descriptors.coverage, 'Scanned 1 process, 0 unreadable')
})

test('a platform without descriptors says so and a platform without both has no panel', () => {
    const mac = {
        inodes: linuxOsLimits.inodes,
        fileDescriptors: { state: 'unsupported', processes: [], scanned: 0, unreadable: 0 },
    }
    const view = model.buildOsLimitsView(mac)
    assert.equal(view.descriptors.note, 'File descriptor usage is not available on this platform.')
    assert.equal(model.osLimitsHasContent(mac), true)
    const windows = {
        inodes: { state: 'unsupported', filesystems: [] },
        fileDescriptors: { state: 'unsupported', processes: [], scanned: 0, unreadable: 0 },
    }
    assert.equal(model.osLimitsHasContent(windows), false)
    const unreadable = { ...windows, inodes: { state: 'unknown', filesystems: [] } }
    assert.equal(model.osLimitsHasContent(unreadable), true)
})

test('a failed and a restarting unit are worded apart and carry their failure detail', () => {
    const view = model.buildFailedServicesView(systemdFailedServices)
    assert.equal(view.managerLabel, 'systemd')
    const [nginx, backup] = view.units
    assert.equal(nginx.stateLabel, 'Failed')
    assert.equal(nginx.restarting, false)
    assert.equal(nginx.detail, 'exit-code · exit code 1')
    assert.equal(backup.stateLabel, 'Restarting')
    assert.equal(backup.restarting, true)
    assert.equal(backup.detail, 'signal · signal 11')
    assert.equal(view.hiddenCount, 0)
    assert.deepEqual(view.excluded, [])
})

test('services stopped on purpose appear only as an exclusion count and never as failures', () => {
    const view = model.buildFailedServicesView(windowsFailedServices)
    assert.equal(view.managerLabel, 'Windows services')
    assert.equal(view.units.length, 1)
    assert.equal(view.units[0].displayName, 'Print Spooler')
    assert.deepEqual(view.excluded, [
        '3 on demand services stopped on purpose',
        '1 service stopped with a success exit code',
    ])
    assert.equal(view.hiddenCount, 0)
})

test('a list cut by the host says how many failures are not listed', () => {
    const view = model.buildFailedServicesView({ ...systemdFailedServices, total: 140, truncated: true })
    assert.equal(view.hiddenCount, 138)
})

test('the panels register on the system group with the sections they read', () => {
    assert.equal(panels.osLimitsPanel.group, 'system')
    assert.deepEqual(panels.osLimitsPanel.sectionNames, ['osLimits'])
    assert.equal(panels.failedServicesPanel.group, 'system')
    assert.deepEqual(panels.failedServicesPanel.sectionNames, ['failedServices'])
})

test('the OS limits panel lists every filesystem with a bar and spells the unsupported one out', () => {
    const html = render(limitsPanel, 'osLimits', linuxOsLimits)
    assert.match(html, /\/var\/lib\/data/)
    assert.match(html, /\/boot\/efi/)
    assert.match(html, /This filesystem has no inode accounting/)
    assert.match(html, /High/)
    assert.match(html, /No limit/)
    assert.match(html, /postgres/)
    assert.match(html, /Limit unknown/)
    assert.match(html, /Scanned 214 processes, 12 unreadable/)
})

test('the failed services panel lists the failures and the exclusion count', () => {
    const html = render(servicesPanel, 'failedServices', windowsFailedServices)
    assert.match(html, /Spooler/)
    assert.match(html, /Not counted: 3 on demand services stopped on purpose/)
    const clean = render(servicesPanel, 'failedServices', { manager: 'systemd', total: 0, units: [] })
    assert.match(clean, /0 failed services/)
    assert.match(clean, /Nothing failed/)
})

test('a payload the panels cannot read gives a notice', () => {
    assert.match(render(limitsPanel, 'osLimits', { inodes: 'no' }), /could not be read/)
    assert.match(render(servicesPanel, 'failedServices', { manager: 'nope' }), /could not be read/)
})
