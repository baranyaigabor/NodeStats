import assert from 'node:assert/strict'
import test from 'node:test'
import { loadTsModule } from './ts-graph.mjs'
import { section, workload, workloadDeepPayload } from './workload-deep-fixtures.mjs'

const monitor = new URL('../src/components/monitor/', import.meta.url)
const series = loadTsModule(new URL('workload-series.ts', monitor))
const status = loadTsModule(new URL('workload-status.ts', monitor))
const deepSections = loadTsModule(new URL('workload-deep/deep-sections.ts', monitor))

const entry = (label, last, stopped) => ({ label, last, ...(stopped ? { stopped } : {}) })

test('a stopped child leaves a gap where it reports zero and keeps what it really used', () => {
    assert.equal(series.isStopped({ running: false }), true)
    assert.equal(series.isStopped({ running: true }), false)
    assert.equal(series.isStopped({}), false)
    assert.equal(series.plottedValue(0, true), null)
    assert.equal(series.plottedValue(1024, true), 1024)
    assert.equal(series.plottedValue(0, false), 0)
    assert.equal(series.plottedValue(null, false), null)
    assert.equal(series.plottedValue(Number.NaN, false), null)
})

test('stopped children are listed after the running ones, which stay ranked by their reading', () => {
    const ranked = series.rankSeries([
        entry('zz-stopped', null, true),
        entry('small', 1),
        entry('aa-stopped', null, true),
        entry('big', 9),
        entry('unknown', null),
    ])
    assert.deepEqual(
        ranked.map(({ label }) => label),
        ['big', 'small', 'unknown', 'aa-stopped', 'zz-stopped'],
    )
    assert.equal(series.STOPPED_LABEL, 'stopped')
})

const deepContainers = () => deepSections.readWorkloadDeep(section('workloadDeep', workloadDeepPayload)).containers
const base = { current: true, aggregate: false, present: true, hasMembers: false, running: true }

test('a container that does not run is named by its exit and not by Unavailable', () => {
    const migrate = status.containerOfWorkload(workload('migrate'), deepContainers())
    assert.equal(status.stoppedContainerLabel(migrate), 'Exited (0)')
    assert.deepEqual(status.workloadStatus({ ...base, present: false, running: false, container: migrate }), {
        label: 'Exited (0)',
        online: false,
    })
    assert.deepEqual(status.workloadStatus({ ...base, current: false, present: false, container: migrate }), {
        label: 'Exited (0)',
        online: false,
    })
    const failed = { id: 'c', state: 'exited', lastExit: { code: 1, reason: 'Error', oomKilled: false } }
    assert.equal(status.stoppedContainerLabel(failed), 'Exited (1)')
    assert.equal(status.stoppedContainerLabel({ id: 'c', state: 'exited' }), 'Exited')
    assert.equal(status.stoppedContainerLabel({ id: 'c', state: 'created' }), 'Created')
    assert.equal(status.stoppedContainerLabel({ id: 'c', state: 'paused' }), 'Paused')
    assert.equal(status.stoppedContainerLabel({ id: 'c', state: 'running' }), undefined)
    assert.equal(status.stoppedContainerLabel({ id: 'c', state: 'unknown' }), undefined)
    assert.equal(status.stoppedContainerLabel({ id: 'c' }), undefined)
})

test('without a container report the badge keeps its earlier rules', () => {
    assert.deepEqual(status.workloadStatus(base), { label: 'Running', online: true })
    assert.deepEqual(status.workloadStatus({ ...base, aggregate: true }), { label: 'Available', online: true })
    assert.deepEqual(status.workloadStatus({ ...base, present: false }), { label: 'Stopped', online: false })
    assert.deepEqual(status.workloadStatus({ ...base, current: false }), { label: 'Unavailable', online: false })
    assert.deepEqual(status.workloadStatus({ ...base, present: undefined }), { label: 'Unavailable', online: false })
    assert.deepEqual(status.workloadStatus({ ...base, present: undefined, hasMembers: true }), {
        label: 'Running',
        online: true,
    })
    assert.deepEqual(status.workloadStatus({ ...base, present: undefined, hasMembers: true, running: false }), {
        label: 'Stopped',
        online: false,
    })
    const redis = status.containerOfWorkload(workload('redis'), deepContainers())
    assert.deepEqual(status.workloadStatus({ ...base, container: redis }), { label: 'Running', online: true })
    const migrate = status.containerOfWorkload(workload('migrate'), deepContainers())
    assert.deepEqual(status.workloadStatus({ ...base, aggregate: true, container: migrate }), {
        label: 'Available',
        online: true,
    })
})

const storageCard = loadTsModule(new URL('workload-storage-card.ts', monitor))

test('the Storage card of a Docker container says it is the writable layer and the other cards keep their title', () => {
    const container = storageCard.storageDetails(workload('redis'))
    assert.equal(container.label, storageCard.WRITABLE_LAYER_LABEL)
    assert.match(container.description, /writable layer/)
    assert.equal(storageCard.storageDetails(workload('shop', { level: 'Docker Compose project' })).label, 'Storage')
    assert.equal(storageCard.storageDetails(workload('Docker', { level: 'Docker runtime' })).capacity, true)
    assert.equal(storageCard.storageDetails(workload('api', { kind: 'kubernetes' })).label, 'Storage')
})
