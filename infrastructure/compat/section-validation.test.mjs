import assert from 'node:assert/strict'
import test from 'node:test'
import { SAMPLE_SECTION_SCHEMAS } from '../../shared/dist/index.js'
import { changedPaths, sectionNamesOf, validateRun } from './section-validation.mjs'

const POWER_SECTION = { status: 'ok', tier: 'fast', collectedAt: '2026-12-14T02:24:32.192204Z', devices: [] }

test('every hardware, host and network section has a schema', () => {
    const names = Object.keys(SAMPLE_SECTION_SCHEMAS)
    for (const name of [
        'appleSilicon',
        'gpuDetails',
        'power',
        'cpuTopology',
        'powerSources',
        'listeners',
        'inventory',
    ]) {
        assert.ok(names.includes(name), name)
    }
})

test('the envelope fields are not sections', () => {
    assert.deepEqual(sectionNamesOf({ node: {}, status: 'local', sample: {}, power: {}, gpuDetails: {} }), [
        'power',
        'gpuDetails',
    ])
})

test('a dropped field and a replaced value are both reported by path', () => {
    const sent = { a: 1, nested: { b: [1, { c: 2, extra: true }] }, d: 'x' }
    const parsed = { a: 1, nested: { b: [1, { c: 2 }] }, d: 'y' }
    assert.deepEqual(changedPaths(sent, parsed), ['nested.b[1].extra', 'd'])
})

test('identical payloads report no change', () => {
    assert.deepEqual(changedPaths({ a: [1, 2], b: null }, { a: [1, 2], b: null }), [])
})

test('a tolerant field that falls back is reported as a difference instead of an error', () => {
    const reports = validateRun([{ power: { ...POWER_SECTION, devices: 'none' } }])
    assert.equal(reports.power.invalid, 0)
    assert.ok(reports.power.changed > 0)
})

test('a valid section is counted with its status and an unknown field is flagged as a difference', () => {
    const reports = validateRun([{ power: POWER_SECTION }, { power: { ...POWER_SECTION, surprise: 1 } }])
    assert.equal(reports.power.samples, 2)
    assert.deepEqual(reports.power.statuses, { ok: 2 })
    assert.equal(reports.power.invalid, 0)
    assert.equal(reports.power.changed, 1)
    assert.deepEqual(reports.power.changedExamples, ['surprise'])
})

test('a section that breaks its schema is invalid and an unknown section has no schema', () => {
    const reports = validateRun([{ cpuTopology: { cpus: 'none' }, mystery: { status: 'ok' } }])
    assert.equal(reports.cpuTopology.invalid, 1)
    assert.ok(reports.cpuTopology.issues.length > 0)
    assert.equal(reports.mystery.unvalidated, true)
})

test('the status of every source of a section is counted by source name', () => {
    const sources = { nvml: { status: 'unsupported', reason: 'not installed' }, sysfs: { status: 'ok' } }
    const reports = validateRun([{ gpuDetails: { status: 'ok', sources } }, { gpuDetails: { status: 'ok', sources } }])
    assert.deepEqual(reports.gpuDetails.sources, { nvml: { unsupported: 2 }, sysfs: { ok: 2 } })
})

test('a list of sources is not read as a map of source states', () => {
    const reports = validateRun([{ powerSources: { status: 'ok', sources: [{ id: 'cpu' }] } }])
    assert.deepEqual(reports.powerSources.sources, {})
})

test('the metadata map of the sample is validated as well', () => {
    const reports = validateRun([{ sample: { sections: { workloads: { status: 'ok', tier: 'medium' } } } }])
    assert.equal(reports['sample.sections'].invalid, 0)
    assert.equal(reports['sample.sections'].changed, 0)
})
