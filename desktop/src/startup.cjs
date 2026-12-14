/* eslint-disable @typescript-eslint/no-require-imports -- Electron's main process uses CommonJS. */
const { existsSync, mkdirSync, writeFileSync } = require('node:fs')
const { homedir } = require('node:os')
const { isAbsolute, join } = require('node:path')

const flag = '--nodestats-background'

function desktopEntry(executable) {
    if (!isAbsolute(executable) || /[\r\n=]/.test(executable))
        throw new Error('Move NodeStats to a valid absolute path before enabling startup.')
    const escaped = executable
        .replace(/[\\"$`]/g, '\\$&')
        .replace(/\\/g, '\\\\')
        .replace(/%/g, '%%')
    return `[Desktop Entry]\nType=Application\nName=NodeStats\nExec="${escaped}" ${flag}\nTerminal=false\n`
}

function registerStartup(app, bundleId) {
    if (!app.isPackaged) return
    const userData = app.getPath('userData')
    const registered = join(userData, 'startup-v1')
    // Let the OS or desktop's startup settings control future launches.
    if (existsSync(registered)) return

    if (process.platform === 'darwin') {
        app.setLoginItemSettings({ openAtLogin: true })
        const { openAtLogin, status } = app.getLoginItemSettings()
        if (!openAtLogin && status !== 'requires-approval') throw new Error('macOS did not register the login item.')
    } else if (process.platform === 'win32') {
        app.setLoginItemSettings({ openAtLogin: true, path: process.execPath, args: [flag] })
    } else if (process.platform === 'linux') {
        const configuredHome = process.env.XDG_CONFIG_HOME
        const config = configuredHome && isAbsolute(configuredHome) ? configuredHome : join(homedir(), '.config')
        const autostart = join(config, 'autostart')
        const entry = join(autostart, bundleId + '.desktop')
        const executable = process.env.APPIMAGE || process.execPath
        mkdirSync(autostart, { recursive: true })
        if (!existsSync(entry)) writeFileSync(entry, desktopEntry(executable), { flag: 'wx' })
    } else {
        return
    }
    mkdirSync(userData, { recursive: true })
    writeFileSync(registered, '', { flag: 'wx' })
}

function isStartupLaunch(app) {
    return (
        process.argv.includes(flag) ||
        (app.isPackaged && process.platform === 'darwin' && app.getLoginItemSettings().wasOpenedAtLogin)
    )
}

module.exports = { desktopEntry, flag, isStartupLaunch, registerStartup }
