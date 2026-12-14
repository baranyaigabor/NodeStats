import assert from 'node:assert/strict'
import test from 'node:test'
import { outcomeFromFailure, outcomeFromReport, outcomeOf } from '../dist/monitor/cleanup/cleanup-report.js'

const IMAGE = 'docker/local/-/image/nginx:1.27'
const VOLUME = 'docker/local/-/volume/data'
const LAYER = 'docker/local/-/danglingLayer/abc'
const CACHE = 'docker/local/-/buildCache/main'
const items = (...entries) => entries.map(([id, estimatedBytes = null]) => ({ id, estimatedBytes }))
const COUNTS = '0 removed (0 bytes reclaimed), 0 would be removed, 0 skipped in use, 0 skipped missing, 0 unsupported'

const counts = ({
    removed = 0,
    bytes = 0,
    would = 0,
    inUse = 0,
    missing = 0,
    unsupported = 0,
    failed = 0,
    cancelled = 0,
}) =>
    `${removed} removed (${bytes} bytes reclaimed), ${would} would be removed, ${inUse} skipped in use, ` +
    `${missing} skipped missing, ${unsupported} unsupported, ${failed} failed, ${cancelled} cancelled`

const byId = (outcome) => Object.fromEntries(outcome.results.map((entry) => [entry.id, entry]))

test('a dry run report gives every named item its status and message', () => {
    const logs = [
        `would remove: ${IMAGE}`,
        `skipped, in use: ${VOLUME} (attached to web-1)`,
        `skipped, missing: ${LAYER}`,
        `Dry run: ${counts({ would: 1, inUse: 1, missing: 1 })}`,
    ].join('\n')
    const outcome = outcomeFromReport(logs, items([IMAGE], [VOLUME], [LAYER]), true)
    assert.equal(outcome.dryRun, true)
    const results = byId(outcome)
    assert.equal(results[IMAGE].status, 'wouldRemove')
    assert.equal(results[VOLUME].status, 'skippedInUse')
    assert.equal(results[VOLUME].message, 'attached to web-1')
    assert.equal(results[LAYER].status, 'skippedMissing')
    assert.equal(results[IMAGE].retryable, false)
})

test('the reclaimed bytes of the job are split over the removed items by their estimates and add up', () => {
    const logs = [
        `removed: ${IMAGE}`,
        `removed: ${LAYER}`,
        `skipped, in use: ${VOLUME}`,
        `Cleanup: ${counts({ removed: 2, bytes: 1001, inUse: 1 })}`,
    ].join('\n')
    const outcome = outcomeFromReport(logs, items([IMAGE, 3000], [VOLUME, 500], [LAYER, 1000]), false)
    const results = byId(outcome)
    assert.equal(results[IMAGE].reclaimedBytes + results[LAYER].reclaimedBytes, 1001)
    assert.equal(results[IMAGE].reclaimedExact, false)
    assert.equal(results[LAYER].reclaimedExact, false)
    assert.ok(results[IMAGE].reclaimedBytes > results[LAYER].reclaimedBytes)
    assert.equal(results[VOLUME].reclaimedBytes, undefined)
    const single = outcomeFromReport(
        `removed: ${IMAGE}\nCleanup: ${counts({ removed: 1, bytes: 777 })}`,
        items([IMAGE]),
        false,
    )
    assert.equal(single.results[0].reclaimedBytes, 777)
    const unknownSizes = outcomeFromReport(
        `removed: ${IMAGE}\nremoved: ${LAYER}\nCleanup: ${counts({ removed: 2, bytes: 11 })}`,
        items([IMAGE], [LAYER]),
        false,
    )
    assert.equal(
        unknownSizes.results.reduce((sum, entry) => sum + entry.reclaimedBytes, 0),
        11,
    )
})

test('lines are matched against the ids of the job and never taken as ids', () => {
    const logs = [
        `removed: ${VOLUME}`,
        `removed: /etc/passwd`,
        `would remove: ${IMAGE}`,
        `Cleanup: ${counts({ removed: 2, would: 1, bytes: 5 })}`,
    ].join('\n')
    const outcome = outcomeFromReport(logs, items([IMAGE]), false)
    assert.deepEqual(
        outcome.results.map((entry) => [entry.id, entry.status]),
        [[IMAGE, 'wouldRemove']],
    )
    const prefixed = outcomeFromReport(
        [
            `removed: ${IMAGE}-long (x)`,
            `skipped, missing: ${IMAGE}`,
            `Cleanup: ${counts({ removed: 1, missing: 1 })}`,
        ].join('\n'),
        items([IMAGE], [`${IMAGE}-long`]),
        false,
    )
    assert.deepEqual(
        prefixed.results.map((entry) => [entry.id, entry.status, entry.message]),
        [
            [IMAGE, 'skippedMissing', undefined],
            [`${IMAGE}-long`, 'removed', 'x'],
        ],
    )
})

test('a report of the other kind, without counts or without text is not a report', () => {
    const logs = `removed: ${IMAGE}\nCleanup: ${counts({ removed: 1 })}`
    assert.equal(outcomeFromReport(logs, items([IMAGE]), true), null)
    assert.equal(outcomeFromReport(`removed: ${IMAGE}`, items([IMAGE]), false), null)
    assert.equal(outcomeFromReport('', items([IMAGE]), false), null)
    assert.equal(outcomeFromReport(undefined, items([IMAGE]), false), null)
    assert.equal(outcomeFromReport(`Dry run: ${COUNTS}`, items([IMAGE]), false), null)
})

