import test from 'node:test'
import assert from 'node:assert/strict'
import { historyKeyBatches } from '../src/components/monitor/monitor-queries.ts'

test('workload batches fit local and paired history limits without dropping keys', () => {
    const keys = Array.from({ length: 80 }, (_, i) => 'workload.' + i)
    const batches = historyKeyBatches(keys)
    assert.deepEqual(
        batches.map((b) => b.length),
        [24, 24, 24, 8],
    )
    assert.deepEqual(batches.flat(), keys)
})
