function createWindowMotion(window, prefersReducedMotion) {
    let visible = window.isVisible()
    let timer
    window.once('closed', () => clearTimeout(timer))

    function setVisible(next) {
        if (window.isDestroyed()) return
        if (next && window.isMinimized()) window.restore()
        if (next === visible && (!next || window.isVisible())) return
        visible = next
        clearTimeout(timer)

        if (process.platform === 'linux' || prefersReducedMotion()) {
            window.setOpacity(1)
            if (next) window.show()
            else window.hide()
            return
        }

        const initial = window.isVisible() ? window.getOpacity() : 0
        const target = next ? 1 : 0
        const duration = (next ? 160 : 120) * Math.abs(target - initial)
        if (next && !window.isVisible()) {
            window.setOpacity(initial)
            window.show()
        }
        const startedAt = performance.now()
        function frame() {
            if (window.isDestroyed()) return
            const progress = duration ? Math.min(1, (performance.now() - startedAt) / duration) : 1
            const eased = 1 - (1 - progress) ** 3
            window.setOpacity(initial + (target - initial) * eased)
            if (progress < 1) timer = setTimeout(frame, 16)
            else if (!next) window.hide()
        }
        frame()
    }

    return { show: () => setVisible(true), hide: () => setVisible(false), isOpen: () => visible }
}

module.exports = { createWindowMotion }
