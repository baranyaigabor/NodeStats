import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { writeTestFeed } from '../sign-test-feed.mjs'
import { agentBinaryPath, buildAgent, ensureSigningKey } from './agent-build.mjs'
import { agentDirectory, agentStateDirectory, startAgent, stopAgent } from './agents.mjs'
import { HOSTS, statePath } from './config.mjs'
import { mustRun, ssh } from './process-tools.mjs'

const SUPERVISED_CONFIG = ['allow_task_management = true', 'allow_workload_management = true', 'allow_updater = true']
const RESTART_PAUSE_SECONDS = 2
const BROKEN_RELEASE = '#!/bin/sh\nexit 1\n'
const FEED_ARTIFACT_PLATFORM = 'linux-x64'

function feedDirectory() {
    return statePath('feed', 'downloads')
}

/**
 * Removes every release from the local update feed, so agents that check it find nothing to install.
 *
 * @returns {void}
 */
export function clearFeed() {
    rmSync(statePath('feed'), { recursive: true, force: true })
    mkdirSync(feedDirectory(), { recursive: true })
}

/**
 * Publishes a locally signed release of the Linux x64 agent in the update feed the agents of the bed trust.
 *
 * @param {string} version Release version such as `0.2.6`.
 * @param {string} binary Path of the file that is offered as the agent binary of that release.
 * @returns {Promise<void>} Resolves once the feed and the binary are written.
 */
export async function publishRelease(version, binary) {
    clearFeed()
    await writeTestFeed({
        directory: feedDirectory(),
        version,
        privatePem: ensureSigningKey().privatePem,
        artifacts: { [FEED_ARTIFACT_PLATFORM]: binary },
    })
}

/**
 * Publishes a release whose binary is a script that exits at once, which stands for a release that does not start.
 *
 * @param {string} version Release version such as `0.2.7`.
 * @returns {Promise<void>} Resolves once the feed and the broken binary are written.
 */
export async function publishBrokenRelease(version) {
    const staging = statePath('src', 'broken-release')
    mkdirSync(staging, { recursive: true })
    const binary = join(staging, 'nodestats')
    writeFileSync(binary, BROKEN_RELEASE, { mode: 0o755 })
    await publishRelease(version, binary)
}

/**
 * Path of the built agent of a release for the update platform. A release that has not been built in this state
 * directory yet is built from a copy of the sources that carries the version, so a clean checkout needs no extra step.
 *
 * @param {string} version Release version.
 * @returns {string} The binary path.
 */
export function releaseBinary(version) {
    const binary = agentBinaryPath(FEED_ARTIFACT_PLATFORM, version)
    return existsSync(binary) ? binary : buildAgent(FEED_ARTIFACT_PLATFORM, version)
}

/**
 * Lists the files of the local update feed, which proves what the agents are offered.
 *
 * @returns {string[]} The file names.
 */
export function feedFiles() {
    return readdirSync(feedDirectory())
}

function supervisorScript(directory) {
    return [
        '#!/bin/sh',
        `cd ${directory}`,
        `export NODESTATS_STATE_DIR=${directory}/state`,
        `while [ ! -e ${directory}/supervisor.stop ]; do`,
        `  ${directory}/nodestats run --managed >> ${directory}/agent.log 2>&1`,
        `  sleep ${RESTART_PAUSE_SECONDS}`,
        'done',
    ].join('\n')
}

/**
 * Runs the agent of a Linux member the way a service manager would: a managed agent that a restart loop starts
 * again whenever it exits, with the remote update capability allowed in its configuration. The agent binary that
 * was deployed stays the installed version, the rollback anchor of every update.
 *
 * @param {string} member Linux fleet member name.
 * @returns {Promise<void>} Resolves once the supervisor runs.
 */
export async function startSupervisedAgent(member) {
    await stopAgent(member)
    const directory = agentDirectory(member)
    const state = agentStateDirectory(member)
    const script = [
        'set -e',
        `chmod 700 ${state}`,
        `rm -rf ${state}/updates-v1 ${state}/update-job.json ${directory}/supervisor.stop`,
        `cat > ${state}/config.toml <<'EOF'\n${SUPERVISED_CONFIG.join('\n')}\nEOF`,
        `cat > ${directory}/supervisor.sh <<'EOF'\n${supervisorScript(directory)}\nEOF`,
        `nohup sh ${directory}/supervisor.sh >/dev/null 2>&1 </dev/null &`,
        `echo $! > ${directory}/supervisor.pid`,
    ].join('\n')
    mustRun('ssh', ['-o', 'BatchMode=yes', HOSTS[member].ssh, script])
}

/**
 * Ends the supervised agent of a Linux member and restores the plain agent process of the bed. Only processes
 * that run from the working directory of the bed are touched.
 *
 * @param {string} member Linux fleet member name.
 * @returns {Promise<void>} Resolves once the plain agent runs again.
 */
export async function stopSupervisedAgent(member) {
    const directory = agentDirectory(member)
    const state = agentStateDirectory(member)
    ssh(
        HOSTS[member].ssh,
        [
            `touch ${directory}/supervisor.stop`,
            `[ -e ${directory}/supervisor.pid ] && kill "$(cat ${directory}/supervisor.pid)" 2>/dev/null`,
            `pkill -f '^${directory}/' 2>/dev/null`,
            `rm -rf ${state}/updates-v1 ${state}/update-job.json ${state}/config.toml ${directory}/supervisor.pid ${directory}/supervisor.sh ${directory}/supervisor.stop`,
            'true',
        ].join('\n'),
    )
    startAgent(member)
}

/**
 * Reads the end of the log of the agent of a Linux member.
 *
 * @param {string} member Linux fleet member name.
 * @param {number} [lines] How many lines to read.
 * @returns {string} The log tail.
 */
export function agentLogTail(member, lines = 30) {
    return ssh(HOSTS[member].ssh, `tail -n ${lines} ${agentDirectory(member)}/agent.log`).stdout
}
