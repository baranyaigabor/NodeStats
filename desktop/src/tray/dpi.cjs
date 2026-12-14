const logicalIconSize = 16
const minIconPixels = 16
const maxIconPixels = 32

/**
 * Chooses the pixel size of the tray icon for a display scale factor.
 *
 * @param {number} scaleFactor Device pixel ratio of the display that hosts the tray, for example 1.25 or 2.
 * @returns {number} Edge length in pixels, between 16 and 32.
 */
function trayIconPixels(scaleFactor) {
    const scale = Number.isFinite(scaleFactor) && scaleFactor > 0 ? scaleFactor : 1
    return Math.min(maxIconPixels, Math.max(minIconPixels, Math.round(logicalIconSize * scale)))
}

/**
 * Computes the image scale factor that makes a bitmap of `pixels` cover the logical 16 by 16 tray slot.
 *
 * @param {number} pixels Edge length of the rendered bitmap.
 * @returns {number} Scale factor to hand to `nativeImage.createFromBuffer`.
 */
function trayImageScale(pixels) {
    return pixels / logicalIconSize
}

/**
 * Reads the scale factor of the display that hosts the tray, which is always the primary display.
 *
 * @param {{ getPrimaryDisplay(): { scaleFactor: number } }} screen Electron `screen` module.
 * @returns {number} The primary display scale factor, or one when it cannot be read.
 */
function primaryScaleFactor(screen) {
    const scale = screen.getPrimaryDisplay()?.scaleFactor
    return Number.isFinite(scale) && scale > 0 ? scale : 1
}

module.exports = { logicalIconSize, primaryScaleFactor, trayIconPixels, trayImageScale }
