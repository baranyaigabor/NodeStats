/* eslint-disable @typescript-eslint/no-require-imports -- Electron main process module. */
const { spawn } = require('node:child_process')
const { createHash, randomUUID } = require('node:crypto')
const { existsSync } = require('node:fs')
const { mkdir, readFile, rename, unlink, writeFile } = require('node:fs/promises')
const { dirname, join } = require('node:path')

const overlayFile = 'desktop-settings.toml'
const maxOverlayBytes = 64 * 1024
const maxPatchBytes = 60_000
const maxOutputBytes = 1_000_000
const commandTimeoutMs = 15_000
const schemaVersion = 1

const privilegeLabels = {
    allow_cleanup: 'Delete unused Docker images, volumes and build cache',
    allow_benchmark: 'Run the processor, memory and disk benchmark',
    allow_stress: 'Run long stress and stability tests that load the processor, memory and disk for minutes',
    allow_docker_control: 'Start, stop and restart Docker containers',
    allow_k8s_control: 'Restart Kubernetes workloads',
    allow_process_kill: 'Force quit processes',
    allow_log_read: 'Read workload logs',
    control_enabled: 'Accept commands sent through your NodeStats account',
    read_only: 'Allow changes again (turn read-only mode off)',
}

/**
 * Describes what a failed call to the collector looked like.
 *
 * @param {string} message What went wrong, in words the settings page can show.
 * @returns {Error} The error to throw.
 */
function failure(message) {
    return new Error(message)
}

/**
 * Runs the collector binary once and collects what it prints.
 *
 * @param {object} options The call.
 * @param {typeof spawn} options.spawnProcess Process launcher.
 * @param {string} options.executable Path of the collector binary.
 * @param {string[]} options.args Command line arguments.
 * @param {NodeJS.ProcessEnv} options.env Environment of the process.
 * @param {string} [options.input] Text written to standard input.
 * @returns {Promise<{ code: number | null, stdout: string, stderr: string }>} The exit code and both output streams.
 */
