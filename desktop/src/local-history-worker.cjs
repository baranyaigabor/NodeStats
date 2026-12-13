/* eslint-disable @typescript-eslint/no-require-imports -- Electron history worker. */
const { parentPort, workerData } = require('node:worker_threads')
const { openLocalHistoryReader } = require('./local-history.cjs')

const history = openLocalHistoryReader(workerData)
parentPort.on('message', ({ id, start, end, keys, relative }) => {
    try {
        parentPort.postMessage({ id, result: history.series(start, end, keys, relative) })
    } catch (error) {
        parentPort.postMessage({ id, error: error instanceof Error ? error.message : String(error) })
    }
})
