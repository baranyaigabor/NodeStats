/* eslint-disable @typescript-eslint/no-require-imports -- Node test for the Electron main process. */
const assert = require('node:assert/strict')
const { test } = require('node:test')
const { createLocalSections } = require('../src/local-sections.cjs')

const sample = { at: '2026-12-14T00:00:00Z', metrics: [] }

function bodyOfBytes(size) {
    return { status: 'ok', filler: 'x'.repeat(size - 27) }
}

test('a store without sections reports none', () => {
    const sections = createLocalSections()
    assert.equal(sections.snapshot(), undefined)
    sections.accept({ sample })
    assert.equal(sections.snapshot(), undefined)
})

test('the latest value of every section is kept across the lines it arrives on', () => {
    const sections = createLocalSections()
    sections.accept({ sample, cpuTopology: { status: 'ok', cpus: [1] }, osLimits: { status: 'ok' } })
    sections.accept({ sample, osLimits: { status: 'stale' } })
    assert.deepEqual(sections.snapshot(), {
        cpuTopology: { status: 'ok', cpus: [1] },
        osLimits: { status: 'stale' },
    })
})

test('the fields of the line protocol and malformed fields are never sections', () => {
    const sections = createLocalSections()
    sections.accept({
        sample,
        metalFps: { value: 60 },
        node: { name: 'host' },
        status: { value: 'local' },
        id: { value: 'request' },
        processes: { value: [] },
        Upper: { status: 'ok' },
        '1digit': { status: 'ok' },
        ['a'.repeat(33)]: { status: 'ok' },
        'with-dash': { status: 'ok' },
        list: [1, 2],
        text: 'ok',
        count: 3,
        nothing: null,
        memoryBreakdown: { status: 'ok' },
    })
    assert.deepEqual(sections.snapshot(), { memoryBreakdown: { status: 'ok' } })
})

test('a section of 32 characters is accepted and one above 256 KiB keeps the previous value', () => {
    const sections = createLocalSections()
    const longName = 'a'.repeat(32)
    sections.accept({ [longName]: { status: 'ok' }, gpuDetails: { status: 'ok', version: 1 } })
    sections.accept({ gpuDetails: bodyOfBytes(262_145) })
    assert.deepEqual(sections.snapshot(), { [longName]: { status: 'ok' }, gpuDetails: { status: 'ok', version: 1 } })
    sections.accept({ gpuDetails: bodyOfBytes(262_144) })
    assert.equal(sections.snapshot().gpuDetails.filler.length, 262_144 - 27)
})

test('at most 64 sections are kept and an existing section can still be refreshed', () => {
    const sections = createLocalSections()
    for (let index = 0; index < 70; index++) sections.accept({ [`section${index}`]: { index } })
    const kept = sections.snapshot()
    assert.equal(Object.keys(kept).length, 64)
    assert.equal(kept.section63.index, 63)
    assert.equal(kept.section64, undefined)
    sections.accept({ section0: { index: 'refreshed' } })
    assert.equal(sections.snapshot().section0.index, 'refreshed')
})

test('the store stays under 2 MiB and frees room when a section shrinks or the store is cleared', () => {
    const sections = createLocalSections()
    for (let index = 0; index < 9; index++) sections.accept({ [`large${index}`]: bodyOfBytes(250_000) })
    assert.equal(Object.keys(sections.snapshot()).length, 8)
    sections.accept({ large0: { status: 'ok' } })
    sections.accept({ large8: bodyOfBytes(250_000) })
    assert.equal(Object.keys(sections.snapshot()).length, 9)
    sections.clear()
    assert.equal(sections.snapshot(), undefined)
    sections.accept({ large8: bodyOfBytes(250_000) })
    assert.deepEqual(Object.keys(sections.snapshot()), ['large8'])
})

test('a snapshot is a copy that the caller cannot use to change the store', () => {
    const sections = createLocalSections()
    sections.accept({ cpuTopology: { status: 'ok' } })
    const first = sections.snapshot()
    delete first.cpuTopology
    first.injected = { status: 'ok' }
    assert.deepEqual(sections.snapshot(), { cpuTopology: { status: 'ok' } })
})

test('names that exist on every object stay plain sections', () => {
    const sections = createLocalSections()
    sections.accept(
        JSON.parse('{"constructor":{"status":"ok"},"__proto__":{"status":"bad"},"toString":{"status":"ok"}}'),
    )
    const kept = sections.snapshot()
    assert.deepEqual(Object.keys(kept).sort(), ['constructor', 'toString'])
    assert.equal(Object.getPrototypeOf(kept), Object.prototype)
})
