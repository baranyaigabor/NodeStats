/* eslint-disable @typescript-eslint/no-require-imports -- Electron's main process uses CommonJS. */
const { execFile, spawn } = require('node:child_process')
const { once } = require('node:events')
const { chmod, copyFile, mkdir, mkdtemp, rm, stat } = require('node:fs/promises')
const { basename, dirname, join } = require('node:path')
const { promisify } = require('node:util')

const run = promisify(execFile)

async function prepareMac(path, directory, replacement) {
    const mount = await mkdtemp(join(directory, 'mount-'))
    await run('/usr/bin/hdiutil', ['attach', '-readonly', '-nobrowse', '-mountpoint', mount, path], { timeout: 60000 })
    try {
        await run('/usr/bin/ditto', [join(mount, 'NodeStats.app'), replacement], { timeout: 120000 })
        await run('/usr/bin/codesign', ['--verify', '--deep', '--strict', replacement], { timeout: 60000 })
    } finally {
        await run('/usr/bin/hdiutil', ['detach', mount], { timeout: 20000 })
    }
}

// The helper waits until the app closes so the existing bundle stays in place
// during staging. Both renames stay on the installation's filesystem.
const activate = `
set -eu
pid=$1
current=$2
replacement=$3
staging=$4
platform=$5
entrypoint=$6
previous=$staging/previous
launch() {
    case "$platform" in
        darwin) /usr/bin/open -a "$current" ;;
        linux) nohup "$current$entrypoint" </dev/null >/dev/null 2>&1 & ;;
    esac
}
attempts=0
while kill -0 "$pid" 2>/dev/null; do
    if [ "$attempts" -ge 120 ]; then exit 1; fi
    sleep .25
    attempts=$((attempts + 1))
done
mv "$current" "$previous"
if mv "$replacement" "$current"; then
    if launch; then
        rm -rf "$staging"
        exit 0
    fi
    mv "$current" "$replacement"
fi
mv "$previous" "$current"
launch
`

async function installUpdate({ app, shell, path, directory }) {
    if (process.platform === 'win32') {
        const error = await shell.openPath(path)
        if (error) throw new Error(error)
        app.quit()
        return
    }

    const exe = app.getPath('exe')
    const mac = process.platform === 'darwin'
    const appImage = !mac && path.endsWith('.AppImage')
    const current = mac ? dirname(dirname(dirname(exe))) : appImage ? process.env.APPIMAGE : dirname(exe)
    if (mac && !current.endsWith('.app')) throw new Error('Move NodeStats to Applications before updating.')
    if (appImage && !current) {
        throw new Error('Open the new AppImage from the Downloads page to update this installation.')
    }
    if (!mac && !appImage) {
        await stat(join(current, '.nodestats-portable'))
    }
    const staging = await mkdtemp(join(dirname(current), '.nodestats-install-'))
    const replacement = join(staging, mac ? 'NodeStats.app' : appImage ? 'NodeStats.AppImage' : 'NodeStats')
    let handedOff = false
    try {
        if (mac) {
            await prepareMac(path, directory, replacement)
        } else if (appImage) {
            await copyFile(path, replacement)
            await chmod(replacement, 0o755)
        } else {
            await mkdir(replacement)
            await run('tar', ['-xzf', path, '--strip-components=1', '-C', replacement], { timeout: 120000 })
            await stat(join(replacement, basename(exe)))
            await stat(join(replacement, '.nodestats-portable'))
        }
        const helper = spawn(
            '/bin/sh',
            [
                '-c',
                activate,
                'nodestats-update',
                String(process.pid),
                current,
                replacement,
                staging,
                process.platform,
                !mac && !appImage ? '/' + basename(exe) : '',
            ],
            { detached: true, stdio: 'ignore' },
        )
        await once(helper, 'spawn')
        helper.unref()
        handedOff = true
        app.quit()
    } finally {
        if (!handedOff) await rm(staging, { recursive: true, force: true })
    }
}

module.exports = { installUpdate }
