import { spawn, spawnSync } from 'node:child_process'
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { statePath } from './config.mjs'

const STOP_GRACE_MS = 5000
const POLL_INTERVAL_MS = 100

/**
 * Runs a command to completion and returns its result without throwing on a failing exit code.
 *
 * @param {string} command Executable to run.
 * @param {string[]} args Arguments.
 * @param {import('node:child_process').SpawnSyncOptions} [options] Spawn options.
 * @returns {{ status: number, stdout: string, stderr: string }} Exit code and captured output.
 */
export function run(command, args, options = {}) {
    const result = spawnSync(command, args, { encoding: 'utf8', ...options })
    return { status: result.status ?? 1, stdout: result.stdout ?? '', stderr: result.stderr ?? '' }
}

/**
 * Runs a command to completion and throws with its output when it fails.
 *
 * @param {string} command Executable to run.
 * @param {string[]} args Arguments.
 * @param {import('node:child_process').SpawnSyncOptions} [options] Spawn options.
 * @returns {string} The captured standard output.
 */
export function mustRun(command, args, options = {}) {
    const result = run(command, args, options)
    if (result.status !== 0) {
        throw new Error(`${command} ${args.join(' ')} failed (${result.status}): ${result.stderr || result.stdout}`)
    }
    return result.stdout
}

const pidFile = (name) => statePath('run', `${name}.pid`)
export const logFile = (name) => statePath('logs', `${name}.log`)

/**
 * Whether a process with the id is alive.
 *
 * @param {number} pid Process id.
 * @returns {boolean} True when the process exists.
 */
export function alive(pid) {
    try {
        process.kill(pid, 0)
        return true
    } catch {
        return false
    }
}

/**
 * Reads the recorded process id of a named service.
 *
 * @param {string} name Service name.
 * @returns {number | undefined} The id, or undefined when none is recorded.
 */
export function recordedPid(name) {
    if (!existsSync(pidFile(name))) return undefined
    const pid = Number.parseInt(readFileSync(pidFile(name), 'utf8'), 10)
    return Number.isInteger(pid) ? pid : undefined
}

/**
 * Starts a detached service that outlives the caller and records its process id.
 *
 * @param {string} name Service name, used for the pid and log files.
 * @param {string} command Executable to run.
 * @param {string[]} args Arguments.
 * @param {{ cwd?: string, env?: NodeJS.ProcessEnv }} [options] Working directory and environment.
 * @returns {number} The process id.
 */
export function startService(name, command, args, options = {}) {
    const existing = recordedPid(name)
    if (existing !== undefined && alive(existing)) return existing
    mkdirSync(dirname(pidFile(name)), { recursive: true })
    mkdirSync(dirname(logFile(name)), { recursive: true })
    const log = openSync(logFile(name), 'a')
    const child = spawn(command, args, {
        cwd: options.cwd,
        env: { ...process.env, ...options.env },
        detached: true,
        stdio: ['ignore', log, log],
    })
    child.unref()
    closeSync(log)
    writeFileSync(pidFile(name), String(child.pid))
    return child.pid
}

/**
 * Stops a recorded service: first politely, then forcefully after a grace period.
 *
 * @param {string} name Service name.
 * @returns {Promise<boolean>} True when a running service was stopped.
 */
export async function stopService(name) {
    const pid = recordedPid(name)
    rmSync(pidFile(name), { force: true })
    if (pid === undefined || !alive(pid)) return false
    process.kill(-pid, 'SIGTERM')
    const deadline = Date.now() + STOP_GRACE_MS
    while (alive(pid) && Date.now() < deadline) await new Promise((done) => setTimeout(done, POLL_INTERVAL_MS))
    if (alive(pid)) process.kill(-pid, 'SIGKILL')
    return true
}

/**
 * Waits until a check passes or the time runs out.
 *
 * @param {() => Promise<boolean> | boolean} check Condition to poll.
 * @param {{ timeoutMs: number, intervalMs?: number, label: string }} options How long to wait and what for.
 * @returns {Promise<void>} Resolves when the check passed.
 */
export async function waitFor(check, { timeoutMs, intervalMs = 500, label }) {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
        if (
            await Promise.resolve()
                .then(check)
                .catch(() => false)
        )
            return
        await new Promise((done) => setTimeout(done, intervalMs))
    }
    throw new Error(`Timed out waiting for ${label}`)
}

/**
 * Runs a command on a remote host over ssh without prompting.
 *
 * @param {string} target The ssh destination, such as `user@host`.
 * @param {string} script Script text handed to the remote shell on stdin.
 * @param {{ shell?: string }} [options] Remote shell command, `sh` by default.
 * @returns {{ status: number, stdout: string, stderr: string }} Exit code and captured output.
 */
export function ssh(target, script, options = {}) {
    return run('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=15', target, options.shell ?? 'sh'], {
        input: script,
    })
}
