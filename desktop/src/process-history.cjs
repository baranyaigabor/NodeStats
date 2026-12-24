/* eslint-disable @typescript-eslint/no-require-imports -- Electron main process module. */
const { existsSync } = require('node:fs')
const { join } = require('node:path')

const bundled = join(__dirname, '../.generated/process-history-core.cjs')
const source = join(__dirname, '../../shared/dist/process-history-core.cjs')
module.exports = require(existsSync(source) ? source : bundled)
