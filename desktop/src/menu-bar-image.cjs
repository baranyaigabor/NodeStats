/* eslint-disable @typescript-eslint/no-require-imports -- Electron main process module. */
const { deflateSync } = require('node:zlib')

const crcTable = new Uint32Array(256)
for (let i = 0; i < 256; i++) {
    let c = i
    for (let j = 0; j < 8; j++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    crcTable[i] = c >>> 0
}

function crc32(buffer) {
    let crc = 0xffffffff
    for (let i = 0; i < buffer.length; i++) crc = crcTable[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8)
    return (crc ^ 0xffffffff) >>> 0
}

function pngChunk(type, data) {
    const length = Buffer.alloc(4)
    length.writeUInt32BE(data.length, 0)
    const typeBuffer = Buffer.from(type, 'ascii')
    const crc = Buffer.alloc(4)
    crc.writeUInt32BE(crc32(Buffer.concat([typeBuffer, data])), 0)
    return Buffer.concat([length, typeBuffer, data, crc])
}

/**
 * Encodes an 8-bit alpha mask (row-major, 1 byte per pixel) as a monochrome black template RGBA PNG.
 * macOS `setTemplateImage(true)` only reads the alpha channel.
 */
function encodeTemplatePng(width, height, alpha) {
    const stride = width * 4
    const raw = Buffer.alloc((stride + 1) * height)
    for (let y = 0; y < height; y++) {
        const rowStart = y * (stride + 1)
        raw[rowStart] = 0 // Filter type: None
        const srcRow = y * width
        for (let x = 0; x < width; x++) {
            raw[rowStart + 1 + x * 4 + 3] = alpha[srcRow + x]
        }
    }
    const ihdr = Buffer.alloc(13)
    ihdr.writeUInt32BE(width, 0)
    ihdr.writeUInt32BE(height, 4)
    ihdr[8] = 8 // bit depth
    ihdr[9] = 6 // color type: RGBA
    ihdr[10] = 0 // compression
    ihdr[11] = 0 // filter
    ihdr[12] = 0 // interlace
    return Buffer.concat([
        Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
        pngChunk('IHDR', ihdr),
        pngChunk('IDAT', deflateSync(raw, { level: 3 })),
        pngChunk('IEND', Buffer.alloc(0)),
    ])
}

/**
 * Crisp 5x7 uppercase/symbol bitmap glyphs.
 * Rendered at 2x scale (or 1.5x/2x) into the 40px-tall 2x buffer and box-downsampled to 1x.
 */
const smallGlyphs = {
    ' ': ['..', '..', '..', '..', '..'],
    A: ['.###.', '#...#', '#####', '#...#', '#...#'],
    B: ['####.', '#...#', '####.', '#...#', '####.'],
    C: ['.####', '#....', '#....', '#....', '.####'],
    D: ['####.', '#...#', '#...#', '#...#', '####.'],
    E: ['#####', '#....', '####.', '#....', '#####'],
    F: ['#####', '#....', '####.', '#....', '#....'],
    G: ['.####', '#....', '#.###', '#...#', '.###.'],
    H: ['#...#', '#...#', '#####', '#...#', '#...#'],
    I: ['###', '.#.', '.#.', '.#.', '###'],
    J: ['..###', '...#.', '...#.', '#..#.', '.##..'],
    K: ['#...#', '#..#.', '###..', '#..#.', '#...#'],
    L: ['#....', '#....', '#....', '#....', '#####'],
    M: ['#...#', '##.##', '#.#.#', '#...#', '#...#'],
    N: ['#...#', '##..#', '#.#.#', '#..##', '#...#'],
    O: ['.###.', '#...#', '#...#', '#...#', '.###.'],
    P: ['####.', '#...#', '####.', '#....', '#....'],
    Q: ['.###.', '#...#', '#.#.#', '#..#.', '.##.#'],
    R: ['####.', '#...#', '####.', '#..#.', '#...#'],
    S: ['.####', '#....', '.###.', '....#', '####.'],
    T: ['#####', '..#..', '..#..', '..#..', '..#..'],
    U: ['#...#', '#...#', '#...#', '#...#', '.###.'],
    V: ['#...#', '#...#', '#...#', '.#.#.', '..#..'],
    W: ['#...#', '#...#', '#.#.#', '##.##', '#...#'],
    X: ['#...#', '.#.#.', '..#..', '.#.#.', '#...#'],
    Y: ['#...#', '.#.#.', '..#..', '..#..', '..#..'],
    Z: ['#####', '...#.', '..#..', '.#...', '#####'],
    '0': ['.###.', '#..##', '#.#.#', '##..#', '.###.'],
    '1': ['.#.', '##.', '.#.', '.#.', '###'],
    '2': ['####.', '....#', '.###.', '#....', '#####'],
    '3': ['####.', '....#', '.###.', '....#', '####.'],
    '4': ['#..#.', '#..#.', '#####', '...#.', '...#.'],
    '5': ['#####', '#....', '####.', '....#', '####.'],
    '6': ['.###.', '#....', '####.', '#...#', '.###.'],
    '7': ['#####', '...#.', '..#..', '.#...', '.#...'],
    '8': ['.###.', '#...#', '.###.', '#...#', '.###.'],
    '9': ['.###.', '#...#', '.####', '....#', '.###.'],
    '%': ['##..#', '##.#.', '..#..', '.#.##', '#..##'],
    '°': ['.##.', '#..#', '.##.', '....', '....'],
    '/': ['...#', '..#.', '.#..', '#...', '....'],
    '.': ['.', '.', '.', '.', '#'],
    '-': ['...', '...', '###', '...', '...'],
    '—': ['.....', '.....', '#####', '.....', '.....'],
    '–': ['....', '....', '####', '....', '....'],
    '+': ['...', '.#.', '###', '.#.', '...'],
    ':': ['.', '#', '.', '#', '.'],
    ',': ['.', '.', '.', '#', '#'],
    '<': ['..#', '.#.', '#..', '.#.', '..#'],
    '>': ['#..', '.#.', '..#', '.#.', '#..'],
    '(': ['.#', '#.', '#.', '#.', '.#'],
    ')': ['#.', '.#', '.#', '.#', '#.'],
    '?': ['###.', '...#', '.##.', '....', '.#..'],
}

/**
 * Crisp 9-row value bitmap glyphs rendered at 2x (18px tall) for 12px semibold menu bar values.
 * Variable width gives natural proportions for digits, %, °C, KiB/s, h/m/s, and em-dash.
 */
const valueGlyphs = {
    ' ': ['..', '..', '..', '..', '..', '..', '..', '..', '..'],
    '0': [
        '.#####.',
        '##...##',
        '##...##',
        '##...##',
        '##...##',
        '##...##',
        '##...##',
        '##...##',
        '.#####.',
    ],
    '1': [
        '..##.',
        '.###.',
        '####.',
        '..##.',
        '..##.',
        '..##.',
        '..##.',
        '..##.',
        '#####',
    ],
    '2': [
        '.#####.',
        '##...##',
        '.....##',
        '....##.',
        '..###..',
        '.##....',
        '##.....',
        '##...##',
        '#######',
    ],
    '3': [
        '.#####.',
        '##...##',
        '.....##',
        '..####.',
        '.....##',
        '.....##',
        '.....##',
        '##...##',
        '.#####.',
    ],
    '4': [
        '...###.',
        '..####.',
        '.##.##.',
        '##..##.',
        '##..##.',
        '#######',
        '....##.',
        '....##.',
        '....##.',
    ],
    '5': [
        '#######',
        '##.....',
        '##.....',
        '######.',
        '.....##',
        '.....##',
        '.....##',
        '##...##',
        '.#####.',
    ],
    '6': [
        '..####.',
        '.##..##',
        '##.....',
        '######.',
        '##...##',
        '##...##',
        '##...##',
        '##...##',
        '.#####.',
    ],
    '7': [
        '#######',
        '##...##',
        '....##.',
        '...##..',
        '...##..',
        '..##...',
        '..##...',
        '..##...',
        '..##...',
    ],
    '8': [
        '.#####.',
        '##...##',
        '##...##',
        '.#####.',
        '##...##',
        '##...##',
        '##...##',
        '##...##',
        '.#####.',
    ],
    '9': [
        '.#####.',
        '##...##',
        '##...##',
        '##...##',
        '.######',
        '.....##',
        '....##.',
        '.##.##.',
        '.####..',
    ],
    '%': [
        '.##....##',
        '#..#..##.',
        '.##..##..',
        '....##...',
        '...##....',
        '..##..##.',
        '.##..#..#',
        '##....##.',
        '.........',
    ],
    '°': [
        '.##.',
        '#..#',
        '#..#',
        '.##.',
        '....',
        '....',
        '....',
        '....',
        '....',
    ],
    '/': [
        '.....##',
        '....##.',
        '...##..',
        '...##..',
        '..##...',
        '.##....',
        '.##....',
        '##.....',
        '.......',
    ],
    '.': [
        '..',
        '..',
        '..',
        '..',
        '..',
        '..',
        '..',
        '##',
        '##',
    ],
    ',': [
        '..',
        '..',
        '..',
        '..',
        '..',
        '..',
        '##',
        '##',
        '#.',
    ],
    '-': [
        '.....',
        '.....',
        '.....',
        '.....',
        '#####',
        '.....',
        '.....',
        '.....',
        '.....',
    ],
    '—': [
        '........',
        '........',
        '........',
        '........',
        '########',
        '........',
        '........',
        '........',
        '........',
    ],
    '–': [
        '......',
        '......',
        '......',
        '......',
        '######',
        '......',
        '......',
        '......',
        '......',
    ],
    '+': [
        '......',
        '......',
        '..##..',
        '..##..',
        '######',
        '..##..',
        '..##..',
        '......',
        '......',
    ],
    ':': [
        '..',
        '..',
        '##',
        '##',
        '..',
        '..',
        '##',
        '##',
        '..',
    ],
    'A': [
        '..###..',
        '.##.##.',
        '##...##',
        '##...##',
        '#######',
        '##...##',
        '##...##',
        '##...##',
        '##...##',
    ],
    'B': [
        '######.',
        '##...##',
        '##...##',
        '######.',
        '##...##',
        '##...##',
        '##...##',
        '##...##',
        '######.',
    ],
    'C': [
        '.#####.',
        '##...##',
        '##.....',
        '##.....',
        '##.....',
        '##.....',
        '##.....',
        '##...##',
        '.#####.',
    ],
    'D': [
        '#####..',
        '##..##.',
        '##...##',
        '##...##',
        '##...##',
        '##...##',
        '##...##',
        '##..##.',
        '#####..',
    ],
    'E': [
        '######',
        '##....',
        '##....',
        '#####.',
        '##....',
        '##....',
        '##....',
        '##....',
        '######',
    ],
    'F': [
        '######',
        '##....',
        '##....',
        '#####.',
        '##....',
        '##....',
        '##....',
        '##....',
        '##....',
    ],
    'G': [
        '.#####.',
        '##...##',
        '##.....',
        '##.....',
        '##.####',
        '##...##',
        '##...##',
        '##...##',
        '.#####.',
    ],
    'H': [
        '##...##',
        '##...##',
        '##...##',
        '#######',
        '##...##',
        '##...##',
        '##...##',
        '##...##',
        '##...##',
    ],
    'I': [
        '####',
        '.##.',
        '.##.',
        '.##.',
        '.##.',
        '.##.',
        '.##.',
        '.##.',
        '####',
    ],
    'K': [
        '##...##',
        '##..##.',
        '##.##..',
        '####...',
        '####...',
        '##.##..',
        '##..##.',
        '##...##',
        '##...##',
    ],
    'M': [
        '##...##',
        '###.###',
        '###.###',
        '##.#.##',
        '##...##',
        '##...##',
        '##...##',
        '##...##',
        '##...##',
    ],
    'P': [
        '######.',
        '##...##',
        '##...##',
        '######.',
        '##.....',
        '##.....',
        '##.....',
        '##.....',
        '##.....',
    ],
    'R': [
        '######.',
        '##...##',
        '##...##',
        '######.',
        '##.##..',
        '##..##.',
        '##...##',
        '##...##',
        '##...##',
    ],
    'S': [
        '.#####.',
        '##...##',
        '##.....',
        '.####..',
        '..####.',
        '.....##',
        '##...##',
        '##...##',
        '.#####.',
    ],
    'T': [
        '######',
        '..##..',
        '..##..',
        '..##..',
        '..##..',
        '..##..',
        '..##..',
        '..##..',
        '..##..',
    ],
    'W': [
        '##...##',
        '##...##',
        '##...##',
        '##...##',
        '##.#.##',
        '##.#.##',
        '###.###',
        '###.###',
        '##...##',
    ],
    'b': [
        '##....',
        '##....',
        '#####.',
        '##..##',
        '##..##',
        '##..##',
        '##..##',
        '##..##',
        '#####.',
    ],
    'd': [
        '....##',
        '....##',
        '.#####',
        '##..##',
        '##..##',
        '##..##',
        '##..##',
        '##..##',
        '.#####',
    ],
    'h': [
        '##....',
        '##....',
        '#####.',
        '##..##',
        '##..##',
        '##..##',
        '##..##',
        '##..##',
        '##..##',
    ],
    'i': [
        '##',
        '..',
        '##',
        '##',
        '##',
        '##',
        '##',
        '##',
        '##',
    ],
    'm': [
        '........',
        '........',
        '###.###.',
        '##.#..##',
        '##.#..##',
        '##.#..##',
        '##.#..##',
        '##.#..##',
        '##.#..##',
    ],
    's': [
        '.....',
        '.....',
        '.####',
        '##...',
        '.###.',
        '...##',
        '####.',
        '.....',
        '.....',
    ],
    'w': [
        '.......',
        '.......',
        '#..#..#',
        '#..#..#',
        '#.#.#.#',
        '##.#.##',
        '##...##',
        '.......',
        '.......',
    ],
    'y': [
        '......',
        '......',
        '##..##',
        '##..##',
        '##..##',
        '.#####',
        '....##',
        '##.##.',
        '.###..',
    ],
    '<': [
        '...##',
        '..##.',
        '.##..',
        '##...',
        '.##..',
        '..##.',
        '...##',
        '.....',
        '.....',
    ],
    '>': [
        '##...',
        '.##..',
        '..##.',
        '...##',
        '..##.',
        '.##..',
        '##...',
        '.....',
        '.....',
    ],
}

function smallGlyphFor(char) {
    return smallGlyphs[char] ?? smallGlyphs[char.toUpperCase()] ?? smallGlyphs[' ']
}

function valueGlyphFor(char) {
    return valueGlyphs[char] ?? valueGlyphs[char.toUpperCase()] ?? valueGlyphs[' ']
}

function measureGlyphRun(text, lookup, glyphScale, tracking) {
    let width = 0
    for (let i = 0; i < text.length; i++) {
        const glyph = lookup(text[i])
        width += glyph[0].length * glyphScale
        if (i < text.length - 1) width += tracking
    }
    return width
}

function blitGlyphRun(alpha, bufferWidth, text, startX, startY, maxX, lookup, glyphScale, tracking, opacity) {
    let x = startX
    for (let i = 0; i < text.length; i++) {
        const glyph = lookup(text[i])
        const gw = glyph[0].length
        for (let gy = 0; gy < glyph.length; gy++) {
            const row = glyph[gy]
            for (let gx = 0; gx < gw; gx++) {
                if (row[gx] !== '#') continue
                for (let sy = 0; sy < glyphScale; sy++) {
                    const py = startY + gy * glyphScale + sy
                    for (let sx = 0; sx < glyphScale; sx++) {
                        const px = x + gx * glyphScale + sx
                        if (px < 0 || px >= maxX || px >= bufferWidth) continue
                        const idx = py * bufferWidth + px
                        if (opacity > alpha[idx]) alpha[idx] = opacity
                    }
                }
            }
        }
        x += gw * glyphScale + tracking
        if (x >= maxX) break
    }
}

/**
 * Downsamples a 2x alpha buffer (2W x 2H) into a 1x alpha buffer (W x H) via 2x2 box averaging.
 */
function downsampleAlpha(src, width2x, height2x) {
    const width1x = width2x >> 1
    const height1x = height2x >> 1
    const dst = new Uint8Array(width1x * height1x)
    for (let y = 0; y < height1x; y++) {
        const r0 = y * 2 * width2x
        const r1 = (y * 2 + 1) * width2x
        const dstRow = y * width1x
        for (let x = 0; x < width1x; x++) {
            const sx = x * 2
            dst[dstRow + x] = (src[r0 + sx] + src[r0 + sx + 1] + src[r1 + sx] + src[r1 + sx + 1] + 2) >> 2
        }
    }
    return dst
}

/**
 * Renders 2-line stacked menu bar readings (label on top, value on bottom) directly to 1x and 2x
 * template PNG buffers without spawning a hidden Chromium BrowserWindow.
 *
 * @param {Array<{ label: string, value: string, percent?: boolean }>} readings
 * @returns {Array<{ scaleFactor: number, width: number, height: number, buffer: Buffer }>}
 */
function renderMenuBarRepresentations(readings) {
    const logicalHeight = 20
    const height2x = logicalHeight * 2
    const columnGap2x = 14
    const maxColumnWidth2x = 180
    const labelScale = 2
    const labelTracking = 2
    const valueScale = 2
    const valueTracking = 2
    const percentWidth2x = measureGlyphRun('100%', valueGlyphFor, valueScale, valueTracking)

    let totalWidth2x = 0
    const columns = readings.map(({ label, value, percent }) => {
        const safeLabel = String(label ?? '')
        const safeValue = String(value ?? '')
        const labelWidth2x = measureGlyphRun(safeLabel, smallGlyphFor, labelScale, labelTracking)
        const valueWidth2x = measureGlyphRun(safeValue, valueGlyphFor, valueScale, valueTracking)
        const columnWidth2x = Math.min(
            maxColumnWidth2x,
            Math.max(labelWidth2x, valueWidth2x, percent ? percentWidth2x : 0),
        )
        const x = totalWidth2x
        totalWidth2x += columnWidth2x + columnGap2x
        return { label: safeLabel, value: safeValue, x, width: columnWidth2x }
    })
    totalWidth2x = Math.max(2, totalWidth2x - columnGap2x)
    const width1x = Math.max(1, Math.ceil(totalWidth2x / 2))
    const width2x = width1x * 2
    const alpha2x = new Uint8Array(width2x * height2x)

    for (const column of columns) {
        const maxX = Math.min(width2x, column.x + column.width)
        // Label row: 5*2 = 10px tall, y=4..13 (logical 2..6.5)
        blitGlyphRun(alpha2x, width2x, column.label, column.x, 4, maxX, smallGlyphFor, labelScale, labelTracking, 220)
        // Value row: 9*2 = 18px tall, y=18..35 (logical 9..17.5)
        blitGlyphRun(alpha2x, width2x, column.value, column.x, 18, maxX, valueGlyphFor, valueScale, valueTracking, 255)
    }

    const alpha1x = downsampleAlpha(alpha2x, width2x, height2x)
    return [
        { scaleFactor: 1, width: width1x, height: logicalHeight, buffer: encodeTemplatePng(width1x, logicalHeight, alpha1x) },
        { scaleFactor: 2, width: width2x, height: height2x, buffer: encodeTemplatePng(width2x, height2x, alpha2x) },
    ]
}

function drawMenuBar(readings) {
    const height = 20
    const labelFont = '500 8px system-ui'
    const valueFont = '600 12px system-ui'
    const canvas = document.createElement('canvas')
    const context = canvas.getContext('2d')
    context.font = valueFont
    const percentWidth = Math.ceil(context.measureText('100%').width)
    let width = 0
    const columns = readings.map(({ label, value, percent }) => {
        context.font = labelFont
        const labelWidth = context.measureText(label).width
        context.font = valueFont
        const valueWidth = context.measureText(value).width
        const columnWidth = Math.min(90, Math.ceil(Math.max(labelWidth, valueWidth, percent ? percentWidth : 0)))
        const x = width
        width += columnWidth + 7
        return { label, value, x, width: columnWidth }
    })
    width = Math.max(1, width - 7)

    return [1, 2].map((scaleFactor) => {
        canvas.width = width * scaleFactor
        canvas.height = height * scaleFactor
        context.scale(scaleFactor, scaleFactor)
        for (const column of columns) {
            context.font = labelFont
            context.fillText(column.label, column.x, 7, column.width)
            context.font = valueFont
            context.fillText(column.value, column.x, 18, column.width)
        }
        return { scaleFactor, dataURL: canvas.toDataURL('image/png') }
    })
}

function createMenuBarImage({ nativeImage, icon, tray }) {
    let latest

    return function update(readings) {
        const key = JSON.stringify(readings)
        if (key === latest) return
        latest = key
        if (readings.length === 0) {
            tray.setImage(icon)
            return
        }
        if (tray.isDestroyed()) return
        try {
            const representations = renderMenuBarRepresentations(readings)
            const image = nativeImage.createEmpty()
            for (const { scaleFactor, buffer } of representations) {
                image.addRepresentation({ scaleFactor, buffer })
            }
            image.setTemplateImage(true)
            tray.setImage(image)
        } catch (error) {
            latest = undefined
            tray.setImage(icon)
            console.error('Could not draw the NodeStats menu bar', error)
        }
    }
}

module.exports = { createMenuBarImage, drawMenuBar, renderMenuBarRepresentations }
