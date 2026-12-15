import { crc32 } from 'node:zlib'
import { lzmaDecode } from './lzma.mjs'

/** The six bytes that open every 7z archive. */
export const SEVENZIP_SIGNATURE = Buffer.from([0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c])

const LZMA_METHOD = '030101'
const MAX_HEADER_ENCODINGS = 2
const SIGNATURE_HEADER_BYTES = 32
const START_HEADER_OFFSET = 12
const START_HEADER_BYTES = 20

const PROPERTY = Object.freeze({
    end: 0x00,
    header: 0x01,
    archiveProperties: 0x02,
    additionalStreams: 0x03,
    mainStreams: 0x04,
    filesInfo: 0x05,
    packInfo: 0x06,
    unpackInfo: 0x07,
    subStreamsInfo: 0x08,
    size: 0x09,
    crc: 0x0a,
    folder: 0x0b,
    codersUnpackSize: 0x0c,
    numUnpackStream: 0x0d,
    emptyStream: 0x0e,
    emptyFile: 0x0f,
    name: 0x11,
    encodedHeader: 0x17,
})

const CODER_ID_BYTES_MASK = 0x0f
const CODER_IS_COMPLEX = 0x10
const CODER_HAS_PROPERTIES = 0x20
const BITS_PER_BYTE = 8
const MOST_SIGNIFICANT_BIT = 0x80

/**
 * Hexadecimal 7z method identifiers of the coders the desktop installers can meet, with their names.
 *
 * @type {Readonly<Record<string, string>>}
 */
export const METHOD_NAMES = Object.freeze({
    '00': 'Copy',
    '03': 'Delta',
    21: 'LZMA2',
    '030101': 'LZMA',
    '03030103': 'BCJ',
    '0303011b': 'BCJ2',
    '03030205': 'PPC',
    '03030401': 'IA64',
    '03030501': 'ARM',
    '03030701': 'ARMT',
    '03030805': 'SPARC',
    '0a': 'ARM64',
    '0b': 'RISCV',
})

/**
 * Names a 7z method identifier.
 *
 * @param {string} method Lowercase hexadecimal identifier such as `0a`.
 * @returns {string} The method name, or `method 0x<id>` when it is not a known one.
 */
export function methodName(method) {
    return METHOD_NAMES[method] ?? `method 0x${method}`
}

class HeaderReader {
    constructor(buffer, position = 0) {
        this.buffer = buffer
        this.position = position
    }

    byte() {
        if (this.position >= this.buffer.length) throw new Error('The 7z header ends unexpectedly')
        return this.buffer[this.position++]
    }

    bytes(count) {
        if (this.position + count > this.buffer.length) throw new Error('The 7z header ends unexpectedly')
        const slice = this.buffer.subarray(this.position, this.position + count)
        this.position += count
        return slice
    }

    skip(count) {
        this.bytes(count)
    }

    number() {
        const first = this.byte()
        let mask = MOST_SIGNIFICANT_BIT
        let value = 0
        for (let index = 0; index < BITS_PER_BYTE; index += 1) {
            if ((first & mask) === 0) return value + (first & (mask - 1)) * 2 ** (BITS_PER_BYTE * index)
            value += this.byte() * 2 ** (BITS_PER_BYTE * index)
            mask >>= 1
        }
        return value
    }

    bits(count) {
        const packed = this.bytes(Math.ceil(count / BITS_PER_BYTE))
        return Array.from({ length: count }, (_, index) =>
            Boolean(packed[Math.floor(index / BITS_PER_BYTE)] & (MOST_SIGNIFICANT_BIT >> (index % BITS_PER_BYTE))),
        )
    }

    optionalBits(count) {
        return this.byte() === 0 ? this.bits(count) : Array(count).fill(true)
    }
}

function readCoder(reader) {
    const flags = reader.byte()
    const method = reader.bytes(flags & CODER_ID_BYTES_MASK).toString('hex')
    const complex = (flags & CODER_IS_COMPLEX) !== 0
    const inStreams = complex ? reader.number() : 1
    const outStreams = complex ? reader.number() : 1
    const properties = (flags & CODER_HAS_PROPERTIES) !== 0 ? reader.bytes(reader.number()) : Buffer.alloc(0)
    return { method, inStreams, outStreams, properties }
}

function readFolder(reader) {
    const coders = Array.from({ length: reader.number() }, () => readCoder(reader))
    const inTotal = coders.reduce((sum, { inStreams }) => sum + inStreams, 0)
    const outTotal = coders.reduce((sum, { outStreams }) => sum + outStreams, 0)
    const boundOutStreams = new Set()
    for (let pair = 0; pair < outTotal - 1; pair += 1) {
        reader.number()
        boundOutStreams.add(reader.number())
    }
    const packedStreams = inTotal - boundOutStreams.size
    if (packedStreams > 1) for (let stream = 0; stream < packedStreams; stream += 1) reader.number()
    return { coders, methods: coders.map(({ method }) => method), outTotal, boundOutStreams, unpackSize: 0 }
}

