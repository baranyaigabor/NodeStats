const hudUnsupported = 'The Mini HUD is not available on this system.'
const snoozeUnavailable = 'Snoozing alerts from the quick panel is not available right now.'
const snoozeAllTitle = 'Pause all alerts for 1 hour'
const focusFields = ['action', 'id', 'pid', 'started', 'target', 'sort']

/**
 * Identifies a control across re-renders so that keyboard focus can be restored on the rebuilt element.
 *
 * @param {Record<string, string | undefined>} data The `data-*` values of a control.
 * @returns {string} A key that is stable for the same logical control.
 */
function focusKey(data) {
    return focusFields.map((field) => data[field] ?? '').join('|')
}

/**
 * Tells whether the pending confirmation still refers to something the latest details list.
 *
 * @param {object | null} details Presented details of the open card.
 * @param {{ kind: string, pid?: number, started?: string, target?: string } | null} confirm Pending confirmation.
 * @returns {boolean} Whether the confirmation can stay open.
 */
function confirmationHolds(details, confirm) {
    if (!confirm || !details || details.status !== 'ready') return false
    if (confirm.kind === 'restart') return Boolean(details.workloads?.failed.some(({ id }) => id === confirm.target))
    const lists = [details.processes?.byCpu ?? [], details.processes?.byMemory ?? []].flat()
    return lists.some(({ pid, started }) => pid === confirm.pid && started === confirm.started)
}

/**
 * Builds the static frame of the quick panel: header, node list and footer.
 *
 * @returns {{ root: HTMLElement, parts: Record<string, HTMLElement> }} The root element and the parts that change.
 */
function buildFrame() {
    const { element, actionButton } = window.nodeStatsPanelRows
    const logo = document.createElement('img')
    logo.src = '/logo.svg'
    logo.width = 32
    logo.height = 32
    logo.alt = ''
    const alert = element('span', 'alert-dot header-alert')
    alert.setAttribute('role', 'img')
    alert.setAttribute('aria-label', 'Active alerts')
    alert.title = 'Active alerts'
    alert.hidden = true
    const arrow = element('span', '', '↗')
    arrow.setAttribute('aria-hidden', 'true')
    const open = actionButton('open', 'Open Dashboard ', 'workspace')
    open.append(arrow)
    const header = element('header', '')
    header.append(logo, element('h1', '', 'NodeStats'), alert, open)

    const hint = element('p', '', 'Loading nodes…')
    hint.id = 'hint'
    hint.setAttribute('role', 'status')
    const nodes = element('ul', '')
    nodes.id = 'nodes'
    const list = element('div', 'panel-list')
    list.append(hint, nodes)
    const main = element('main', '')
    main.setAttribute('aria-label', 'Nodes')
    main.append(list)

    const hud = actionButton('hud-switch', '', 'hud')
    hud.setAttribute('role', 'switch')
    hud.append(element('span', 'switch-track'), element('span', 'switch-text', 'Mini HUD'))
    const view = actionButton('view-toggle', '', 'view')
    const snooze = actionButton('snooze', 'Snooze 1h', 'snooze')
    const notice = element('p', 'notice snooze-notice')
    notice.hidden = true
    const footer = element('footer', 'panel-footer')
    footer.append(notice, hud, view, snooze)

    const root = element('div', 'quick-view')
    root.append(header, main, footer)
    return { root, parts: { alert, hint, nodes, hud, view, snooze, notice } }
}

/**
 * Mounts the quick panel into a host element.
 *
 * @param {HTMLElement} host Element that receives the panel.
 * @param {{
 *   action(action: string, id?: string): void,
 *   intent(intent: object): void,
 *   close(): void,
 * }} bridge Calls into the Electron main process.
 * @returns {{
 *   render(state: object): void,
 *   showDetails(details: object | null): void,
 *   reset(): void,
 *   refresh(): void,
 * }} Renderer. `reset` drops the local view state while the panel is hidden and `refresh` redraws once on reopen.
 */
