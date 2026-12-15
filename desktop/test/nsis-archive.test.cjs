const assert = require('node:assert/strict')
const { test } = require('node:test')
const { FILTER_VARIABLE, NSIS_ARCHIVE_FILTER, pinNsisArchiveFilter } = require('../nsis-archive.cjs')

test('the NSIS archive filter is pinned to the single stream BCJ filter that every extractor decodes', () => {
    assert.equal(FILTER_VARIABLE, 'ELECTRON_BUILDER_7Z_FILTER')
    assert.equal(NSIS_ARCHIVE_FILTER, 'BCJ')
})

test('pinning sets the filter when it is unset and overrides one that the extractor cannot read', () => {
    const empty = {}
    assert.equal(pinNsisArchiveFilter(empty), 'BCJ')
    assert.deepEqual(empty, { ELECTRON_BUILDER_7Z_FILTER: 'BCJ' })
    const arm = { ELECTRON_BUILDER_7Z_FILTER: 'ARM', UNRELATED: 'kept' }
    pinNsisArchiveFilter(arm)
    assert.deepEqual(arm, { ELECTRON_BUILDER_7Z_FILTER: 'BCJ', UNRELATED: 'kept' })
})
