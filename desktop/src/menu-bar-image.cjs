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

function createMenuBarImage({ nativeImage, BrowserWindow, icon, tray }) {
    let view
    let loaded
    let latest
    let pending = Promise.resolve()

    return function update(readings) {
        const key = JSON.stringify(readings)
        if (key === latest) return
        latest = key
        if (readings.length === 0) {
            tray.setImage(icon)
            return
        }

        pending = pending
            .then(async () => {
                if (key !== latest || tray.isDestroyed()) return
                if (!view || view.isDestroyed()) {
                    // Keep the canvas painted while the private renderer is hidden.
                    view = new BrowserWindow({
                        show: false,
                        width: 1,
                        height: 1,
                        webPreferences: { sandbox: true, contextIsolation: true, backgroundThrottling: false },
                    })
                    const { webContents: renderer } = view
                    const window = view
                    renderer.once('render-process-gone', () => window.destroy())
                    loaded = view.loadURL('data:text/html,<!doctype html><title>NodeStats menu bar</title>')
                }
                await loaded
                const representations = await view.webContents.executeJavaScript(`(${drawMenuBar})(${key})`)
                if (key !== latest || tray.isDestroyed()) return
                const image = nativeImage.createEmpty()
                for (const representation of representations) image.addRepresentation(representation)
                image.setTemplateImage(true)
                tray.setImage(image)
            })
            .catch((error) => {
                if (view && !view.isDestroyed()) view.destroy()
                view = undefined
                if (key !== latest || tray.isDestroyed()) return
                latest = undefined
                tray.setImage(icon)
                console.error('Could not draw the NodeStats menu bar', error)
            })
    }
}

module.exports = { createMenuBarImage, drawMenuBar }
