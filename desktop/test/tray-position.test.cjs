/* eslint-disable @typescript-eslint/no-require-imports -- Node test for the Electron main process. */
const assert = require('node:assert/strict')
const { test } = require('node:test')

const {
    computePanelBounds,
    detectTaskbarEdge,
    isUsableAnchor,
    nearestEdge,
    pickDisplay,
} = require('../src/tray/panel-position.cjs')

const rect = (x, y, width, height) => ({ x, y, width, height })
const desired = { width: 356, height: 430 }
const fullHd = rect(0, 0, 1920, 1080)

function display(bounds, workArea) {
    return { bounds, workArea }
}

function legacyMacBounds(anchor, area, size) {
    const width = Math.min(size.width, Math.max(1, area.width - 16))
    const height = Math.min(size.height, Math.max(1, area.height - 16))
    const centerX = anchor ? anchor.x + anchor.width / 2 : area.x + area.width / 2
    const top = anchor ? anchor.y + anchor.height + 4 : area.y + (area.height - height) / 2
    return {
        width,
        height,
        x: Math.round(Math.max(area.x + 8, Math.min(area.x + area.width - width - 8, centerX - width / 2))),
        y: Math.round(Math.max(area.y, Math.min(area.y + area.height - height - 8, top))),
    }
}

test('the taskbar edge is the thickest reserved band of the display', () => {
    assert.equal(detectTaskbarEdge(fullHd, rect(0, 0, 1920, 1040)), 'bottom')
    assert.equal(detectTaskbarEdge(fullHd, rect(0, 40, 1920, 1040)), 'top')
    assert.equal(detectTaskbarEdge(fullHd, rect(60, 0, 1860, 1080)), 'left')
    assert.equal(detectTaskbarEdge(fullHd, rect(0, 0, 1860, 1080)), 'right')
    assert.equal(detectTaskbarEdge(fullHd, fullHd), null)
    assert.equal(detectTaskbarEdge(fullHd, rect(0, 0, 1920, 1074)), null)
    assert.equal(detectTaskbarEdge(fullHd, rect(0, 24, 1920, 1016)), 'bottom')
})

test('the nearest edge resolves ties to the bottom and follows the anchor', () => {
    assert.equal(nearestEdge(rect(960, 540, 0, 0), fullHd), 'bottom')
    assert.equal(nearestEdge(rect(1700, 1050, 24, 30), fullHd), 'bottom')
    assert.equal(nearestEdge(rect(1700, 4, 24, 20), fullHd), 'top')
    assert.equal(nearestEdge(rect(4, 500, 20, 24), fullHd), 'left')
    assert.equal(nearestEdge(rect(1896, 500, 20, 24), fullHd), 'right')
})

test('empty or missing rectangles are not usable anchors', () => {
    assert.equal(isUsableAnchor(null), false)
    assert.equal(isUsableAnchor(undefined), false)
    assert.equal(isUsableAnchor(rect(0, 0, 0, 0)), false)
    assert.equal(isUsableAnchor(rect(10, 10, 24, 0)), false)
    assert.equal(isUsableAnchor(rect(10, 10, 24, 24)), true)
})

test('macOS placement matches the native popover math for many anchors and sizes', () => {
    const areas = [rect(0, 25, 1440, 875), rect(-1920, 25, 1920, 1055), rect(1440, 0, 2560, 1415)]
    const anchors = [rect(1200, 0, 40, 24), rect(5, 0, 40, 24), rect(1430, 0, 40, 24), null]
    for (const area of areas) {
        for (const anchor of anchors) {
            for (const size of [desired, { width: 320, height: 2000 }, { width: 9000, height: 20 }]) {
                const bounds = computePanelBounds({
                    platform: 'darwin',
                    anchor,
                    display: display(area, area),
                    desired: size,
                })
                assert.deepEqual(bounds, legacyMacBounds(anchor, area, size))
            }
        }
    }
})

test('Windows docks the panel above a bottom taskbar and centers it on the tray icon', () => {
    const bounds = computePanelBounds({
        platform: 'win32',
        anchor: rect(1500, 1050, 24, 30),
        display: display(fullHd, rect(0, 0, 1920, 1040)),
        desired,
    })
    assert.deepEqual(bounds, { width: 356, height: 430, x: 1334, y: 602 })
    assert.ok(bounds.y + bounds.height <= 1040 - 8)
})

test('Windows keeps the panel inside the work area when the icon sits at the right edge', () => {
    const bounds = computePanelBounds({
        platform: 'win32',
        anchor: rect(1890, 1050, 24, 30),
        display: display(fullHd, rect(0, 0, 1920, 1040)),
        desired,
    })
    assert.equal(bounds.x, 1920 - 356 - 8)
    assert.equal(bounds.y, 1040 - 430 - 8)
})

