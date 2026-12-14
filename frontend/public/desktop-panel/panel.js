function element(tag, className, text) {
    const item = document.createElement(tag)
    item.className = className
    if (text) item.textContent = text
    return item
}

function row(node, groups) {
    const entry = element('li', '')
    entry.dataset.id = node.id
    const button = element('button', '')
    button.dataset.action = 'node'
    button.dataset.id = node.id
    const header = element('span', 'node-heading')
    if (node.favorite) {
        const star = element('span', 'favorite', '★')
        star.setAttribute('aria-label', 'Favorite')
        header.append(star)
    }
    header.append(
        element('strong', 'node-name', node.name),
        element('span', 'state' + (node.status === 'Live' ? ' live' : ''), node.status),
    )
    button.append(header)
    if (groups.length) {
        const metrics = element('span', 'metrics')
        for (const { id, label } of groups) {
            const { text, percent } = node.readings[id]
            const metric = element('span', 'metric')
            metric.dataset.metric = id
            const heading = element('span', 'metric-label')
            heading.append(element('span', '', label), element('strong', '', text))
            metric.append(heading)
            if (percent != null) {
                const bar = document.createElement('progress')
                bar.setAttribute('aria-hidden', 'true')
                bar.max = 100
                bar.value = percent
                metric.append(bar)
            }
            metrics.append(metric)
        }
        button.append(metrics)
    }
    entry.append(button)
    return entry
}

window.mountNodeStatsPanel = function mountNodeStatsPanel(host, bridge) {
    host.innerHTML = `
        <div class="quick-view">
            <header>
                <img src="/logo.svg" width="32" height="32" alt="" />
                <h1>NodeStats</h1>
                <button class="open" data-action="workspace">Open Dashboard <span aria-hidden="true">↗</span></button>
            </header>
            <main aria-label="Nodes">
                <div class="panel-list">
                <p id="hint" role="status">Loading nodes…</p>
                <ul id="nodes"></ul>
                </div>
            </main>
        </div>
    `
    const root = host.firstElementChild
    const nodes = root.querySelector('#nodes')
    const hint = root.querySelector('#hint')
    root.addEventListener('click', (event) => {
        const button = event.target.closest('button[data-action]')
        if (button) bridge.action(button.dataset.action, button.dataset.id)
    })
    root.addEventListener('keydown', (event) => {
        if (event.key === 'Escape') bridge.close()
    })
    return ({ phase, nodes: items, metrics, hudFontSize }) => {
        root.style.fontSize = hudFontSize + 'px'
        const focused = document.activeElement?.dataset.id
        nodes.replaceChildren(...items.map((node) => row(node, metrics)))
        if (focused)
            [...nodes.querySelectorAll('button')]
                .find((button) => button.dataset.id === focused)
                ?.focus({ preventScroll: true })
        const message =
            phase === 'loading'
                ? 'Loading nodes…'
                : phase === 'error'
                  ? 'Could not refresh nodes.'
                  : items.length
                    ? ''
                    : 'No monitored nodes.'
        if (hint.textContent !== message) hint.textContent = message
        hint.hidden = !message
    }
}

if (window.nodeStatsPanel) {
    const render = window.mountNodeStatsPanel(document.querySelector('#panel'), window.nodeStatsPanel)
    const sections = document.querySelectorAll('.quick-view header, .panel-list')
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
            render(state)
            fitPanel()
        },
        setSuspended: (suspended) => document.body.classList.toggle('panel-suspended', suspended),
    })
    lifecycle.addEffect({
        start() {
            for (const section of sections) observer.observe(section)
        },
        stop: () => observer.disconnect(),
    })
    window.nodeStatsPanel.onState(lifecycle.receive)
    window.nodeStatsPanel.onVisibility(lifecycle.setVisible)
}
