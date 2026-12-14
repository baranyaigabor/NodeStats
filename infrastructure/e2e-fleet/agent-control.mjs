import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { agentDirectory, agentStateDirectory } from './agents.mjs'
import { HOSTS } from './config.mjs'
import { mustRun, run, ssh } from './process-tools.mjs'

const CONFIG_FILE = 'config.toml'
const SLEEPER_NAME = 'e2e-sleeper'
const SLEEPER_SECONDS = '86400'
const WINDOWS_PING_COUNT = '86400'
const SSH_OPTIONS = ['-o', 'BatchMode=yes']
const LOAD_MAX_SECONDS = '900'
const LOAD_PID_FILE = 'load.pids'

function remoteWindowsPath(directory, file) {
    return `${directory}\\${file}`
}

function runWindows(script) {
    return mustRun('ssh', [...SSH_OPTIONS, HOSTS.windows.ssh, script])
}

/**
 * Replaces the configuration file of an agent. The agent reloads it within seconds, so a policy change takes effect
 * without a restart.
 *
 * @param {string} member Fleet member name.
 * @param {string | null} content TOML content, or null to remove the file.
 * @returns {void}
 */
export function writeAgentConfig(member, content) {
    const directory = agentStateDirectory(member)
    if (member === 'mac') {
        mkdirSync(directory, { recursive: true })
        if (content === null) rmSync(join(directory, CONFIG_FILE), { force: true })
        else writeFileSync(join(directory, CONFIG_FILE), content)
        return
    }
    if (member === 'windows') {
        const path = remoteWindowsPath(directory, CONFIG_FILE)
        if (content === null) runWindows(`Remove-Item -Force -ErrorAction SilentlyContinue ${path}`)
        else runWindows(`Set-Content -Path ${path} -Value '${content.replaceAll("'", "''")}'`)
        return
    }
    const target = `${directory}/${CONFIG_FILE}`
    const script = content === null ? `rm -f ${target}` : `cat > ${target} <<'EOF'\n${content}\nEOF`
    const result = ssh(HOSTS[member].ssh, script)
    if (result.status !== 0) throw new Error(`Cannot write the agent configuration on ${member}: ${result.stderr}`)
}

/**
 * Starts a harmless long-running process with a recognisable name that the control channel can end.
 *
 * @param {string} member Fleet member name.
 * @returns {string} The process name the host reports in its task list.
 */
export function startSleeper(member) {
    const directory = agentDirectory(member)
    if (member === 'mac') {
        const executable = join(directory, SLEEPER_NAME)
        mustRun('cp', ['/bin/sleep', executable])
        mustRun('codesign', ['--force', '--sign', '-', executable])
        run('sh', ['-c', `nohup ${executable} ${SLEEPER_SECONDS} >/dev/null 2>&1 &`])
        return SLEEPER_NAME
    }
    if (member === 'windows') {
        const executable = remoteWindowsPath(directory, `${SLEEPER_NAME}.exe`)
        runWindows(
            `Copy-Item -Force C:\\Windows\\System32\\PING.EXE ${executable}; Start-Process -WindowStyle Hidden -FilePath ${executable} -ArgumentList '-n','${WINDOWS_PING_COUNT}','127.0.0.1'`,
        )
        return SLEEPER_NAME
    }
    const executable = `${directory}/${SLEEPER_NAME}`
    const result = ssh(
        HOSTS[member].ssh,
        `cp /bin/sleep ${executable} && (nohup ${executable} ${SLEEPER_SECONDS} >/dev/null 2>&1 </dev/null &)`,
    )
    if (result.status !== 0) throw new Error(`Cannot start the test process on ${member}: ${result.stderr}`)
    return SLEEPER_NAME
}

/**
 * Reports whether the test process of a member is still running.
 *
 * @param {string} member Fleet member name.
 * @returns {boolean} True when the process exists.
 */
export function sleeperRunning(member) {
    if (member === 'mac') return run('pgrep', ['-x', SLEEPER_NAME]).status === 0
    if (member === 'windows') {
        const result = run('ssh', [
            ...SSH_OPTIONS,
            HOSTS.windows.ssh,
            `Get-Process -Name ${SLEEPER_NAME} -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Id`,
        ])
        return result.stdout.trim().length > 0
    }
    return ssh(HOSTS[member].ssh, `pgrep -x ${SLEEPER_NAME} >/dev/null && echo yes`).stdout.includes('yes')
}

/**
 * Ends the test process of a member if it still runs and removes its executable.
 *
 * @param {string} member Fleet member name.
 * @returns {void}
 */
export function removeSleeper(member) {
    const directory = agentDirectory(member)
    if (member === 'mac') {
        run('pkill', ['-x', SLEEPER_NAME])
        rmSync(join(directory, SLEEPER_NAME), { force: true })
        return
    }
    if (member === 'windows') {
        run('ssh', [
            ...SSH_OPTIONS,
            HOSTS.windows.ssh,
            `Get-Process -Name ${SLEEPER_NAME} -ErrorAction SilentlyContinue | Stop-Process -Force; Start-Sleep -Milliseconds 500; Remove-Item -Force -ErrorAction SilentlyContinue ${remoteWindowsPath(directory, `${SLEEPER_NAME}.exe`)}`,
        ])
        return
    }
    ssh(HOSTS[member].ssh, `pkill -x ${SLEEPER_NAME}; rm -f ${directory}/${SLEEPER_NAME}; true`)
}

/**
 * Starts busy loops that keep the given number of cores of a Linux host fully used. Each loop ends on its own after a
 * fixed time, so a forgotten load cannot outlive a test run.
 *
 * @param {string} member Linux fleet member name.
 * @param {number} cores Number of busy loops to start.
 * @returns {void}
 */
export function startLoad(member, cores) {
    const directory = agentDirectory(member)
    const script = [
        `cd ${directory}`,
        `: > ${LOAD_PID_FILE}`,
        `for i in $(seq 1 ${cores}); do nohup nice -n 19 timeout ${LOAD_MAX_SECONDS} sh -c 'while :; do :; done' >/dev/null 2>&1 </dev/null & echo $! >> ${LOAD_PID_FILE}; done`,
    ].join('\n')
    const result = ssh(HOSTS[member].ssh, script)
    if (result.status !== 0) throw new Error(`Cannot start the load on ${member}: ${result.stderr}`)
}

/**
 * Ends the busy loops this bed started on a Linux host. Only the recorded process ids are touched.
 *
 * @param {string} member Linux fleet member name.
 * @returns {void}
 */
export function stopLoad(member) {
    const directory = agentDirectory(member)
    ssh(
        HOSTS[member].ssh,
        `cd ${directory} 2>/dev/null && [ -e ${LOAD_PID_FILE} ] && xargs -r kill < ${LOAD_PID_FILE} 2>/dev/null; rm -f ${directory}/${LOAD_PID_FILE}; true`,
    )
}