function readPackInfo(reader) {
    const pack = { position: reader.number(), sizes: [] }
    const streams = reader.number()
    for (let type = reader.byte(); type !== PROPERTY.end; type = reader.byte()) {
        if (type === PROPERTY.size) pack.sizes = Array.from({ length: streams }, () => reader.number())
        else if (type === PROPERTY.crc) reader.optionalBits(streams).forEach((defined) => defined && reader.skip(4))
        else throw new Error(`Unexpected 7z pack property ${type}`)
    }
    return pack
}

function readUnpackInfo(reader) {
    if (reader.byte() !== PROPERTY.folder) throw new Error('The 7z unpack information has no folders')
    const folders = Array.from({ length: reader.number() })
    if (reader.byte() !== 0) throw new Error('External 7z folder definitions are not supported')
    for (let index = 0; index < folders.length; index += 1) folders[index] = readFolder(reader)
    if (reader.byte() !== PROPERTY.codersUnpackSize) throw new Error('The 7z unpack information has no sizes')
    for (const folder of folders) {
        const sizes = Array.from({ length: folder.outTotal }, () => reader.number())
        const mainStream = sizes.findIndex((_, stream) => !folder.boundOutStreams.has(stream))
        folder.unpackSize = sizes[mainStream]
    }
    for (let type = reader.byte(); type !== PROPERTY.end; type = reader.byte()) {
        if (type !== PROPERTY.crc) throw new Error(`Unexpected 7z unpack property ${type}`)
        reader.optionalBits(folders.length).forEach((defined, index) => {
            folders[index].crcDefined = defined
            if (defined) folders[index].crc = reader.bytes(4).readUInt32LE()
        })
    }
    return folders
}

function readSubStreams(reader, folders) {
    let counts = folders.map(() => 1)
    let type = reader.byte()
    if (type === PROPERTY.numUnpackStream) {
        counts = folders.map(() => reader.number())
        type = reader.byte()
    }
    const sizes = []
    folders.forEach((folder, index) => {
        if (counts[index] === 0) return
        let known = 0
        for (let stream = 1; stream < counts[index]; stream += 1) {
            if (type !== PROPERTY.size) break
            const size = reader.number()
            sizes.push(size)
            known += size
        }
        sizes.push(folder.unpackSize - known)
    })
    if (type === PROPERTY.size) type = reader.byte()
    const digests = counts.reduce(
        (sum, count, index) => sum + (count !== 1 || !folders[index].crcDefined ? count : 0),
        0,
    )
    for (; type !== PROPERTY.end; type = reader.byte()) {
        if (type !== PROPERTY.crc) throw new Error(`Unexpected 7z sub stream property ${type}`)
        reader.optionalBits(digests).forEach((defined) => defined && reader.skip(4))
    }
    return { counts, sizes }
}

function readStreamsInfo(reader) {
    const info = { pack: { position: 0, sizes: [] }, folders: [], counts: [], sizes: [] }
    for (let type = reader.byte(); type !== PROPERTY.end; type = reader.byte()) {
        if (type === PROPERTY.packInfo) info.pack = readPackInfo(reader)
        else if (type === PROPERTY.unpackInfo) info.folders = readUnpackInfo(reader)
        else if (type === PROPERTY.subStreamsInfo) Object.assign(info, readSubStreams(reader, info.folders))
        else throw new Error(`Unexpected 7z streams property ${type}`)
    }
    if (info.counts.length === 0) {
        info.counts = info.folders.map(() => 1)
        info.sizes = info.folders.map(({ unpackSize }) => unpackSize)
    }
    return info
}

function readNames(reader, end) {
    if (reader.byte() !== 0) throw new Error('External 7z file names are not supported')
    const text = reader.bytes(end - reader.position).toString('utf16le')
    return text.split('\0').slice(0, -1)
}

function readFilesInfo(reader) {
    const count = reader.number()
    const files = { count, emptyStream: Array(count).fill(false), emptyFile: [], names: [] }
    for (let type = reader.number(); type !== PROPERTY.end; type = reader.number()) {
        const end = reader.number() + reader.position
        if (type === PROPERTY.emptyStream) files.emptyStream = reader.bits(count)
        else if (type === PROPERTY.emptyFile) files.emptyFile = reader.bits(files.emptyStream.filter(Boolean).length)
        else if (type === PROPERTY.name) files.names = readNames(reader, end)
        reader.position = end
    }
    return files
}