test('Windows handles a taskbar moved to the top, left or right', () => {
    const top = computePanelBounds({
        platform: 'win32',
        anchor: rect(1700, 4, 24, 30),
        display: display(fullHd, rect(0, 48, 1920, 1032)),
        desired,
    })
    assert.equal(top.y, 48 + 8)
    const left = computePanelBounds({
        platform: 'win32',
        anchor: rect(10, 900, 40, 40),
        display: display(fullHd, rect(60, 0, 1860, 1080)),
        desired,
    })
    assert.equal(left.x, 60 + 8)
    assert.equal(left.y, 1080 - 8 - 430)
    const right = computePanelBounds({
        platform: 'win32',
        anchor: rect(1870, 20, 40, 40),
        display: display(fullHd, rect(0, 0, 1860, 1080)),
        desired,
    })
    assert.equal(right.x, 1860 - 356 - 8)
    assert.equal(right.y, 8)
})

test('a secondary display keeps its own origin, including negative coordinates', () => {
    const right = computePanelBounds({
        platform: 'win32',
        anchor: rect(3700, 1050, 24, 30),
        display: display(rect(1920, 0, 1920, 1080), rect(1920, 0, 1920, 1040)),
        desired,
    })
    assert.equal(right.x, 3840 - 356 - 8)
    assert.equal(right.y, 1040 - 430 - 8)
    const left = computePanelBounds({
        platform: 'win32',
        anchor: rect(-1000, 1050, 24, 30),
        display: display(rect(-1920, 0, 1920, 1080), rect(-1920, 0, 1920, 1040)),
        desired,
    })
    assert.equal(left.x, -1000 + 12 - 178)
    assert.ok(left.x >= -1920 + 8 && left.x + left.width <= -8)
})

test('an auto-hidden taskbar docks the panel to the edge nearest to the icon', () => {
    const bottom = computePanelBounds({
        platform: 'win32',
        anchor: rect(1500, 1056, 24, 24),
        display: display(fullHd, fullHd),
        desired,
    })
    assert.equal(bottom.y, 1080 - 430 - 8)
    const top = computePanelBounds({
        platform: 'win32',
        anchor: rect(1500, 0, 24, 24),
        display: display(fullHd, fullHd),
        desired,
    })
    assert.equal(top.y, 8)
})

test('without an anchor the panel opens in the lower right corner', () => {
    for (const anchor of [null, rect(0, 0, 0, 0)]) {
        const bounds = computePanelBounds({
            platform: 'win32',
            anchor,
            display: display(fullHd, rect(0, 0, 1920, 1040)),
            desired,
        })
        assert.deepEqual(bounds, { width: 356, height: 430, x: 1920 - 356 - 8, y: 1040 - 430 - 8 })
    }
})

test('fractional high DPI coordinates round to whole pixels and stay inside the display', () => {
    const area = rect(0, 0, 1536, 816)
    const bounds = computePanelBounds({
        platform: 'win32',
        anchor: rect(1380.8, 826.4, 19.2, 24),
        display: display(rect(0, 0, 1536, 864), area),
        desired,
    })
    assert.ok(Number.isInteger(bounds.x) && Number.isInteger(bounds.y))
    assert.ok(bounds.x >= 8 && bounds.x + bounds.width <= 1536 - 8)
    assert.equal(bounds.y, 816 - 430 - 8)
})

test('a small work area shrinks the panel instead of overflowing', () => {
    const area = rect(0, 0, 300, 200)
    const bounds = computePanelBounds({
        platform: 'win32',
        anchor: rect(250, 190, 20, 10),
        display: display(rect(0, 0, 300, 240), area),
        desired,
    })
    assert.equal(bounds.width, 284)
    assert.equal(bounds.height, 184)
    assert.ok(bounds.x >= 8 && bounds.x + bounds.width <= 292)
    assert.ok(bounds.y >= 8 && bounds.y + bounds.height <= 192)
})

test('Linux uses the same edge logic with a cursor anchor', () => {
    const bounds = computePanelBounds({
        platform: 'linux',
        anchor: rect(1800, 12, 1, 1),
        display: display(fullHd, rect(0, 32, 1920, 1048)),
        desired,
    })
    assert.equal(bounds.y, 32 + 8)
    assert.equal(bounds.x, 1920 - 356 - 8)
})

test('the display is chosen from the anchor, or from the cursor when the anchor is unusable', () => {
    const primary = display(fullHd, fullHd)
    const secondary = display(rect(1920, 0, 1920, 1080), rect(1920, 0, 1920, 1080))
    const calls = []
    const screen = {
        getDisplayMatching: (anchor) => {
            calls.push(['matching', anchor.x])
            return anchor.x >= 1920 ? secondary : primary
        },
        getDisplayNearestPoint: (point) => {
            calls.push(['nearest', point.x])
            return point.x >= 1920 ? secondary : primary
        },
        getCursorScreenPoint: () => ({ x: 2500, y: 100 }),
    }
    assert.equal(pickDisplay(screen, rect(2000, 1050, 24, 24)), secondary)
    assert.equal(pickDisplay(screen, rect(100, 1050, 24, 24)), primary)
    assert.equal(pickDisplay(screen, rect(0, 0, 0, 0)), secondary)
    assert.equal(pickDisplay(screen, null), secondary)
    assert.deepEqual(calls, [
        ['matching', 2000],
        ['matching', 100],
        ['nearest', 2500],
        ['nearest', 2500],
    ])
})
