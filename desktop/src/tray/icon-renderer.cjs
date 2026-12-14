/* eslint-disable @typescript-eslint/no-require-imports -- Electron main process module. */
const { crc32, deflateSync } = require('node:zlib')

const { iconSpecKey } = require('./icon-spec.cjs')
const { logicalIconSize, trayImageScale } = require('./dpi.cjs')

const barWidth = 4
const barGap = 1
const barInset = 1
const trackTop = 1
const trackBottom = 15
const minimumVisibleBar = 1
const badgeCenter = { x: 12.5, y: 3.5 }
const badgeRadius = 3
const badgeSamples = 4
const pngSignature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const maxCachedIcons = 48

const palette = {
    track: [148, 163, 184, 0.38],
    good: [52, 211, 153, 1],
    tempered: [251, 191, 36, 1],
    overloaded: [239, 68, 68, 1],
    unknown: [107, 114, 128, 1],
    stale: [156, 163, 175, 0.85],
    loading: [156, 163, 175, 0.7],
}
const badgeColors = {
    stale: [251, 191, 36, 1],
    offline: [107, 114, 128, 1],
    error: [239, 68, 68, 1],
}

/**
 * Creates a blank premultiplied canvas.
 *
 * @param {number} size Edge length in pixels.
 * @returns {{ size: number, pixels: Float32Array }} A transparent square canvas.
 */
function createCanvas(size) {
    return { size, pixels: new Float32Array(size * size * 4) }
}

/**
 * Blends a color over one pixel with source-over compositing.
 *
 * @param {{ size: number, pixels: Float32Array }} canvas Target canvas.
 * @param {number} index Pixel offset multiplied by four.
 * @param {number[]} color Red, green and blue from 0 to 255 plus alpha from 0 to 1.
 * @param {number} coverage Share of the pixel the shape covers, from 0 to 1.
 */
function blendPixel(canvas, index, color, coverage) {
    const alpha = color[3] * coverage
    if (alpha <= 0) return
    const remaining = 1 - alpha
    const { pixels } = canvas
    pixels[index] = (color[0] / 255) * alpha + pixels[index] * remaining
    pixels[index + 1] = (color[1] / 255) * alpha + pixels[index + 1] * remaining
    pixels[index + 2] = (color[2] / 255) * alpha + pixels[index + 2] * remaining
    pixels[index + 3] = alpha + pixels[index + 3] * remaining
}

/**
 * Fills an axis-aligned rectangle with exact pixel coverage anti-aliasing.
 *
 * @param {{ size: number, pixels: Float32Array }} canvas Target canvas.
 * @param {{ left: number, top: number, right: number, bottom: number }} rect Rectangle in pixel units.
 * @param {number[]} color Red, green and blue from 0 to 255 plus alpha from 0 to 1.
 */
function fillRect(canvas, rect, color) {
    const { size } = canvas
    const firstX = Math.max(0, Math.floor(rect.left))
    const lastX = Math.min(size - 1, Math.ceil(rect.right) - 1)
    const firstY = Math.max(0, Math.floor(rect.top))
    const lastY = Math.min(size - 1, Math.ceil(rect.bottom) - 1)
    for (let y = firstY; y <= lastY; y++) {
        const coverageY = Math.max(0, Math.min(y + 1, rect.bottom) - Math.max(y, rect.top))
        for (let x = firstX; x <= lastX; x++) {
            const coverageX = Math.max(0, Math.min(x + 1, rect.right) - Math.max(x, rect.left))
            blendPixel(canvas, (y * size + x) * 4, color, coverageX * coverageY)
        }
    }
}

/**
 * Fills a disc using a regular grid of samples per pixel.
 *
 * @param {{ size: number, pixels: Float32Array }} canvas Target canvas.
 * @param {{ x: number, y: number, radius: number }} disc Center and radius in pixel units.
 * @param {number[]} color Red, green and blue from 0 to 255 plus alpha from 0 to 1.
 */
function fillDisc(canvas, disc, color) {
    const { size } = canvas
    const firstX = Math.max(0, Math.floor(disc.x - disc.radius))
    const lastX = Math.min(size - 1, Math.ceil(disc.x + disc.radius))
    const firstY = Math.max(0, Math.floor(disc.y - disc.radius))
    const lastY = Math.min(size - 1, Math.ceil(disc.y + disc.radius))
    const total = badgeSamples * badgeSamples
    for (let y = firstY; y <= lastY; y++) {
        for (let x = firstX; x <= lastX; x++) {
            let inside = 0
            for (let sy = 0; sy < badgeSamples; sy++) {
                for (let sx = 0; sx < badgeSamples; sx++) {
                    const dx = x + (sx + 0.5) / badgeSamples - disc.x
                    const dy = y + (sy + 0.5) / badgeSamples - disc.y
                    if (dx * dx + dy * dy <= disc.radius * disc.radius) inside++
                }
            }
            blendPixel(canvas, (y * size + x) * 4, color, inside / total)
        }
    }
}

/**
 * Picks the color of one bar fill for the icon tone.
 *
 * @param {import('./icon-spec.cjs').IconSpec['tone']} tone Icon tone.
 * @param {import('./icon-spec.cjs').IconBar} bar Bar description.
 * @returns {number[]} The fill color.
 */
function fillColor(tone, bar) {
    return tone === 'stale' ? palette.stale : palette[bar.level]
}

/**
 * Computes the pixel geometry of the three bar tracks.
 *
 * @param {number} size Edge length in pixels.
 * @returns {Array<{ left: number, right: number, top: number, bottom: number }>} Track rectangles in pixel units.
 */