function runCollector({ spawnProcess, executable, args, env, input = '' }) {
    return new Promise((resolve, reject) => {
        const child = spawnProcess(executable, args, { env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
        let stdout = ''
        let stderr = ''
        let settled = false
        const finish = (action) => {
            if (settled) return
            settled = true
            clearTimeout(timer)
            action()
        }
        const timer = setTimeout(() => {
            child.kill()
            finish(() => reject(failure('The collector did not answer in time.')))
        }, commandTimeoutMs)
        child.stdout.setEncoding('utf8')
        child.stderr.setEncoding('utf8')
        child.stdout.on('data', (chunk) => {
            stdout += chunk
            if (stdout.length > maxOutputBytes) {
                child.kill()
                finish(() => reject(failure('The collector printed too much.')))
            }
        })
        child.stderr.on('data', (chunk) => {
            stderr = (stderr + chunk).slice(-2000)
        })
        child.stdin.on('error', () => undefined)
        child.once('error', (error) => finish(() => reject(error)))
        child.once('close', (code) => finish(() => resolve({ code, stdout, stderr })))
        child.stdin.end(input)
    })
}

/**
 * Reads the JSON document a `config` subcommand prints.
 *
 * @param {{ stdout: string, stderr: string }} result The finished call.
 * @param {(document: object) => boolean} accept Whether the document has the expected shape.
 * @returns {object} The document.
 */
function parseDocument(result, accept) {
    let document
    try {
        document = JSON.parse(result.stdout)
    } catch {
        throw failure(result.stderr.trim() || 'The collector returned no settings.')
    }
    if (document === null || typeof document !== 'object' || !accept(document)) {
        throw failure('The collector returned settings this app does not understand.')
    }
    return document
}

const isState = (document) => document.schemaVersion === schemaVersion && Array.isArray(document.keys)
const isOutcome = (document) => typeof document.ok === 'boolean'

/**
 * Whether changing the state from `before` to `after` needs the collector to restart.
 *
 * @param {{ keys: object[] }} before The settings before the change.
 * @param {{ keys: object[] }} after The settings after the change.
 * @returns {boolean} True when a key that is read only at start changed.
 */
function restartNeeded(before, after) {
    const previous = new Map(before.keys.map((entry) => [entry.key, entry]))
    return after.keys.some(
        (entry) =>
            entry.restartRequired === true &&
            JSON.stringify(previous.get(entry.key)?.effective) !== JSON.stringify(entry.effective),
    )
}

/**
 * Finds the privilege raising changes of a patch that the person has to confirm.
 *
 * @param {{ keys: object[] }} state The current settings.
 * @param {object} patch The requested change.
 * @returns {{ key: string, label: string }[]} The keys the patch raises, with the words for the dialog.
 */
function escalationsOf(state, patch) {
    return state.keys
        .filter(
            (entry) =>
                entry.editable &&
                !entry.locked &&
                (entry.raisesPrivilegeWhen === true || entry.raisesPrivilegeWhen === false) &&
                Object.hasOwn(patch, entry.key) &&
                patch[entry.key] === entry.raisesPrivilegeWhen &&
                entry.effective !== entry.raisesPrivilegeWhen,
        )
        .map(({ key }) => ({ key, label: privilegeLabels[key] ?? key }))
}

/**
 * Reads and writes the agent settings of this machine through the packaged collector.
 *
 * The settings schema belongs to the collector. This module only starts `nodestats config show` and
 * `nodestats config apply` for the local state directory and, while an account is signed in, for the state
 * directory of its paired collector. The local settings file is authoritative: the paired one is made identical to
 * it after every change, when an account signs in and whenever the two differ.
 *
 * @param {object} options Dependencies of the module.
 * @param {string} options.executable Path of the collector binary.
 * @param {() => string} options.userData Reads the directory that holds the paired collector state directories.
 * @param {string} options.server Origin of the server the paired collector reports to.
 * @param {(request: { title: string, message: string, detail: string }) => Promise<boolean>} options.confirm Native
 * confirmation. It must resolve to true only when the person allowed the change.
 * @param {() => { taskManagement: boolean, workloadManagement: boolean }} [options.pairedFlags] The switches the
 * paired collector runs with.
 * @param {string} [options.localStateDirectory] State directory of the local collector. By default the collector
 * resolves it exactly like the local collector does.
 * @param {typeof spawn} [options.spawnProcess] Process launcher, replaceable in tests.
 * @param {NodeJS.ProcessEnv} [options.env] Environment the collector inherits.
 * @returns {object} `read`, `apply` and `syncAccount`.
 */
function createAgentSettings({
    executable,
    userData,
    server,
    confirm,
    pairedFlags = () => ({ taskManagement: false, workloadManagement: false }),
    localStateDirectory,
    spawnProcess = spawn,
    env = process.env,
}) {
    const pairedDirectory = (account) =>
        join(
            userData(),
            'collector',
            createHash('sha256')
                .update(JSON.stringify([server, account]))
                .digest('hex'),
        )

    function pairedEnvironment() {
        const environment = { ...env }
        delete environment.NODESTATS_NAME
        delete environment.NODESTATS_WORKLOAD
        return environment
    }

    function target(directory) {
        if (directory === undefined) {
            return {
                stateArgs: localStateDirectory === undefined ? [] : ['--state-dir', localStateDirectory],
                entry: 'desktop-local',
                flags: [],
                env,
            }
        }
        const { taskManagement, workloadManagement } = pairedFlags()
        return {
            stateArgs: ['--state-dir', directory],
            entry: 'host',
            flags: [
                ...(taskManagement ? ['--allow-task-management'] : []),
                ...(workloadManagement ? ['--allow-workload-management'] : []),
            ],
            env: pairedEnvironment(),
        }
    }

    async function call(directory, subcommand, extra, input) {
        if (!existsSync(executable)) throw failure('The collector is missing. Reinstall NodeStats.')
        const { stateArgs, entry, flags, env: callEnv } = target(directory)
        return runCollector({
            spawnProcess,
            executable,
            args: ['config', subcommand, ...stateArgs, '--entry', entry, ...flags, ...extra],
            env: callEnv,
            input,
        })
    }

    async function show(directory) {
        return parseDocument(await call(directory, 'show', ['--json']), isState)
    }

    async function readOverlay(directory) {
        try {
            const text = await readFile(join(directory, overlayFile), 'utf8')
            if (text.length > maxOverlayBytes) throw failure('The settings file is too large.')
            return text
        } catch (error) {
            if (error?.code === 'ENOENT') return null
            throw error
        }
    }

    async function copyOverlay(from, to) {
        const text = await readOverlay(from)
        const destination = join(to, overlayFile)
        if (text === null) {
            await unlink(destination).catch((error) => {
                if (error?.code !== 'ENOENT') throw error
            })
            return
        }
        await mkdir(to, { recursive: true, mode: 0o700 })
        const temporary = join(to, `.desktop-settings.${randomUUID()}.tmp`)
        try {
            await writeFile(temporary, text, { mode: 0o600 })
            await rename(temporary, destination)
        } catch (error) {
            await unlink(temporary).catch(() => undefined)
            throw error
        }
    }

    async function matchPaired(localDirectory, directory) {
        const [local, paired] = await Promise.all([readOverlay(localDirectory), readOverlay(directory)])
        if (local === paired) return false
        await copyOverlay(localDirectory, directory)
        return true
    }

    async function readPaired(account, local) {
        if (!account) return null
        const directory = pairedDirectory(account)
        if (!existsSync(directory)) return null
        try {
            await matchPaired(dirname(local.files.overlay.path), directory)
            return { state: await show(directory) }
        } catch (error) {
            return { error: error.message }
        }
    }

    return {
        /**
         * Reads the settings of the local collector and of the signed in account's paired collector.
         *
         * @param {string | null} account The signed in account, or null.
         * @returns {Promise<{ local: object, paired: { state?: object, error?: string } | null }>} Both states.
         */
        async read(account) {
            const local = await show(undefined)
            return { local, paired: await readPaired(account, local) }
        },

        /**
         * Validates and stores a settings change for this machine and mirrors it to the paired collector.
         *
         * Enabling a capability that changes the machine asks for a native confirmation first.
         *
         * @param {string | null} account The signed in account, or null.
         * @param {object} patch JSON merge patch in the shape of the settings file.
         * @returns {Promise<object>} The outcome with the new states, or the errors per key.
         */
        async apply(account, patch) {
            if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) {
                throw failure('Invalid settings change')
            }
            const input = JSON.stringify(patch)
            if (input.length > maxPatchBytes) throw failure('The settings change is too large.')
            const before = await show(undefined)
            const escalations = escalationsOf(before, patch)
            if (escalations.length > 0) {
                const allowed = await confirm({
                    title: 'Allow changes on this computer?',
                    message: 'NodeStats wants to allow actions that change this computer.',
                    detail: escalations.map(({ label }) => `• ${label}`).join('\n'),
                })
                if (allowed !== true) return { ok: false, cancelled: true, local: before }
            }
            const outcome = parseDocument(await call(undefined, 'apply', [], input), isOutcome)
            if (!outcome.ok) {
                return { ok: false, errors: outcome.errors ?? [], local: outcome.state ?? before }
            }
            const result = {
                ok: true,
                clamped: outcome.clamped ?? [],
                replacedInvalidOverlay: outcome.replacedInvalidOverlay === true,
                previousRevision: { local: outcome.previousPolicyRevision, paired: null },
                restart: { local: outcome.restartRequired === true, paired: false },
                local: outcome.state,
                paired: null,
            }
            if (!account) return result
            const directory = pairedDirectory(account)
            if (!existsSync(directory)) return result
            try {
                const pairedBefore = await show(directory)
                await copyOverlay(dirname(outcome.state.files.overlay.path), directory)
                const pairedAfter = await show(directory)
                result.previousRevision.paired = pairedBefore.policy.revision
                result.restart.paired = restartNeeded(pairedBefore, pairedAfter)
                result.paired = { state: pairedAfter }
            } catch (error) {
                result.paired = { error: error.message }
            }
            return result
        },

        /**
         * Makes the paired collector of an account use the local settings, before that collector starts.
         *
         * @param {string | null} account The account that signed in or became the current one.
         * @returns {Promise<void>} Resolves when the settings file of the paired state directory matches.
         */
        async syncAccount(account) {
            if (!account) return
            const local = await show(undefined)
            await matchPaired(dirname(local.files.overlay.path), pairedDirectory(account))
        },
    }
}

module.exports = { createAgentSettings, escalationsOf, restartNeeded }
