const watcherName = 'org.kde.StatusNotifierWatcher'
const probeTimeoutMs = 3000
const probes = [
    {
        command: 'gdbus',
        args: [
            'call',
            '--session',
            '--dest',
            'org.freedesktop.DBus',
            '--object-path',
            '/org/freedesktop/DBus',
            '--method',
            'org.freedesktop.DBus.NameHasOwner',
            watcherName,
        ],
        parse: (output) => (/\btrue\b/.test(output) ? true : /\bfalse\b/.test(output) ? false : null),
    },
    {
        command: 'dbus-send',
        args: [
            '--session',
            '--print-reply',
            '--dest=org.freedesktop.DBus',
            '/org/freedesktop/DBus',
            'org.freedesktop.DBus.NameHasOwner',
            `string:${watcherName}`,
        ],
        parse: (output) => (/boolean true/.test(output) ? true : /boolean false/.test(output) ? false : null),
    },
]

/**
 * Runs one D-Bus probe command.
 *
 * @param {typeof import('node:child_process').execFile} execFile Process launcher.
 * @param {{ command: string, args: string[], parse: (output: string) => boolean | null }} probe Probe description.
 * @returns {Promise<boolean | null>} Whether the watcher name has an owner, or `null` when the probe is inconclusive.
 */
function runProbe(execFile, probe) {
    return new Promise((resolve) => {
        execFile(probe.command, probe.args, { timeout: probeTimeoutMs, windowsHide: true }, (error, stdout) => {
            resolve(error ? null : probe.parse(String(stdout)))
        })
    })
}

/**
 * Detects whether a StatusNotifierItem host is running on the session bus. Electron draws the Linux tray through
 * that protocol, so without a watcher the icon silently never appears, as on stock GNOME without the AppIndicator
 * extension.
 *
 * @param {{
 *   platform?: string,
 *   execFile: typeof import('node:child_process').execFile,
 * }} deps Platform name and process launcher.
 * @returns {Promise<'available' | 'missing' | 'unknown' | 'not-applicable'>} The host state. `unknown` means no
 * D-Bus tool could answer.
 */
async function detectStatusNotifierHost({ platform = process.platform, execFile }) {
    if (platform !== 'linux') return 'not-applicable'
    for (const probe of probes) {
        const owned = await runProbe(execFile, probe)
        if (owned !== null) return owned ? 'available' : 'missing'
    }
    return 'unknown'
}

module.exports = { detectStatusNotifierHost }
