import { closeSync, openSync, readSync } from 'node:fs'

/** Number of leading bytes that identify a Mach-O file and list the slices of a universal one. */
export const HEADER_BYTES = 1024

/** Mach-O architecture name of each CPU architecture used by the desktop release targets. */
export const MACHO_ARCHITECTURE = Object.freeze({ arm64: 'arm64', x64: 'x86_64' })

const THIN_MAGICS = new Set([0xfeedface, 0xfeedfacf])
const FAT_MAGIC = 0xcafebabe
const FAT_64_MAGIC = 0xcafebabf
const FAT_HEADER_BYTES = 8
const FAT_ENTRY_BYTES = { [FAT_MAGIC]: 20, [FAT_64_MAGIC]: 32 }
const MAX_FAT_SLICES = 16
const CPU_NAMES = new Map([
    [0x0100000c, 'arm64'],
    [0x0200000c, 'arm64_32'],
    [0x0000000c, 'arm'],
    [0x01000007, 'x86_64'],
    [0x00000007, 'i386'],
    [0x01000012, 'ppc64'],
    [0x00000012, 'ppc'],
])

function cpuName(cpuType) {
    return CPU_NAMES.get(cpuType) ?? `cpu-0x${cpuType.toString(16)}`
}

function fatArchitectures(header, magic) {
    const entryBytes = FAT_ENTRY_BYTES[magic]
    const slices = header.readUInt32BE(4)
    if (slices < 1 || slices > MAX_FAT_SLICES || FAT_HEADER_BYTES + slices * entryBytes > header.length) return null
    const cpuTypes = Array.from({ length: slices }, (_, index) =>
        header.readUInt32BE(FAT_HEADER_BYTES + index * entryBytes),
    )
    return cpuTypes.every((cpuType) => CPU_NAMES.has(cpuType)) ? cpuTypes.map(cpuName).sort() : null
}

/**
 * Reads the CPU architectures of a Mach-O file from its leading bytes. Nothing is executed, so an Intel binary can be
 * inspected on an Apple silicon Mac without Rosetta translating it.
 *
 * @param {Buffer} header The first {@link HEADER_BYTES} bytes of the file, or the whole file when it is shorter.
 * @returns {string[] | null} Sorted architecture names such as `['arm64']` or `['arm64', 'x86_64']`, or `null` when
 *   the bytes are not a Mach-O header. Java class files share the universal magic number and are rejected by their
 *   implausible slice list.
 */
export function machOArchitectures(header) {
    if (header.length < FAT_HEADER_BYTES) return null
    const bigEndian = header.readUInt32BE(0)
    if (bigEndian === FAT_MAGIC || bigEndian === FAT_64_MAGIC) return fatArchitectures(header, bigEndian)
    if (THIN_MAGICS.has(header.readUInt32LE(0))) return [cpuName(header.readUInt32LE(4))]
    if (THIN_MAGICS.has(bigEndian)) return [cpuName(header.readUInt32BE(4))]
    return null
}

/**
 * Reads bytes at a position of a file.
 *
 * @param {string} path File to read.
 * @param {number} [position] Byte offset of the first byte to read.
 * @param {number} [length] Largest number of bytes to read.
 * @returns {Buffer} The bytes that could be read, fewer than requested at the end of the file.
 */
export function readBytes(path, position = 0, length = HEADER_BYTES) {
    const descriptor = openSync(path, 'r')
    try {
        const buffer = Buffer.alloc(length)
        const count = readSync(descriptor, buffer, 0, length, position)
        return buffer.subarray(0, count)
    } finally {
        closeSync(descriptor)
    }
}

/**
 * Lists the files packed in an Electron `asar` archive together with their position in the archive file.
 *
 * @param {string} archive Path of the `.asar` file.
 * @returns {{ path: string, offset: number, size: number }[]} The packed files; files that live in the
 *   `.asar.unpacked` directory and links are not part of the archive body and are left out.
 */
export function asarEntries(archive) {
    const prefix = readBytes(archive, 0, 16)
    const bodyStart = 8 + prefix.readUInt32LE(4)
    const json = readBytes(archive, 16, prefix.readUInt32LE(12))
    return collectEntries(JSON.parse(json.toString('utf8')), '', bodyStart)
}

function collectEntries(directory, parent, bodyStart) {
    return Object.entries(directory.files ?? {}).flatMap(([name, node]) => {
        const path = parent === '' ? name : `${parent}/${name}`
        if (node.files) return collectEntries(node, path, bodyStart)
        if (node.unpacked || node.link || node.offset === undefined) return []
        return [{ path, offset: bodyStart + Number(node.offset), size: node.size }]
    })
}
