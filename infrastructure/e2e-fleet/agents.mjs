import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { agentBinaryPath, crateVersion } from './agent-build.mjs'
import { HOSTS, PORTS, statePath } from './config.mjs'
import { alive, mustRun, recordedPid, run, ssh, startService, stopService, waitFor } from './process-tools.mjs'

const POSIX_SETUP_SUFFIX = / && nodestats setup$/
const POWERSHELL_SETUP_LINE = /setup \}$/
const AGENT_FLAGS = ['--allow-task-management', '--allow-workload-management']
const WINDOWS_EXECUTABLE = 'nodestats-agent.exe'
const TUNNEL_TIMEOUT_MS = 30_000
const WINDOWS_REMOVE_ATTEMPTS = 15

/** Names of the hosts the fleet runs on. */
export const MEMBERS = Object.keys(HOSTS)

/**
 * Path of the enrollment record the browser run stored for a fleet member.
 *
 * @param {string} member Fleet member name.
 * @returns {string} The JSON file path.
 */
export function enrollmentFile(member) {
    return statePath('enrollments', `${member}.json`)
}

/**
 * Stores the install command data a browser run generated for a member.
 *
 * @param {string} member Fleet member name.
 * @param {{ token: string, server: string, name: string, lines: string[] }} enrollment The parsed command.
 * @returns {void}
 */
export function saveEnrollment(member, enrollment) {
    mkdirSync(statePath('enrollments'), { recursive: true })
    writeFileSync(enrollmentFile(member), JSON.stringify(enrollment, null, 2), { mode: 0o600 })
}

/**
 * Reads the stored install command of a member.
 *
 * @param {string} member Fleet member name.
 * @returns {{ token: string, server: string, name: string, lines: string[] }} The parsed command.
 */
export function loadEnrollment(member) {
    return JSON.parse(readFileSync(enrollmentFile(member), 'utf8'))
}

function posixEnrollLine(lines) {
    const line = lines.at(-1) ?? ''
    if (!POSIX_SETUP_SUFFIX.test(line)) throw new Error(`The install command has no setup step: ${line}`)
    return line.replace(POSIX_SETUP_SUFFIX, '')
}

function powershellEnrollLines(lines) {
    return lines.filter((line) => !POWERSHELL_SETUP_LINE.test(line))
}

function remoteDirectory(member) {
    return HOSTS[member].directory
}

function windowsPath(...segments) {
    return [HOSTS.windows.directory, ...segments].join('\\')
}

function linuxPath(member, ...segments) {
    return [remoteDirectory(member), ...segments].join('/')
}

function macPaths() {
    const base = statePath('agents', 'mac')
    return { base, binary: join(base, 'nodestats'), state: join(base, 'state'), pid: 'agent-mac' }
}

/**
 * Working directory of the agent of a member on its own host.
 *
 * @param {string} member Fleet member name.
 * @returns {string} The directory path as the host writes it.
 */
export function agentDirectory(member) {
    if (member === 'mac') return macPaths().base
    if (member === 'windows') return HOSTS.windows.directory
    return remoteDirectory(member)
}

/**
 * State directory of the agent of a member on its own host.
 *
 * @param {string} member Fleet member name.
 * @returns {string} The directory path as the host writes it.
 */
export function agentStateDirectory(member) {
    if (member === 'mac') return macPaths().state
    if (member === 'windows') return windowsPath('state')
    return linuxPath(member, 'state')
}

/**
 * Copies the agent binary of a version to the host of a member and creates its working directories.
 *
 * @param {string} member Fleet member name.
 * @param {string} [version] Agent version; the manifest version by default.
 * @returns {void}
 */
export function deployAgent(member, version = crateVersion()) {
    const host = HOSTS[member]
    const binary = agentBinaryPath(host.platform, version)
    if (member === 'mac') {
        const { base, binary: target } = macPaths()
        mkdirSync(base, { recursive: true })
        copyFileSync(binary, target)
        return
    }
    if (member === 'windows') {
        mustRun('ssh', [
            '-o',
            'BatchMode=yes',
            host.ssh,
            `New-Item -ItemType Directory -Force ${host.directory} | Out-Null`,
        ])
        mustRun('scp', [
            '-q',
            '-o',
            'BatchMode=yes',
            binary,
            `${host.ssh}:${host.directory.replaceAll('\\', '/')}/${WINDOWS_EXECUTABLE}`,
        ])
        return
    }
    const target = ssh(
        host.ssh,
        `mkdir -p ${host.directory} && mkdir -p -m 700 ${host.directory}/state && chmod 700 ${host.directory}/state`,
    )
    if (target.status !== 0) throw new Error(`Cannot prepare ${host.ssh}: ${target.stderr}`)
    mustRun('scp', ['-q', '-o', 'BatchMode=yes', binary, `${host.ssh}:${host.directory}/nodestats`])
    mustRun('ssh', ['-o', 'BatchMode=yes', host.ssh, `chmod +x ${host.directory}/nodestats`])
}

