/**
 * Keeps the quick panel renderer idle while its window is hidden.
 *
 * The tray host reports every show and hide. While hidden the lifecycle defers incoming snapshots, stops the
 * registered effects (observers, timers, animations) and marks the page as suspended. When the window opens again
 * the effects restart and exactly one snapshot, the latest one, is applied.
 *
 * @param {object} options Lifecycle collaborators.
 * @param {(state: object) => void} options.apply Renders one snapshot into the page.
 * @param {(suspended: boolean) => void} options.setSuspended Marks the page as suspended or active.
 * @returns {{
 *   receive(state: object): void,
 *   setVisible(visible: boolean): void,
 *   addEffect(effect: { start(): void, stop(): void }): void,
 *   isVisible(): boolean,
 * }} The lifecycle controller.
 */
window.createPanelLifecycle = function createPanelLifecycle({ apply, setSuspended }) {
    const effects = []
    let visible = false
    let deferred = null

    setSuspended(true)

    /**
     * Registers an effect that runs only while the panel is visible. An effect added while visible starts at once.
     *
     * @param {{ start(): void, stop(): void }} effect Idempotent start and stop handlers.
     */
    function addEffect(effect) {
        effects.push(effect)
        if (visible) effect.start()
    }

    /**
     * Applies or defers a snapshot depending on the visibility of the window.
     *
     * @param {object} state Presented panel state.
     */
    function receive(state) {
        if (!state || typeof state !== 'object') return
        if (visible) apply(state)
        else deferred = state
    }

    /**
     * Resumes or suspends the page. Repeated calls with the same value are ignored.
     *
     * @param {boolean} next Whether the panel window is currently shown.
     */
    function setVisible(next) {
        if (typeof next !== 'boolean' || next === visible) return
        visible = next
        if (!next) {
            for (const effect of [...effects].reverse()) effect.stop()
            setSuspended(true)
            return
        }
        setSuspended(false)
        const pending = deferred
        deferred = null
        if (pending) apply(pending)
        for (const effect of effects) effect.start()
    }

    return { receive, setVisible, addEffect, isVisible: () => visible }
}
