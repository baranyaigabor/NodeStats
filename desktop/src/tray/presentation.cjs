const percentMetrics = ['cpu', 'gpu', 'memory', 'storage']
const maxTooltipLength = 127
const ellipsis = '…'
const maxMenuNodes = 12

/**
 * Builds the label and value pairs shown next to the macOS icon and in the tooltip.
 *
 * @param {{ metrics: Array<{ id: string, label: string }>, nodes: Array<{ readings: Record<string, { text: string }> }> }} display
 * Presented tray state.
 * @returns {{ label: string, value: string, percent: boolean }[]} One entry per selected metric, empty without nodes.
 */
function buildStats(display) {
    const featured = display.nodes[0]
    if (!featured) return []
    return display.metrics.map(({ id, label }) => ({
        label,
        value: featured.readings[id].text,
        percent: percentMetrics.includes(id),
    }))
}

/**
 * Formats the hover text of the tray icon. The Windows notification area truncates tooltips after 127 characters,
 * so the text is shortened with an ellipsis instead of being cut mid-word by the shell.
 *
 * @param {{ nodes: Array<{ name: string }> }} display Presented tray state.
 * @param {{ label: string, value: string }[]} stats Entries from {@link buildStats}.
 * @returns {string} The tooltip text.
 */
function tooltipText(display, stats) {
    const readings = stats.map(({ label, value }) => `${label} ${value}`).join('  ')
    const text = readings ? `NodeStats · ${display.nodes[0].name} · ${readings}` : 'NodeStats'
    return text.length > maxTooltipLength ? text.slice(0, maxTooltipLength - ellipsis.length) + ellipsis : text
}

/**
 * Builds the Performance Monitor entries of the tray menu.
 *
 * @param {{ supported: boolean, running: boolean, position: string, positions: { value: string, label: string }[] }} hud
 * Current HUD state.
 * @param {{ onToggleHud(): void, onSelectHudPosition(position: string): void }} handlers Menu callbacks.
 * @returns {object[]} Menu template items, empty when the HUD is not available in this build.
 */
function hudMenuItems(hud, { onToggleHud, onSelectHudPosition }) {
    if (!hud.supported) return []
    return [
        { label: hud.running ? 'Hide Performance Monitor' : 'Show Performance Monitor', click: onToggleHud },
        {
            label: 'Performance Monitor position',
            submenu: hud.positions.map(({ value, label }) => ({
                label,
                type: 'radio',
                checked: hud.position === value,
                click: () => onSelectHudPosition(value),
            })),
        },
    ]
}

/**
 * Builds the alert snooze entry of the tray menu.
 *
 * @param {boolean} available Whether the workspace can snooze alerts right now.
 * @param {{ onSnooze(): void }} handlers Menu callbacks.
 * @returns {object[]} The menu template items, empty while snoozing is not available.
 */
function snoozeMenuItems(available, { onSnooze }) {
    return available ? [{ label: 'Snooze alerts for 1 hour', click: onSnooze }] : []
}

/**
 * Builds the context menu shown by the Windows and Linux tray.
 *
 * @param {{
 *   display: { phase: string, signedIn: boolean, metrics: { id: string, label: string }[], nodes: object[] },
 *   readings: string,
 *   hud: Parameters<typeof hudMenuItems>[0],
 *   handlers: {
 *     onAction(name: string, id?: string): void,
 *     onOpenPanel(): void,
 *     onToggleHud(): void,
 *     onSelectHudPosition(position: string): void,
 *     onSnooze(): void,
 *   },
 * }} input Presented state, the one-line readings summary, the HUD state and the callbacks.
 * @returns {object[]} Menu template items.
 */
function buildContextMenuTemplate({ display, readings, hud, handlers }) {
    const { onAction, onOpenPanel } = handlers
    const featured = display.nodes[0]
    const template = [
        { label: 'Open Dashboard', click: () => onAction('workspace') },
        { label: 'Open Quick Panel', click: onOpenPanel },
        { type: 'separator' },
    ]
    if (featured && readings) template.push({ label: readings, enabled: false })
    if (display.phase === 'loading') template.push({ label: 'Loading nodes…', enabled: false })
    if (display.phase === 'error') template.push({ label: 'Could not refresh nodes', enabled: false })
    if (display.phase === 'ready' && !featured) template.push({ label: 'No connected nodes', enabled: false })
    for (const node of display.nodes.slice(0, maxMenuNodes)) {
        const detail = display.metrics.flatMap(({ id, label }) => {
            const { text } = node.readings[id]
            return text === '—' ? [] : [`${label} ${text}`]
        })
        template.push({
            label: [(node.favorite ? '★ ' : '') + node.name, node.statusText ?? node.status, ...detail]
                .join('  ·  ')
                .replaceAll('&', '&&'),
            click: () => onAction('node', node.id),
        })
    }
    const hudItems = hudMenuItems(hud, handlers)
    if (hudItems.length) template.push({ type: 'separator' }, ...hudItems)
    template.push(...snoozeMenuItems(display.snoozeAvailable, handlers))
    template.push(
        { type: 'separator' },
        { label: 'Connect node', click: () => onAction('connect') },
        display.signedIn
            ? { label: 'Account', click: () => onAction('profile') }
            : { label: 'Log in', click: () => onAction('login') },
        { label: 'Desktop settings', click: () => onAction('settings') },
        { type: 'separator' },
        { label: 'Quit NodeStats', click: () => onAction('quit') },
    )
    return template
}

/**
 * Builds the short right-click menu of the macOS menu bar item.
 *
 * @param {{
 *   hud: Parameters<typeof hudMenuItems>[0],
 *   snoozeAvailable?: boolean,
 *   handlers: Parameters<typeof buildContextMenuTemplate>[0]['handlers'],
 * }} input HUD state, whether snoozing is available and callbacks.
 * @returns {object[]} Menu template items.
 */
function buildMacContextMenuTemplate({ hud, snoozeAvailable = false, handlers }) {
    const hudItems = [...hudMenuItems(hud, handlers), ...snoozeMenuItems(snoozeAvailable, handlers)]
    return [
        { label: 'Open Dashboard', click: () => handlers.onAction('workspace') },
        ...(hudItems.length ? [{ type: 'separator' }, ...hudItems, { type: 'separator' }] : []),
        { label: 'Quit NodeStats', click: () => handlers.onAction('quit') },
    ]
}

module.exports = { buildContextMenuTemplate, buildMacContextMenuTemplate, buildStats, tooltipText }