function startMacAgent(enrollment) {
    const { base, state, binary, pid } = macPaths()
    const environment = { NODESTATS_STATE_DIR: state, PATH: `${base}:${process.env.PATH}` }
    if (!existsSync(join(state, 'identity.json'))) {
        mkdirSync(state, { recursive: true })
        mustRun('sh', ['-c', posixEnrollLine(enrollment.lines)], { env: { ...process.env, ...environment } })
    }
    startService(pid, binary, ['run', ...AGENT_FLAGS], { env: environment })
}

function startLinuxAgent(member, enrollment) {
    const directory = remoteDirectory(member)
    const script = [
        'set -e',
        `cd ${directory}`,
        `export NODESTATS_STATE_DIR=${directory}/state PATH=${directory}:$PATH`,
        `if [ ! -e state/identity.json ]; then ${posixEnrollLine(enrollment.lines)}; fi`,
        `if [ -e agent.pid ] && kill -0 "$(cat agent.pid)" 2>/dev/null; then exit 0; fi`,
        `nohup ./nodestats run ${AGENT_FLAGS.join(' ')} >agent.log 2>&1 </dev/null &`,
        'echo $! > agent.pid',
    ].join('\n')
    const result = ssh(HOSTS[member].ssh, script)
    if (result.status !== 0) throw new Error(`Cannot start the agent on ${member}: ${result.stderr}${result.stdout}`)
}

function startWindowsAgent(enrollment) {
    const directory = HOSTS.windows.directory
    const script = [
        "$ErrorActionPreference = 'Stop'",
        `Set-Location ${directory}`,
        `$env:NODESTATS_STATE_DIR = '${windowsPath('state')}'`,
        `if (-not (Test-Path '${windowsPath('state', 'identity.json')}')) {`,
        ...powershellEnrollLines(enrollment.lines),
        '}',
        `$existing = if (Test-Path agent.pid) { Get-Process -Id ([int](Get-Content agent.pid)) -ErrorAction SilentlyContinue }`,
        `if (-not $existing) {`,
        `  $created = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = 'cmd /c "set NODESTATS_STATE_DIR=${windowsPath('state')}&& ${windowsPath(WINDOWS_EXECUTABLE)} run ${AGENT_FLAGS.join(' ')} >> ${windowsPath('agent.log')} 2>&1"'; CurrentDirectory = '${directory}' }`,
        `  $created.ProcessId | Set-Content agent.pid`,
        '}',
    ].join('\r\n')
    const local = statePath('run', 'windows-start.ps1')
    writeFileSync(local, `\ufeff${script}\r\n`)
    mustRun('scp', [
        '-q',
        '-o',
        'BatchMode=yes',
        local,
        `${HOSTS.windows.ssh}:${directory.replaceAll('\\', '/')}/start.ps1`,
    ])
    const result = run('ssh', [
        '-o',
        'BatchMode=yes',
        HOSTS.windows.ssh,
        `powershell -NoProfile -ExecutionPolicy Bypass -File ${windowsPath('start.ps1')}`,
    ])
    if (result.status !== 0) throw new Error(`Cannot start the agent on windows: ${result.stderr}${result.stdout}`)
}

/**
 * Enrolls the host of a member with its stored install command (without the service step) and starts the agent
 * as a plain background process with its own state directory.
 *
 * @param {string} member Fleet member name.
 * @returns {void}
 */
export function startAgent(member) {
    const enrollment = loadEnrollment(member)
    if (member === 'mac') startMacAgent(enrollment)
    else if (member === 'windows') startWindowsAgent(enrollment)
    else startLinuxAgent(member, enrollment)
}

function forgetIdentity(member) {
    const state = agentStateDirectory(member)
    if (member === 'mac') {
        rmSync(join(state, 'identity.json'), { force: true })
        return
    }
    if (member === 'windows') {
        run('ssh', [
            '-o',
            'BatchMode=yes',
            HOSTS.windows.ssh,
            `Remove-Item -Force -ErrorAction SilentlyContinue ${windowsPath('state', 'identity.json')}`,
        ])
        return
    }
    ssh(HOSTS[member].ssh, `rm -f ${state}/identity.json`)
}

/**
 * Replaces the credential of the agent of a member with the one a fresh install command yields: the agent stops,
 * forgets its identity, enrolls with the new command and starts again.
 *
 * @param {string} member Fleet member name.
 * @param {{ token: string, server: string, name: string, lines: string[] }} enrollment The new install command.
 * @returns {Promise<void>} Resolves once the agent runs again.
 */
export async function reenrollAgent(member, enrollment) {
    await stopAgent(member)
    forgetIdentity(member)
    saveEnrollment(member, enrollment)
    startAgent(member)
}

/**
 * Stops the agent process of a member. Only the process recorded by the bed is touched.
 *
 * @param {string} member Fleet member name.
 * @returns {Promise<void>} Resolves when the process is gone.
 */
