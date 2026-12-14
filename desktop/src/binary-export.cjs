const snapshotNamePattern = /^nodestats-snapshot-\d{8}T\d{6}Z\.zip$/
const maxArchiveBytes = 65 * 1024 * 1024
const zipSignature = Buffer.from([0x50, 0x4b, 0x03, 0x04])
const archiveFilter = { name: 'ZIP archive', extensions: ['zip'] }
const archiveFileMode = 0o600

/**
 * Converts the bytes received over IPC into a buffer without copying them.
 *
 * @param {unknown} data Value received from the renderer.
 * @returns {Buffer | undefined} The bytes, or nothing when the value is not a byte view.
 */
function archiveBytes(data) {
    if (!ArrayBuffer.isView(data)) return
    return Buffer.from(data.buffer, data.byteOffset, data.byteLength)
}

/**
 * Checks that a file name and its bytes describe a snapshot archive this application may write to disk.
 *
 * The name must follow the snapshot naming scheme, the size must stay within the export limit and the content must
 * start with a ZIP local file header, so the dialog can never be used to save arbitrary data under a chosen name.
 *
 * @param {unknown} name File name offered by the renderer.
 * @param {unknown} data Archive bytes offered by the renderer.
 * @returns {Buffer} The validated bytes.
 * @throws {Error} When the name, size or content is not acceptable.
 */
function validateSnapshotArchive(name, data) {
    const bytes = archiveBytes(data)
    if (typeof name !== 'string' || !snapshotNamePattern.test(name) || !bytes)
        throw new Error('Invalid snapshot export')
    if (bytes.length > maxArchiveBytes || !bytes.subarray(0, zipSignature.length).equals(zipSignature))
        throw new Error('Invalid snapshot export')
    return bytes
}

/**
 * Creates the function that saves a snapshot archive through the native save dialog.
 *
 * @param {{ showSaveDialog: (...dialogArguments: object[]) => Promise<{ canceled: boolean, filePath?: string }>, writeFile: (path: string, data: Buffer, options: object) => Promise<void>, window: () => object | undefined }} dependencies
 * Electron's dialog and file writing, replaceable in tests, plus the window that owns the dialog. The dialog is shown
 * without a parent when there is no window.
 * @returns {(name: unknown, data: unknown) => Promise<boolean>} Resolves to `true` once the file is written and to
 * `false` when the person cancels the dialog.
 */
function createSnapshotSaver({ showSaveDialog, writeFile, window }) {
    return async (name, data) => {
        const bytes = validateSnapshotArchive(name, data)
        const options = { title: 'Save incident snapshot', defaultPath: name, filters: [archiveFilter] }
        const parent = window()
        const result = await showSaveDialog(...(parent ? [parent, options] : [options]))
        if (result.canceled || !result.filePath) return false
        await writeFile(result.filePath, bytes, { mode: archiveFileMode })
        return true
    }
}

module.exports = { createSnapshotSaver, validateSnapshotArchive }