function describeEntries(files, streams) {
    const streamFolders = streams.counts.flatMap((count, folder) => Array(count).fill(folder))
    let stream = 0
    let emptyStreamIndex = 0
    return files.names.map((name, index) => {
        const path = name.replaceAll('\\', '/')
        if (!files.emptyStream[index]) {
            const folder = streamFolders[stream]
            return { path, size: streams.sizes[stream++], directory: false, methods: streams.folders[folder].methods }
        }
        const directory = !files.emptyFile[emptyStreamIndex++]
        return { path, size: 0, directory, methods: [] }
    })
}

function skipArchiveProperties(reader) {
    for (let type = reader.byte(); type !== PROPERTY.end; type = reader.byte()) reader.skip(reader.number())
}

function readHeader(reader) {
    let streams = { folders: [], counts: [], sizes: [] }
    let files = { names: [], emptyStream: [], emptyFile: [] }
    for (let type = reader.byte(); type !== PROPERTY.end; type = reader.byte()) {
        switch (type) {
            case PROPERTY.archiveProperties:
                skipArchiveProperties(reader)
                break
            case PROPERTY.additionalStreams:
                readStreamsInfo(reader)
                break
            case PROPERTY.mainStreams:
                streams = readStreamsInfo(reader)
                break
            case PROPERTY.filesInfo:
                files = readFilesInfo(reader)
                break
            default:
                throw new Error(`Unexpected 7z header property ${type}`)
        }
    }
    return describeEntries(files, streams)
}

/**
 * Finds the 7z archives that are embedded in a file, such as the application payload inside an NSIS installer.
 * A candidate counts when its start header and its next header checksums are valid.
 *
 * @param {Buffer} buffer Content of the file.
 * @returns {number[]} The offsets of the archives in the file, in file order.
 */
export function findArchives(buffer) {
    const offsets = []
    for (
        let offset = buffer.indexOf(SEVENZIP_SIGNATURE);
        offset !== -1;
        offset = buffer.indexOf(SEVENZIP_SIGNATURE, offset + 1)
    ) {
        if (isArchiveAt(buffer, offset)) offsets.push(offset)
    }
    return offsets
}

function locateHeader(buffer, offset) {
    if (offset + SIGNATURE_HEADER_BYTES > buffer.length) return null
    const start = buffer.subarray(offset + START_HEADER_OFFSET, offset + START_HEADER_OFFSET + START_HEADER_BYTES)
    if (crc32(start) !== buffer.readUInt32LE(offset + 8)) return null
    const position = offset + SIGNATURE_HEADER_BYTES + Number(start.readBigUInt64LE(0))
    const size = Number(start.readBigUInt64LE(8))
    if (position + size > buffer.length) return null
    return { position, size, crc: start.readUInt32LE(16) }
}

function isArchiveAt(buffer, offset) {
    const header = locateHeader(buffer, offset)
    return header !== null && crc32(buffer.subarray(header.position, header.position + header.size)) === header.crc
}

function decodeHeader(buffer, offset, reader) {
    const streams = readStreamsInfo(reader)
    const [folder] = streams.folders
    if (streams.folders.length !== 1 || folder.coders.length !== 1 || folder.methods[0] !== LZMA_METHOD)
        throw new Error('The 7z header uses an encoding other than LZMA')
    const start = offset + SIGNATURE_HEADER_BYTES + streams.pack.position
    const packed = buffer.subarray(start, start + streams.pack.sizes[0])
    const decoded = lzmaDecode(packed, folder.coders[0].properties, folder.unpackSize)
    if (folder.crcDefined && crc32(decoded) !== folder.crc) throw new Error('The decoded 7z header fails its checksum')
    return decoded
}

/**
 * Reads the file list and the coders of a 7z archive without extracting any file. A header that is stored with LZMA is
 * decoded first.
 *
 * @typedef {object} ArchiveEntry
 * @property {string} path Path inside the archive with forward slashes.
 * @property {number} size Unpacked size in bytes; zero for directories and empty files.
 * @property {boolean} directory Whether the entry is a directory.
 * @property {string[]} methods Hexadecimal method identifiers of the coders that decode the file's folder.
 *
 * @param {Buffer} buffer Content of the file that holds the archive.
 * @param {number} offset Offset of the archive signature, see {@link findArchives}.
 * @returns {ArchiveEntry[]} The entries in archive order.
 * @throws {Error} When the header is damaged or uses a feature the reader does not support.
 */
export function readArchive(buffer, offset) {
    const header = locateHeader(buffer, offset)
    if (header === null) throw new Error('Not a valid 7z archive')
    let reader = new HeaderReader(buffer.subarray(header.position, header.position + header.size))
    let type = reader.byte()
    for (let encodings = 0; type === PROPERTY.encodedHeader; encodings += 1) {
        if (encodings === MAX_HEADER_ENCODINGS) throw new Error('The 7z header is encoded too many times')
        reader = new HeaderReader(decodeHeader(buffer, offset, reader))
        type = reader.byte()
    }
    if (type !== PROPERTY.header) throw new Error(`Unexpected 7z header type ${type}`)
    return readHeader(reader)
}
