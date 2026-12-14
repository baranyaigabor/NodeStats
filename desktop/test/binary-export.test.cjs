/* eslint-disable @typescript-eslint/no-require-imports -- Electron main process tests use CommonJS. */
const test = require('node:test')
const assert = require('node:assert/strict')
const { createSnapshotSaver, validateSnapshotArchive } = require('../src/binary-export.cjs')

const name = 'nodestats-snapshot-20261214T123045Z.zip'
const archive = () => new Uint8Array([0x50, 0x4b, 0x03, 0x04, 1, 2, 3, 4])

function harness(overrides = {}) {
    const { result, parent } = {
        result: { canceled: false, filePath: '/saved/snapshot.zip' },
        parent: { id: 'window' },
        ...overrides,
    }
    const calls = { dialog: [], writes: [] }
    const save = createSnapshotSaver({
        showSaveDialog: async (...args) => {
            calls.dialog.push(args)
            return result
        },
        writeFile: async (path, data, options) => calls.writes.push({ path, data, options }),
        window: () => parent,
    })
    return { calls, save }
}

test('a snapshot archive is written to the chosen path with owner only permissions', async () => {
    const { calls, save } = harness()
    assert.equal(await save(name, archive()), true)
    assert.equal(calls.dialog.length, 1)
    const [parent, options] = calls.dialog[0]
    assert.deepEqual(parent, { id: 'window' })
    assert.equal(options.defaultPath, name)
    assert.deepEqual(options.filters, [{ name: 'ZIP archive', extensions: ['zip'] }])
    assert.equal(calls.writes.length, 1)
    assert.equal(calls.writes[0].path, '/saved/snapshot.zip')
    assert.deepEqual([...calls.writes[0].data], [0x50, 0x4b, 0x03, 0x04, 1, 2, 3, 4])
    assert.equal(calls.writes[0].options.mode, 0o600)
})

test('cancelling the dialog writes nothing and reports false', async () => {
    for (const result of [{ canceled: true }, { canceled: false, filePath: '' }]) {
        const { calls, save } = harness({ result })
        assert.equal(await save(name, archive()), false)
        assert.equal(calls.writes.length, 0)
    }
})

test('the dialog has no parent when there is no window', async () => {
    const { calls, save } = harness({ parent: undefined })
    await save(name, archive())
    assert.equal(calls.dialog[0].length, 1)
    assert.equal(calls.dialog[0][0].defaultPath, name)
})

test('a byte view with an offset only saves its own bytes', async () => {
    const { calls, save } = harness()
    const backing = new Uint8Array([9, 9, 0x50, 0x4b, 0x03, 0x04, 7, 9, 9])
    await save(name, backing.subarray(2, 7))
    assert.deepEqual([...calls.writes[0].data], [0x50, 0x4b, 0x03, 0x04, 7])
})

test('other names, content and sizes are refused before any dialog opens', async () => {
    const { calls, save } = harness()
    const refused = [
        ['report.zip', archive()],
        ['nodestats-snapshot-20261214T123045Z.exe', archive()],
        ['../nodestats-snapshot-20261214T123045Z.zip', archive()],
        [`${name}\n`, archive()],
        [42, archive()],
        [name, 'PK\u0003\u0004'],
        [name, null],
        [name, new Uint8Array([0x4d, 0x5a, 0x90, 0x00])],
        [name, new Uint8Array(0)],
        [name, Buffer.concat([archive(), Buffer.alloc(65 * 1024 * 1024)])],
    ]
    for (const [badName, data] of refused) await assert.rejects(save(badName, data), /Invalid snapshot export/)
    assert.equal(calls.dialog.length, 0)
    assert.equal(calls.writes.length, 0)
})

test('an archive exactly at the size limit is accepted', () => {
    const limit = 65 * 1024 * 1024
    const bytes = Buffer.alloc(limit)
    archive().forEach((value, index) => (bytes[index] = value))
    assert.equal(validateSnapshotArchive(name, bytes).length, limit)
})
