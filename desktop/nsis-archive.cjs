/** Name of the environment variable with which electron-builder forces the 7-Zip filter of its `.7z` archives. */
const FILTER_VARIABLE = 'ELECTRON_BUILDER_7Z_FILTER'

/**
 * Filter that the extractor of the NSIS installer decodes on every architecture. Without it 7-Zip 24 picks the ARM64
 * filter for the ARM64 executables of the Windows ARM64 installer, the extractor does not know it, skips those files
 * and still exits with zero. The installed app then lacks `NodeStats.exe`, the Electron libraries and the collector.
 * electron-builder 26.15.6 pins the same filter itself; this pin keeps 26.15.3 correct until the upgrade.
 */
const NSIS_ARCHIVE_FILTER = 'BCJ'

/**
 * Forces the filter of the NSIS application archive to {@link NSIS_ARCHIVE_FILTER}. Call it before electron-builder
 * packs a Windows installer.
 *
 * @param {NodeJS.ProcessEnv} [env] Environment that electron-builder reads, the process environment by default.
 * @returns {string} The pinned filter.
 */
function pinNsisArchiveFilter(env = process.env) {
    env[FILTER_VARIABLE] = NSIS_ARCHIVE_FILTER
    return NSIS_ARCHIVE_FILTER
}

module.exports = { FILTER_VARIABLE, NSIS_ARCHIVE_FILTER, pinNsisArchiveFilter }
