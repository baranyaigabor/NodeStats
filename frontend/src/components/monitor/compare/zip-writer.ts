/**
 * Minimal store-only ZIP writer. Snapshot archives hold small JSON, CSV and text files, so entries are stored
 * without compression: the writer needs no dependency and the output is readable by every unzip tool.
 * @module
 */

const LOCAL_HEADER_SIGNATURE = 0x04034b50
const CENTRAL_HEADER_SIGNATURE = 0x02014b50
const END_SIGNATURE = 0x06054b50
const LOCAL_HEADER_BYTES = 30
const CENTRAL_HEADER_BYTES = 46
const END_RECORD_BYTES = 22
const VERSION_NEEDED = 20
const UTF8_NAME_FLAG = 0x0800
const STORE_METHOD = 0
const MAX_ENTRIES = 0xffff
const MAX_NAME_BYTES = 255
const MAX_ARCHIVE_BYTES = 0xffffffff
const FIRST_DOS_YEAR = 1980
const LAST_DOS_YEAR = 2107
const CRC_POLYNOMIAL = 0xedb88320
const BYTE_VALUES = 256
const BITS_PER_BYTE = 8

/** One file of the archive. */
export interface ZipEntry {
    /** Forward slash separated relative path without `.` or `..` segments. */
    readonly path: string
    readonly data: Uint8Array
}

/** Raised when entries cannot be represented in a ZIP archive. */
export class ZipError extends Error {
    constructor(message: string) {
        super(message)
        this.name = 'ZipError'
    }
}

const crcTable = (() => {
    const table = new Uint32Array(BYTE_VALUES)
    for (let index = 0; index < BYTE_VALUES; index++) {
        let value = index
        for (let bit = 0; bit < BITS_PER_BYTE; bit++) {
            value = value & 1 ? (value >>> 1) ^ CRC_POLYNOMIAL : value >>> 1
        }
        table[index] = value >>> 0
    }
    return table
})()

/**
 * Computes the CRC-32 checksum that ZIP stores for every entry.
 * @param data Bytes to checksum.
 * @returns Unsigned 32 bit checksum.
 */
export function crc32(data: Uint8Array): number {
    let crc = 0xffffffff
    for (const byte of data) crc = crcTable[(crc ^ byte) & 0xff] ^ (crc >>> BITS_PER_BYTE)
    return (crc ^ 0xffffffff) >>> 0
}

/**
 * Packs a date into the DOS time and date words of a ZIP header. Dates outside the representable years are
 * clamped so the archive stays valid.
 * @param value Modification time, interpreted in UTC.
 */
export function dosDateTime(value: Date): { time: number; date: number } {
    const year = Math.min(LAST_DOS_YEAR, Math.max(FIRST_DOS_YEAR, value.getUTCFullYear()))
    return {
        time: (value.getUTCHours() << 11) | (value.getUTCMinutes() << 5) | (value.getUTCSeconds() >> 1),
        date: ((year - FIRST_DOS_YEAR) << 9) | ((value.getUTCMonth() + 1) << 5) | value.getUTCDate(),
    }
}

function assertValidPath(path: string, nameBytes: number, seen: Set<string>): void {
    const segments = path.split('/')
    const unsafe =
        !path || path.includes('\\') || segments.some((segment) => !segment || segment === '.' || segment === '..')
    if (unsafe) throw new ZipError(`Unsafe archive path: ${path}`)
    if (nameBytes > MAX_NAME_BYTES) throw new ZipError(`Archive path is too long: ${path}`)
    if (seen.has(path)) throw new ZipError(`Duplicate archive path: ${path}`)
    seen.add(path)
}

interface PreparedEntry {
    readonly name: Uint8Array
    readonly data: Uint8Array
    readonly crc: number
    readonly offset: number
}

function prepareEntries(entries: readonly ZipEntry[]): { prepared: PreparedEntry[]; contentBytes: number } {
    if (entries.length > MAX_ENTRIES) throw new ZipError('Too many archive entries')
    const encoder = new TextEncoder()
    const seen = new Set<string>()
    let offset = 0
    const prepared = entries.map(({ path, data }) => {
        const name = encoder.encode(path)
        assertValidPath(path, name.length, seen)
        const entry = { name, data, crc: crc32(data), offset }
        offset += LOCAL_HEADER_BYTES + name.length + data.length
        return entry
    })
    return { prepared, contentBytes: offset }
}

/**
 * Builds a ZIP archive that stores every entry uncompressed.
 * @param entries Files to include, in archive order.
 * @param modifiedAt Modification time recorded for every entry.
 * @returns The complete archive.
 * @throws ZipError when a path is unsafe or duplicated, or when the archive would exceed the ZIP32 limits.
 */
export function createZip(entries: readonly ZipEntry[], modifiedAt: Date): Uint8Array<ArrayBuffer> {
    const { prepared, contentBytes } = prepareEntries(entries)
    const directoryBytes = prepared.reduce((sum, entry) => sum + CENTRAL_HEADER_BYTES + entry.name.length, 0)
    const total = contentBytes + directoryBytes + END_RECORD_BYTES
    if (total > MAX_ARCHIVE_BYTES) throw new ZipError('The archive is too large')
    const archive = new Uint8Array(total)
    const view = new DataView(archive.buffer)
    const { time, date } = dosDateTime(modifiedAt)
    let cursor = 0
    for (const entry of prepared) {
        view.setUint32(cursor, LOCAL_HEADER_SIGNATURE, true)
        view.setUint16(cursor + 4, VERSION_NEEDED, true)
        view.setUint16(cursor + 6, UTF8_NAME_FLAG, true)
        view.setUint16(cursor + 8, STORE_METHOD, true)
        view.setUint16(cursor + 10, time, true)
        view.setUint16(cursor + 12, date, true)
        view.setUint32(cursor + 14, entry.crc, true)
        view.setUint32(cursor + 18, entry.data.length, true)
        view.setUint32(cursor + 22, entry.data.length, true)
        view.setUint16(cursor + 26, entry.name.length, true)
        archive.set(entry.name, cursor + LOCAL_HEADER_BYTES)
        archive.set(entry.data, cursor + LOCAL_HEADER_BYTES + entry.name.length)
        cursor += LOCAL_HEADER_BYTES + entry.name.length + entry.data.length
    }
    for (const entry of prepared) {
        view.setUint32(cursor, CENTRAL_HEADER_SIGNATURE, true)
        view.setUint16(cursor + 4, VERSION_NEEDED, true)
        view.setUint16(cursor + 6, VERSION_NEEDED, true)
        view.setUint16(cursor + 8, UTF8_NAME_FLAG, true)
        view.setUint16(cursor + 10, STORE_METHOD, true)
        view.setUint16(cursor + 12, time, true)
        view.setUint16(cursor + 14, date, true)
        view.setUint32(cursor + 16, entry.crc, true)
        view.setUint32(cursor + 20, entry.data.length, true)
        view.setUint32(cursor + 24, entry.data.length, true)
        view.setUint16(cursor + 28, entry.name.length, true)
        view.setUint32(cursor + 42, entry.offset, true)
        archive.set(entry.name, cursor + CENTRAL_HEADER_BYTES)
        cursor += CENTRAL_HEADER_BYTES + entry.name.length
    }
    view.setUint32(cursor, END_SIGNATURE, true)
    view.setUint16(cursor + 8, prepared.length, true)
    view.setUint16(cursor + 10, prepared.length, true)
    view.setUint32(cursor + 12, directoryBytes, true)
    view.setUint32(cursor + 16, contentBytes, true)
    return archive
}