test('a report that lost its first lines to the tail limit leaves the items without a line unreported', () => {
    const logs = `removed: ${LAYER}\nCleanup: ${counts({ removed: 2, bytes: 90 })}`
    const outcome = outcomeFromReport(logs, items([IMAGE], [LAYER]), false)
    assert.deepEqual(
        outcome.results.map((entry) => entry.id),
        [LAYER],
    )
})

test('a failed command names its failed items and the counts give the others their status', () => {
    const message = `${counts({ removed: 1, bytes: 400, failed: 1 })}. failed: ${LAYER} (layer is busy)`
    const outcome = outcomeFromFailure('cleanupFailed', message, items([IMAGE, 100], [LAYER]), false)
    const results = byId(outcome)
    assert.equal(results[LAYER].status, 'failed')
    assert.equal(results[LAYER].retryable, true)
    assert.equal(results[LAYER].message, 'layer is busy')
    assert.equal(results[IMAGE].status, 'removed')
    assert.equal(results[IMAGE].reclaimedBytes, 400)
})

test('items the counts cannot place stay out of the outcome so that they settle as not reported', () => {
    const message = `${counts({ removed: 1, inUse: 1, failed: 1, bytes: 10 })}. failed: ${CACHE} (denied)`
    const outcome = outcomeFromFailure('cleanupFailed', message, items([IMAGE], [VOLUME], [CACHE]), false)
    assert.deepEqual(
        outcome.results.map((entry) => entry.id),
        [CACHE],
    )
})

test('more failures than the message lists are inferred as failed with a neutral reason', () => {
    const ids = [IMAGE, VOLUME, LAYER, CACHE]
    const listed = ids
        .slice(0, 3)
        .map((id) => `failed: ${id} (nope; really)`)
        .join('; ')
    const outcome = outcomeFromFailure(
        'cleanupFailed',
        `${counts({ failed: 4 })}. ${listed}`,
        items(...ids.map((id) => [id])),
        false,
    )
    const results = byId(outcome)
    assert.equal(results[IMAGE].message, 'nope; really')
    assert.equal(results[CACHE].status, 'failed')
    assert.match(results[CACHE].message, /did not name the reason/)
})

test('an unsupported machine lists unsupported items and a message without counts is not parsed', () => {
    const message = `${counts({ unsupported: 1, would: 1 })}. unsupported: ${VOLUME} (no such driver)`
    const outcome = outcomeFromFailure('notSupported', message, items([IMAGE], [VOLUME]), true)
    const results = byId(outcome)
    assert.equal(results[VOLUME].status, 'unsupported')
    assert.equal(results[VOLUME].retryable, false)
    assert.equal(results[IMAGE].status, 'wouldRemove')
    assert.equal(outcomeFromFailure('notSupported', 'This machine cannot clean up Docker', items([IMAGE]), false), null)
    assert.equal(outcomeFromFailure('engineUnavailable', message, items([IMAGE]), false), null)
    assert.equal(outcomeFromFailure(null, message, items([IMAGE]), false), null)
    assert.equal(outcomeFromFailure('constructor', message, items([IMAGE]), false), null)
})

test('the structured outcome of an agent wins and a broken one falls back to the text', () => {
    const base = { failureCode: null, errorCode: null, errorMessage: null }
    const structured = { dryRun: false, results: [{ id: IMAGE, status: 'removed', attempts: 1, retryable: false }] }
    const logs = `skipped, missing: ${IMAGE}\nCleanup: ${counts({ missing: 1 })}`
    assert.equal(
        outcomeOf({ ...base, state: 'succeeded', logs, structured }, items([IMAGE]), false).results[0].status,
        'removed',
    )
    assert.equal(
        outcomeOf(
            { ...base, state: 'succeeded', logs, structured: { dryRun: false, results: 'x' } },
            items([IMAGE]),
            false,
        ).results[0].status,
        'skippedMissing',
    )
    assert.equal(outcomeOf({ ...base, state: 'running', logs, structured: undefined }, items([IMAGE]), false), null)
    assert.equal(
        outcomeOf({ ...base, state: 'succeeded', logs: undefined, structured: undefined }, items([IMAGE]), false),
        null,
    )
})

test('a typed outcome marks the sizes the agent measured as exact and leaves a missing figure unmeasured', () => {
    const base = { failureCode: null, errorCode: null, errorMessage: null, logs: undefined }
    const structured = {
        dryRun: false,
        results: [
            { id: IMAGE, status: 'removed', attempts: 1, retryable: false, reclaimedBytes: 4096 },
            { id: LAYER, status: 'removed', attempts: 1, retryable: false },
            { id: VOLUME, status: 'removed', attempts: 1, retryable: false, reclaimedBytes: 0, reclaimedExact: false },
            { id: CACHE, status: 'failed', attempts: 1, retryable: true, reclaimedExact: true },
        ],
    }
    const outcome = outcomeOf(
        { ...base, state: 'succeeded', structured },
        items([IMAGE], [LAYER], [VOLUME], [CACHE]),
        false,
    )
    const results = byId(outcome)
    assert.equal(results[IMAGE].reclaimedExact, true)
    assert.equal(results[LAYER].reclaimedExact, false)
    assert.equal(results[LAYER].reclaimedBytes, undefined)
    assert.equal(results[VOLUME].reclaimedExact, true)
    assert.equal(results[CACHE].reclaimedExact, false)
})