function trackRects(size) {
    const unit = size / logicalIconSize
    return [0, 1, 2].map((index) => {
        const left = (barInset + index * (barWidth + barGap)) * unit
        return { left, right: left + barWidth * unit, top: trackTop * unit, bottom: trackBottom * unit }
    })
}

/**
 * Draws the filled part of a bar.
 *
 * @param {{ size: number, pixels: Float32Array }} canvas Target canvas.
 * @param {{ left: number, right: number, top: number, bottom: number }} track Track rectangle.
 * @param {number} percent Fill percentage from 0 to 100.
 * @param {number[]} color Fill color.
 * @param {number} unit Pixels per logical unit.
 */
function fillBar(canvas, track, percent, color, unit) {
    const full = track.bottom - track.top
    const height = percent > 0 ? Math.max(minimumVisibleBar * unit, (percent / 100) * full) : 0
    if (height > 0) fillRect(canvas, { ...track, top: track.bottom - height }, color)
}

/**
 * Rasterizes an icon description to straight-alpha RGBA pixels.
 *
 * @param {import('./icon-spec.cjs').IconSpec} spec Icon description.
 * @param {number} size Edge length in pixels.
 * @returns {{ width: number, height: number, rgba: Buffer }} The bitmap.
 */
function renderIcon(spec, size) {
    const canvas = createCanvas(size)
    const unit = size / logicalIconSize
    const tracks = trackRects(size)
    tracks.forEach((track) => fillRect(canvas, track, palette.track))
    spec.bars.forEach((bar, index) => {
        if (spec.tone === 'loading') fillBar(canvas, tracks[index], 25, palette.loading, unit)
        else if (bar.value !== null) fillBar(canvas, tracks[index], bar.value, fillColor(spec.tone, bar), unit)
    })
    const badge = badgeColors[spec.tone]
    if (badge) {
        fillDisc(canvas, { x: badgeCenter.x * unit, y: badgeCenter.y * unit, radius: badgeRadius * unit }, badge)
    }
    return { width: size, height: size, rgba: toStraightAlpha(canvas) }
}

/**
 * Converts the premultiplied float canvas to 8-bit straight-alpha RGBA.
 *
 * @param {{ size: number, pixels: Float32Array }} canvas Rendered canvas.
 * @returns {Buffer} RGBA bytes in row-major order.
 */
function toStraightAlpha(canvas) {
    const out = Buffer.alloc(canvas.pixels.length)
    for (let index = 0; index < canvas.pixels.length; index += 4) {
        const alpha = canvas.pixels[index + 3]
        if (alpha > 0) {
            for (let channel = 0; channel < 3; channel++) {
                out[index + channel] = Math.round(Math.min(1, canvas.pixels[index + channel] / alpha) * 255)
            }
        }
        out[index + 3] = Math.round(alpha * 255)
    }
    return out
}

/**
 * Builds one PNG chunk.
 *
 * @param {string} type Four-letter chunk type.
 * @param {Buffer} data Chunk payload.
 * @returns {Buffer} The encoded chunk including length and checksum.
 */
function pngChunk(type, data) {
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data])
    const length = Buffer.alloc(4)
    length.writeUInt32BE(data.length)
    const checksum = Buffer.alloc(4)
    checksum.writeUInt32BE(crc32(body))
    return Buffer.concat([length, body, checksum])
}

/**
 * Encodes RGBA pixels as a PNG file.
 *
 * @param {{ width: number, height: number, rgba: Buffer }} bitmap Rendered bitmap.
 * @returns {Buffer} PNG bytes.
 */
function encodePng({ width, height, rgba }) {
    const header = Buffer.alloc(13)
    header.writeUInt32BE(width, 0)
    header.writeUInt32BE(height, 4)
    header[8] = 8
    header[9] = 6
    const stride = width * 4
    const rows = Buffer.alloc((stride + 1) * height)
    for (let y = 0; y < height; y++) {
        rgba.copy(rows, y * (stride + 1) + 1, y * stride, (y + 1) * stride)
    }
    return Buffer.concat([
        pngSignature,
        pngChunk('IHDR', header),
        pngChunk('IDAT', deflateSync(rows)),
        pngChunk('IEND', Buffer.alloc(0)),
    ])
}

/**
 * Creates a provider that turns icon descriptions into native images and caches them.
 *
 * Identical frames, meaning the same pixel size, display scale and quantized values, are never rendered twice.
 *
 * @param {{ nativeImage: { createFromBuffer(buffer: Buffer, options: { scaleFactor: number }): unknown } }} deps
 * Electron `nativeImage` module.
 * @param {{ render?: typeof renderIcon, maxEntries?: number }} [options] Test seams and cache bound.
 * @returns {{ imageFor(spec: import('./icon-spec.cjs').IconSpec, size: number, scale: number): unknown, size(): number }}
 * The provider.
 */
function createIconProvider({ nativeImage }, { render = renderIcon, maxEntries = maxCachedIcons } = {}) {
    const cache = new Map()
    return {
        imageFor(spec, size, scale) {
            const key = `${size}@${scale}|${iconSpecKey(spec)}`
            const cached = cache.get(key)
            if (cached) {
                cache.delete(key)
                cache.set(key, cached)
                return cached
            }
            const image = nativeImage.createFromBuffer(encodePng(render(spec, size)), {
                scaleFactor: trayImageScale(size),
            })
            cache.set(key, image)
            if (cache.size > maxEntries) cache.delete(cache.keys().next().value)
            return image
        },
        size: () => cache.size,
    }
}

module.exports = { createIconProvider, encodePng, renderIcon }
