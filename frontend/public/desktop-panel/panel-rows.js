/**
 * Builds the node rows and the expandable detail view of the quick panel.
 *
 * The functions only turn presented state into DOM. They hold no state of their own, so the panel can rebuild a row
 * from the latest snapshot at any time without losing what the user opened.
 */
;(function definePanelRows() {
    const killTitle = 'Force quit this process'
    const notQuittable = 'This process cannot be force quit.'
    const actionInProgress = 'Another action is in progress.'
    const restartTitle = 'Restart this workload'
    const notRestartable = 'This workload cannot be restarted from here.'
    const sorts = [
        { key: 'cpu', label: 'CPU', list: 'byCpu' },
        { key: 'memory', label: 'RAM', list: 'byMemory' },
    ]

    /**
     * Creates an element with a class and optional text.
     *
     * @param {string} tag Tag name.
     * @param {string} className Class list.
     * @param {string} [text] Text content.
     * @returns {HTMLElement} The element.
     */
    function element(tag, className, text) {
        const item = document.createElement(tag)
        item.className = className
        if (text) item.textContent = text
        return item
    }

    /**
     * Creates a button that the panel click handler recognizes by its action.
     *
     * @param {string} className Class list.
     * @param {string} text Visible label.
     * @param {string} action Value of `data-action`.
     * @param {Record<string, string>} [data] Additional `data-*` values.
     * @returns {HTMLButtonElement} The button.
     */
    function actionButton(className, text, action, data = {}) {
        const button = element('button', className, text)
        button.type = 'button'
        button.dataset.action = action
        Object.assign(button.dataset, data)
        return button
    }

    /**
     * Disables a button together with the reason that is shown as its tooltip.
     *
     * @param {HTMLButtonElement} button The button.
     * @param {string} reason Why the button is disabled, empty when it is enabled.
     * @param {string} enabledTitle Tooltip of the enabled button.
     */
    function applyAvailability(button, reason, enabledTitle) {
        button.disabled = reason !== ''
        button.title = reason || enabledTitle
    }

    /**
     * Picks the first reason that disables an action.
     *
     * @param {...string} reasons Candidate reasons, empty when not applicable.
     * @returns {string} The first non-empty reason, or an empty string.
     */
    function firstReason(...reasons) {
        return reasons.find((reason) => reason) ?? ''
    }

    /**
     * Selects the nodes the list shows. A panel with pins shows only the pinned nodes until the user asks for all.
     *
     * @param {{ nodes: object[], pins: string[] }} state Presented panel state.
     * @param {boolean} showAll Whether the user expanded the list to every node.
     * @returns {object[]} The visible nodes in display order.
     */
    function visibleNodes(state, showAll) {
        if (showAll || state.pins.length === 0) return state.nodes
        return state.nodes.filter((node) => node.pinned)
    }

    /**
     * @param {object} node Presented node.
     * @param {boolean} expanded Whether the card is open.
     * @returns {HTMLButtonElement} The chevron that opens or closes the card.
     */
    function chevron(node, expanded) {
        const button = actionButton('chevron', '', 'toggle', { id: node.id })
        button.setAttribute('aria-expanded', String(expanded))
        button.setAttribute('aria-controls', 'details-' + node.id)
        button.setAttribute('aria-label', (expanded ? 'Hide details for ' : 'Show details for ') + node.name)
        button.append(element('span', 'chevron-icon'))
        return button
    }

    /**
     * @param {object} node Presented node.
     * @param {{ pins: string[], pinLimit: number }} state Presented panel state.
     * @returns {HTMLButtonElement} The pin toggle, disabled when the pin limit is reached.
     */
    function pinButton(node, state) {
        const full = !node.pinned && state.pins.length >= state.pinLimit
        const button = actionButton('pin', node.pinned ? 'Pinned' : 'Pin', 'pin', { id: node.id })
        button.setAttribute('aria-pressed', String(node.pinned))
        button.setAttribute('aria-label', (node.pinned ? 'Unpin ' : 'Pin ') + node.name)
        applyAvailability(
            button,
            full ? `Up to ${state.pinLimit} nodes can be pinned.` : '',
            node.pinned ? 'Unpin this node' : 'Pin this node',
        )
        return button
    }

    /**
     * @param {object} node Presented node.
     * @param {{ pins: string[], pinLimit: number }} state Presented panel state.
     * @returns {HTMLElement} Heading with the favorite star, the name link, the alert dot, the status and the pin.
     */
    function heading(node, state) {
        const header = element('span', 'node-heading')
        if (node.favorite) {
            const star = element('span', 'favorite', '★')
            star.setAttribute('aria-label', 'Favorite')
            header.append(star)
        }
        const link = actionButton('node-name', node.name, 'node', { id: node.id })
        link.title = 'Open ' + node.name + ' in the dashboard'
        header.append(link)
        if (node.alerting) {
            const dot = element('span', 'alert-dot')
            dot.setAttribute('role', 'img')
            dot.setAttribute('aria-label', 'Active alert')
            header.append(dot)
        }
        const status = element('span', 'state' + (node.status === 'Live' ? ' live' : ''), node.statusText)
        header.append(status, pinButton(node, state))
        return header
    }

    /**
     * @param {object} node Presented node.
     * @param {{ id: string, label: string }[]} metrics Selected metrics.
     * @returns {HTMLElement} The metric grid.
     */
    function metricGrid(node, metrics) {
        const grid = element('span', 'metrics')
        for (const { id, label } of metrics) {
            const { text, percent, level } = node.readings[id]
            const metric = element('span', 'metric')
            metric.dataset.metric = id
            metric.dataset.level = level
            const title = element('span', 'metric-label')
            title.append(element('span', '', label), element('strong', '', text))
            metric.append(title)
            if (percent != null) {
                const bar = document.createElement('progress')
                bar.setAttribute('aria-hidden', 'true')
                bar.max = 100
                bar.value = percent
                metric.append(bar)
            }
            grid.append(metric)
        }
        return grid
    }

    /**
     * Builds the confirmation strip that replaces a Kill or Restart click until it is confirmed or cancelled.
     *
     * @param {string} question Title of the confirmation.
     * @param {string} detail Consequence of the action.
     * @param {string} confirmLabel Label of the confirming button.
     * @returns {HTMLElement} The strip.
     */
    function confirmation(question, detail, confirmLabel) {
        const strip = element('div', 'confirm')
        strip.setAttribute('role', 'alertdialog')
        strip.setAttribute('aria-label', question)
        const buttons = element('span', 'confirm-actions')
        buttons.append(
            actionButton('confirm-cancel', 'Cancel', 'cancel'),
            actionButton('confirm-accept danger', confirmLabel, 'confirm'),
        )
        strip.append(element('strong', '', question), element('span', 'confirm-detail', detail), buttons)
        return strip
    }

    /**
     * @param {object} process Presented process row.
     * @param {{ reason: string, busy: boolean }} section Availability of process actions.
     * @param {{ kind: string, pid?: number, started?: string } | null} confirm The open confirmation.
     * @returns {HTMLElement} The list item of one process.
     */
    function processItem(process, section, confirm) {
        const entry = element('li', 'process')
        const name = element('span', 'process-name', process.name)
        name.title = 'PID ' + process.pid
        const kill = actionButton('danger', 'Kill', 'kill', { pid: String(process.pid), started: process.started })
        kill.setAttribute('aria-label', `Kill ${process.name}, PID ${process.pid}`)
        applyAvailability(
            kill,
            firstReason(section.reason, process.canQuit ? '' : notQuittable, section.busy ? actionInProgress : ''),
            killTitle,
        )
        entry.append(
            name,
            element('span', 'process-cpu', process.cpuText),
            element('span', 'process-memory', process.memoryText),
            kill,
        )
        const pending = confirm?.kind === 'kill' && confirm.pid === process.pid && confirm.started === process.started
        if (pending) {
            entry.append(
                confirmation(
                    `Force quit ${process.name}?`,
                    `This will stop PID ${process.pid} immediately. Unsaved work may be lost.`,
                    'Force quit',
                ),
            )
        }
        return entry
    }

    /**
     * @param {string} sort Selected sort key.
     * @returns {HTMLElement} The CPU and RAM switch above the process list.
     */
    function sortSwitch(sort) {
        const group = element('span', 'segmented')
        group.setAttribute('role', 'group')
        group.setAttribute('aria-label', 'Order processes by')
        for (const { key, label } of sorts) {
            const button = actionButton('segment', label, 'sort', { sort: key })
            button.setAttribute('aria-pressed', String(key === sort))
            group.append(button)
        }
        return group
    }

    /**
     * @param {object} presented Presented details.
     * @param {{ sort: string, confirm: object | null }} view Local view state.
     * @returns {HTMLElement} The process block.
     */
    function processBlock(presented, view) {
        const block = element('section', 'detail-block')
        const title = element('h2', 'detail-title', 'Top processes')
        title.append(sortSwitch(view.sort))
        block.append(title)
        const list = presented.processes[sorts.find(({ key }) => key === view.sort).list]
        if (presented.processes.reason) block.append(element('p', 'detail-note', presented.processes.reason))
        if (!list.length) {
            block.append(element('p', 'detail-note', 'No processes reported.'))
            return block
        }
        const items = element('ul', 'process-list')
        const section = { reason: presented.processes.reason, busy: presented.busy }
        items.append(...list.map((process) => processItem(process, section, view.confirm)))
        block.append(items)
        return block
    }

    /**
     * @param {object} workload Failed workload.
     * @param {{ reason: string, busy: boolean }} section Availability of workload actions.
     * @param {{ kind: string, target?: string } | null} confirm The open confirmation.
     * @returns {HTMLElement} The list item of one failed workload.
     */
    function workloadItem(workload, section, confirm) {
        const entry = element('li', 'workload')
        const restart = actionButton('restart', 'Restart', 'restart', { target: workload.id })
        restart.setAttribute('aria-label', 'Restart ' + workload.name)
        applyAvailability(
            restart,
            firstReason(
                section.reason,
                workload.canRestart ? '' : notRestartable,
                section.busy ? actionInProgress : '',
            ),
            restartTitle,
        )
        entry.append(
            element('span', 'workload-name', workload.name),
            element('span', 'workload-state', 'Stopped'),
            restart,
        )
        if (confirm?.kind === 'restart' && confirm.target === workload.id) {
            entry.append(
                confirmation(
                    `Restart ${workload.name}?`,
                    'Restarting may interrupt requests or background jobs.',
                    'Restart',
                ),
            )
        }
        return entry
    }

    /**
     * @param {object} presented Presented details.
     * @param {{ confirm: object | null }} view Local view state.
     * @returns {HTMLElement} The workload block.
     */
    function workloadBlock(presented, view) {
        const block = element('section', 'detail-block')
        const { summary, failed, reason } = presented.workloads
        block.append(element('h2', 'detail-title', 'Workloads'), element('p', 'detail-note workload-summary', summary))
        if (reason) block.append(element('p', 'detail-note', reason))
        if (failed.length) {
            const items = element('ul', 'workload-list')
            const section = { reason, busy: presented.busy }
            items.append(...failed.map((workload) => workloadItem(workload, section, view.confirm)))
            block.append(items)
        }
        return block
    }

    /**
     * @param {object} presented Presented details.
     * @returns {HTMLElement} Temperature and network rates.
     */
    function statsBlock(presented) {
        const stats = element('dl', 'detail-stats')
        const temperature = element('dd', 'stat-value', presented.temperature ? presented.temperature.text : '—')
        temperature.dataset.level = presented.temperature ? presented.temperature.level : 'normal'
        const network = element('dd', 'stat-value', `↓ ${presented.network.download}   ↑ ${presented.network.upload}`)
        stats.append(element('dt', '', 'Temp'), temperature, element('dt', '', 'Network'), network)
        return stats
    }

    /**
     * @param {object} presented Presented details that are ready to show.
     * @param {{ sort: string, confirm: object | null }} view Local view state.
     * @returns {HTMLElement[]} The detail blocks and the last action result.
     */
    function readyBlocks(presented, view) {
        const blocks = []
        if (presented.processes) blocks.push(processBlock(presented, view))
        if (presented.workloads) blocks.push(workloadBlock(presented, view))
        blocks.push(statsBlock(presented))
        if (presented.notice) {
            const notice = element('p', 'notice', presented.notice.text)
            notice.dataset.tone = presented.notice.tone
            notice.setAttribute('role', presented.notice.tone === 'error' ? 'alert' : 'status')
            blocks.push(notice)
        }
        return blocks
    }

    /**
     * Builds the expanded part of a card.
     *
     * @param {object} node Presented node.
     * @param {object | null} presented Presented details, or `null` while they load.
     * @param {{ sort: string, confirm: object | null }} view Local view state.
     * @returns {HTMLElement} The detail section.
     */
    function details(node, presented, view) {
        const section = element('section', 'node-details')
        section.id = 'details-' + node.id
        section.setAttribute('aria-label', 'Details of ' + node.name)
        if (!presented) {
            const loading = element('p', 'detail-note', 'Loading details…')
            loading.setAttribute('role', 'status')
            section.append(loading)
        } else if (presented.status !== 'ready') {
            section.append(element('p', 'detail-note', presented.message || 'Details are not available.'))
        } else {
            section.append(...readyBlocks(presented, view))
        }
        return section
    }

    /**
     * Builds the list item of one node.
     *
     * @param {object} node Presented node.
     * @param {object} state Presented panel state.
     * @param {{ expanded: string | null, details: object | null, sort: string, confirm: object | null }} view Local
     * view state.
     * @returns {HTMLElement} The list item.
     */
    function row(node, state, view) {
        const expanded = view.expanded === node.id
        const entry = element('li', 'node')
        entry.dataset.id = node.id
        entry.dataset.expanded = String(expanded)
        const head = element('div', 'node-head')
        const body = element('div', 'node-body')
        body.append(heading(node, state))
        if (state.metrics.length) body.append(metricGrid(node, state.metrics))
        head.append(chevron(node, expanded), body)
        entry.append(head)
        if (expanded) entry.append(details(node, view.details, view))
        return entry
    }

    window.nodeStatsPanelRows = { element, actionButton, row, details, visibleNodes }
})()