window.mountNodeStatsPanel = function mountNodeStatsPanel(host, bridge) {
    const rows = window.nodeStatsPanelRows
    const { root, parts } = buildFrame()
    host.replaceChildren(root)
    const view = { expanded: null, details: null, sort: 'cpu', confirm: null, showAll: false, trigger: '', focus: '' }
    let state = null
    let stale = false

    function collapse() {
        view.expanded = null
        view.details = null
        view.confirm = null
    }

    function findNode(id) {
        return state?.nodes.find((node) => node.id === id)
    }

    function renderFooter(next) {
        parts.alert.hidden = !next.alertActive
        const { supported, running } = next.hud ?? { supported: false, running: false }
        parts.hud.setAttribute('aria-checked', String(running))
        parts.hud.disabled = !supported
        parts.hud.title = supported ? 'Show or hide the Mini HUD' : hudUnsupported
        const filtered = next.pins.length > 0 && next.nodes.length > next.pins.length
        parts.view.hidden = !filtered
        parts.view.textContent = view.showAll ? 'Show pinned' : `Show all (${next.nodes.length})`
        parts.view.setAttribute('aria-pressed', String(view.showAll))
        parts.snooze.disabled = !next.snoozeAvailable
        parts.snooze.title = next.snoozeAvailable ? snoozeTitle(findNode(view.expanded)) : snoozeUnavailable
        renderSnoozeNotice(next.snoozeNotice)
    }

    function snoozeTitle(node) {
        return node ? `Pause alerts of ${node.name} for 1 hour` : snoozeAllTitle
    }

    function renderSnoozeNotice(notice) {
        parts.notice.hidden = !notice
        parts.notice.textContent = notice?.text ?? ''
        if (notice) parts.notice.dataset.tone = notice.tone
        else delete parts.notice.dataset.tone
        parts.notice.setAttribute('role', notice?.tone === 'error' ? 'alert' : 'status')
    }

    function hintText({ phase }, visibleCount, total) {
        if (phase === 'loading') return 'Loading nodes…'
        if (phase === 'error') return 'Could not refresh nodes.'
        if (visibleCount) return ''
        return total ? 'No pinned nodes.' : 'No monitored nodes.'
    }

    function restoreFocus(key) {
        if (!key) return
        const target = [...parts.nodes.querySelectorAll('button')].find((button) => focusKey(button.dataset) === key)
        target?.focus({ preventScroll: true })
    }

    function render(next) {
        state = next
        stale = false
        root.style.fontSize = next.hudFontSize + 'px'
        const items = rows.visibleNodes(next, view.showAll)
        if (view.expanded && !items.some(({ id }) => id === view.expanded)) {
            collapse()
            bridge.intent({ kind: 'details', nodeId: null })
        }
        const active = document.activeElement
        const keep = view.focus || (active && parts.nodes.contains(active) ? focusKey(active.dataset) : '')
        view.focus = ''
        parts.nodes.replaceChildren(...items.map((node) => rows.row(node, next, view)))
        restoreFocus(keep)
        const message = hintText(next, items.length, next.nodes.length)
        if (parts.hint.textContent !== message) parts.hint.textContent = message
        parts.hint.hidden = !message
        renderFooter(next)
    }

    function redraw() {
        if (state) render(state)
    }

    function toggleCard(id) {
        const opening = view.expanded !== id
        collapse()
        if (opening) view.expanded = id
        view.focus = focusKey({ action: 'toggle', id })
        redraw()
        bridge.intent({ kind: 'details', nodeId: opening ? id : null })
    }

    function ask(confirm, trigger) {
        view.confirm = confirm
        view.trigger = trigger
        view.focus = focusKey({ action: 'cancel' })
        redraw()
    }

    function dismiss() {
        view.confirm = null
        view.focus = view.trigger
        redraw()
    }

    function accept() {
        const { confirm, expanded } = view
        if (!confirm || !expanded) return
        if (confirm.kind === 'kill')
            bridge.intent({ kind: 'kill', nodeId: expanded, pid: confirm.pid, started: confirm.started })
        else bridge.intent({ kind: 'restart', nodeId: expanded, target: confirm.target })
        dismiss()
    }

    function togglePin(id) {
        const node = findNode(id)
        if (node) bridge.intent({ kind: 'pin', nodeId: id, pinned: !node.pinned })
    }

    const handlers = {
        toggle: ({ id }) => toggleCard(id),
        node: ({ id }) => bridge.action('node', id),
        pin: ({ id }) => togglePin(id),
        sort: ({ sort }) => {
            view.sort = sort === 'memory' ? 'memory' : 'cpu'
            redraw()
        },
        kill: (data) => ask({ kind: 'kill', pid: Number(data.pid), started: data.started }, focusKey(data)),
        restart: (data) => ask({ kind: 'restart', target: data.target }, focusKey(data)),
        confirm: accept,
        cancel: dismiss,
        hud: () => bridge.intent({ kind: 'hud' }),
        snooze: () => bridge.intent(view.expanded ? { kind: 'snooze', nodeId: view.expanded } : { kind: 'snooze' }),
        view: () => {
            view.showAll = !view.showAll
            redraw()
        },
    }

    root.addEventListener('click', (event) => {
        const control = event.target.closest('button[data-action]')
        if (!control || control.disabled) return
        const handler = handlers[control.dataset.action]
        if (handler) handler(control.dataset)
        else bridge.action(control.dataset.action, control.dataset.id)
    })
    root.addEventListener('keydown', (event) => {
        if (event.key !== 'Escape') return
        if (view.confirm) dismiss()
        else bridge.close()
    })

    return {
        render,
        showDetails(details) {
            if (details && details.nodeId !== view.expanded) return
            view.details = details
            if (!confirmationHolds(details, view.confirm)) view.confirm = null
            redraw()
        },
        reset() {
            stale = view.expanded !== null || view.showAll || view.sort !== 'cpu'
            collapse()
            view.showAll = false
            view.sort = 'cpu'
        },
        refresh() {
            if (stale) redraw()
        },
    }
}

if (window.nodeStatsPanel) {
    const panel = window.mountNodeStatsPanel(document.querySelector('#panel'), window.nodeStatsPanel)
    const sections = document.querySelectorAll('.quick-view header, .panel-list, .quick-view footer')
    function fitPanel() {
        const height = Array.from(sections).reduce(
            (total, section) => total + section.getBoundingClientRect().height,
            0,
        )
        window.nodeStatsPanel.resize(Math.ceil(height))
    }
    const observer = new ResizeObserver(fitPanel)
    const lifecycle = window.createPanelLifecycle({
        apply(state) {
            panel.render(state)
            fitPanel()
        },
        setSuspended: (suspended) => document.body.classList.toggle('panel-suspended', suspended),
    })
    lifecycle.addEffect({
        start() {
            for (const section of sections) observer.observe(section)
            panel.refresh()
        },
        stop() {
            observer.disconnect()
            panel.reset()
        },
    })
    window.nodeStatsPanel.onState(lifecycle.receive)
    window.nodeStatsPanel.onDetails((details) => {
        if (lifecycle.isVisible()) panel.showDetails(details)
    })
    window.nodeStatsPanel.onVisibility(lifecycle.setVisible)
}