export async function stopAgent(member) {
    if (member === 'mac') {
        await stopService(macPaths().pid)
        return
    }
    if (member === 'windows') {
        const script = `if (Test-Path ${windowsPath('agent.pid')}) { $id = [int](Get-Content ${windowsPath('agent.pid')}); Get-CimInstance Win32_Process | Where-Object { $_.ParentProcessId -eq $id -or $_.ProcessId -eq $id } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }; Remove-Item ${windowsPath('agent.pid')} }`
        run('ssh', ['-o', 'BatchMode=yes', HOSTS.windows.ssh, script])
        return
    }
    const directory = remoteDirectory(member)
    ssh(
        HOSTS[member].ssh,
        `cd ${directory} 2>/dev/null && [ -e agent.pid ] && kill "$(cat agent.pid)" 2>/dev/null; rm -f ${directory}/agent.pid; true`,
    )
}

/**
 * Removes everything the bed put on the host of a member.
 *
 * @param {string} member Fleet member name.
 * @returns {Promise<void>} Resolves when the files are gone.
 */
export async function removeAgent(member) {
    await stopAgent(member)
    if (member === 'mac') {
        rmSync(macPaths().base, { recursive: true, force: true })
        return
    }
    if (member === 'windows') {
        const directory = HOSTS.windows.directory
        const script = `for ($attempt = 0; $attempt -lt ${WINDOWS_REMOVE_ATTEMPTS} -and (Test-Path ${directory}); $attempt++) { Remove-Item -Recurse -Force ${directory} -ErrorAction SilentlyContinue; if (Test-Path ${directory}) { Start-Sleep -Seconds 1 } }; if (Test-Path ${directory}) { exit 1 }`
        const result = run('ssh', ['-o', 'BatchMode=yes', HOSTS.windows.ssh, script])
        if (result.status !== 0)
            throw new Error(`Cannot remove ${directory} on windows: ${result.stderr}${result.stdout}`)
        return
    }
    ssh(HOSTS[member].ssh, `rm -rf ${remoteDirectory(member)}`)
}

/**
 * Reports whether the agent of a member is running.
 *
 * @param {string} member Fleet member name.
 * @returns {boolean} True when the recorded process is alive.
 */
export function agentRunning(member) {
    if (member === 'mac') {
        const pid = recordedPid(macPaths().pid)
        return pid !== undefined && alive(pid)
    }
    if (member === 'windows') {
        const result = run('ssh', [
            '-o',
            'BatchMode=yes',
            HOSTS.windows.ssh,
            `if (Test-Path ${windowsPath('agent.pid')}) { if (Get-Process -Id ([int](Get-Content ${windowsPath('agent.pid')})) -ErrorAction SilentlyContinue) { 'yes' } }`,
        ])
        return result.stdout.includes('yes')
    }
    const directory = remoteDirectory(member)
    const result = ssh(
        HOSTS[member].ssh,
        `cd ${directory} 2>/dev/null && kill -0 "$(cat agent.pid)" 2>/dev/null && echo yes`,
    )
    return result.stdout.includes('yes')
}

/**
 * Opens the reverse tunnel that lets the agent of a remote host reach the dashboard and the update feed on its own
 * loopback. The agent refuses plain HTTP for any other address, so the install command of the dashboard works
 * unchanged on every host.
 *
 * @param {string} member Remote fleet member name.
 * @returns {void}
 */
export function openTunnel(member) {
    const forwards = [PORTS.proxy, PORTS.feed].flatMap((port) => ['-R', `127.0.0.1:${port}:127.0.0.1:${port}`])
    startService(`tunnel-${member}`, 'ssh', [
        '-N',
        '-o',
        'BatchMode=yes',
        '-o',
        'ExitOnForwardFailure=yes',
        '-o',
        'ServerAliveInterval=15',
        ...forwards,
        HOSTS[member].ssh,
    ])
}

/**
 * Waits until the dashboard port answers on the loopback of a remote host, which proves the tunnel carries traffic.
 *
 * @param {string} member Remote fleet member name.
 * @returns {Promise<void>} Resolves when the port accepts connections.
 */
export async function waitForTunnel(member) {
    const probe =
        member === 'windows'
            ? `try { (New-Object Net.Sockets.TcpClient).Connect('127.0.0.1', ${PORTS.proxy}); 'yes' } catch { 'no' }`
            : `bash -c 'exec 3<>/dev/tcp/127.0.0.1/${PORTS.proxy}' 2>/dev/null && echo yes`
    await waitFor(
        () => {
            const result =
                member === 'windows'
                    ? run('ssh', ['-o', 'BatchMode=yes', HOSTS.windows.ssh, probe])
                    : ssh(HOSTS[member].ssh, probe)
            return result.stdout.includes('yes')
        },
        { timeoutMs: TUNNEL_TIMEOUT_MS, intervalMs: 1000, label: `the tunnel to ${member}` },
    )
}

/**
 * Closes the tunnel of a remote member.
 *
 * @param {string} member Remote fleet member name.
 * @returns {Promise<void>} Resolves when the tunnel is closed.
 */
export async function closeTunnel(member) {
    await stopService(`tunnel-${member}`)
}
