/* eslint-disable @typescript-eslint/no-require-imports -- electron-builder loads this file as CommonJS. */
const { execFileSync } = require('node:child_process')
const { readFileSync, writeFileSync } = require('node:fs')
const { resolve } = require('node:path')
const { checkAuthPackage } = require('./check-auth-package.cjs')
const { pinNsisArchiveFilter } = require('./nsis-archive.cjs')

const config = JSON.parse(readFileSync(resolve(__dirname, '.generated/config.json'), 'utf8'))

const plasmaHudEntry = resolve(__dirname, '.generated/plasma-hud.desktop')

function desktopExec(path) {
    // Exec is both a desktop-entry string and a quoted command argument.
    return '"' + path.replace(/[%$`"\\]/g, (char) => (char === '%' ? '%%' : '\\\\' + char)) + '"'
}

function writePlasmaHudEntry({ electronPlatformName, packager }) {
    if (electronPlatformName !== 'linux') return
    const helper = '/opt/' + packager.appInfo.sanitizedProductName + '/resources/collector/nodestats-overlay'
    writeFileSync(
        plasmaHudEntry,
        '[Desktop Entry]\n' +
            'Type=Application\n' +
            'Name=NodeStats Performance Monitor\n' +
            'Exec=' +
            desktopExec(helper) +
            ' --help\n' +
            'NoDisplay=true\n' +
            'X-KDE-Wayland-Interfaces=org_kde_plasma_window_management\n',
    )
}

function macSigningOptions() {
    if (process.platform !== 'darwin' || process.env.CSC_LINK || process.env.CSC_NAME) return {}
    if (process.env.CSC_IDENTITY_AUTO_DISCOVERY !== 'false') {
        const identities = execFileSync('/usr/bin/security', ['find-identity', '-v', '-p', 'codesigning'], {
            encoding: 'utf8',
        })
        if (identities.includes('"Developer ID Application:')) return {}
    }
    // Sign the complete bundle with its own identifier so macOS can deliver local notifications.
    return { identity: '-', hardenedRuntime: false, notarize: false }
}

module.exports = {
    appId: config.bundleId,
    productName: config.appName,
    extraMetadata: {
        name: config.appId,
        version: config.appVersion,
        homepage: config.webUrl,
        desktopName: config.bundleId + '.desktop',
    },
    directories: { output: 'out' },
    artifactName: 'nodestats-desktop-${arch}.${ext}',
    files: [
        'src/**',
        'renderer/**',
        '.generated/config.json',
        '.generated/workspace-panel.cjs',
        '.generated/prometheus-alerts.cjs',
        '.generated/process-history-core.cjs',
        '.generated/tray*.png',
        'package.json',
    ],
    extraResources: [
        { from: process.env.NODESTATS_PACKAGED_COLLECTOR || '.generated/collector', to: 'collector' },
        { from: '.generated/smartmontools', to: 'collector/smartmontools' },
    ],
    npmRebuild: false,
    afterPack(context) {
        const { packager, appOutDir } = context
        checkAuthPackage(resolve(packager.getResourcesDir(appOutDir), 'app.asar'), config)
        writePlasmaHudEntry(context)
        if (context.electronPlatformName === 'win32') pinNsisArchiveFilter()
    },
    asar: true,
    protocols: [{ name: config.appName, schemes: [config.scheme] }],
    mac: {
        target: ['dmg', 'zip'],
        category: 'public.app-category.productivity',
        icon: '.generated/icon.png',
        ...macSigningOptions(),
    },
    win: { target: ['nsis'], icon: '.generated/icon.png' },
    deb: {
        fpm: [plasmaHudEntry + '=/usr/share/applications/' + config.bundleId + '.performance-monitor.desktop'],
    },
    linux: {
        target: ['AppImage', 'deb'],
        category: 'Utility',
        syncDesktopName: true,
        icon: '.generated/icon.png',
        maintainer: config.maintainer,
        mimeTypes: [`x-scheme-handler/${config.scheme}`],
    },
}
