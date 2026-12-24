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

const BACKLOG_ENABLED_DEFAULT = true
const BACKLOG_MAX_MB_DEFAULT = 64
const BACKLOG_MAX_MB_MIN = 1
const BACKLOG_MAX_MB_MAX = 4096

function clampBacklogMaxMb(value) {
    return Math.min(BACKLOG_MAX_MB_MAX, Math.max(BACKLOG_MAX_MB_MIN, value))
}

function stripTomlComment(raw) {
    let inSingle = false
    let inDouble = false
    let escaped = false
    for (let i = 0; i < raw.length; i++) {
        const ch = raw[i]
        if (escaped) {
            escaped = false
            continue
        }
        if (inDouble && ch === '\\') {
            escaped = true
            continue
        }
        if (!inSingle && ch === '"') inDouble = !inDouble
        else if (!inDouble && ch === "'") inSingle = !inSingle
        else if (!inSingle && !inDouble && ch === '#') return raw.slice(0, i)
    }
    return raw
}

function findBacklogSection(lines) {
    const start = lines.findIndex((line) => /^[ \t]*\[backlog\][ \t]*(?:#.*)?$/.test(line))
    if (start === -1) return null
    let end = lines.length
    for (let i = start + 1; i < lines.length; i++) {
        if (/^[ \t]*\[/.test(lines[i])) {
            end = i
            break
        }
    }
    return { start, end }
}

/**
 * Reads the `[backlog]` table (`enabled`, `max_mb`) from a TOML document.
 *
 * @param {string | null | undefined} text TOML source text.
 * @returns {{ enabled?: boolean, max_mb?: number }} Parsed values, omitting missing or unrecognized keys.
 */
function parseBacklogToml(text) {
    if (typeof text !== 'string' || text.length === 0) return {}
    const lines = text.split(/\r?\n/)
    const section = findBacklogSection(lines)
    if (!section) return {}
    const result = {}
    for (let i = section.start + 1; i < section.end; i++) {
        const body = stripTomlComment(lines[i]).trim()
        if (!body) continue
        const match = /^([a-z_]+)\s*=\s*(.+)$/.exec(body)
        if (!match) continue
        const [, key, rawValue] = match
        const value = rawValue.trim()
        if (key === 'enabled' && (value === 'true' || value === 'false')) {
            result.enabled = value === 'true'
        } else if (key === 'max_mb' && /^-?\d+$/.test(value)) {
            const parsed = Number.parseInt(value, 10)
            if (Number.isSafeInteger(parsed)) result.max_mb = parsed
        }
    }
    return result
}

/**
 * Replaces, appends, or removes the `[backlog]` table in a TOML document while preserving all other sections.
 *
 * @param {string | null | undefined} text Existing TOML document.
 * @param {{ enabled?: boolean, max_mb?: number } | null | undefined} backlog Desired `[backlog]` entries.
 * @returns {string} Updated TOML document.
 */
function writeBacklogToml(text, backlog) {
    const source = typeof text === 'string' ? text : ''
    const hasEnabled = typeof backlog?.enabled === 'boolean'
    const hasMaxMb = Number.isInteger(backlog?.max_mb)
    const sectionLines = hasEnabled || hasMaxMb ? ['[backlog]'] : []
    if (hasEnabled) sectionLines.push(`enabled = ${backlog.enabled}`)
    if (hasMaxMb) sectionLines.push(`max_mb = ${backlog.max_mb}`)

    const lines = source.length === 0 ? [] : source.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n')
    const existing = findBacklogSection(lines)

    if (existing) {
        let { start, end } = existing
        const hasFollowingSection = end < lines.length
        if (sectionLines.length === 0) {
            while (start > 0 && lines[start - 1].trim() === '' && (end === lines.length || lines[end].trim() === '')) {
                start--
            }
            const next = [...lines.slice(0, start), ...lines.slice(end)]
            return next.length === 0 ? '' : `${next.join('\n')}\n`
        }
        const replacement = hasFollowingSection ? [...sectionLines, ''] : sectionLines
        return `${[...lines.slice(0, start), ...replacement, ...lines.slice(end)].join('\n')}\n`
    }

    if (sectionLines.length === 0) return source
    const trimmed = [...lines]
    while (trimmed.length > 0 && trimmed[trimmed.length - 1].trim() === '') trimmed.pop()
    const next = trimmed.length === 0 ? sectionLines : [...trimmed, '', ...sectionLines]
    return `${next.join('\n')}\n`
}

/**
 * Validates a `backlog` JSON merge-patch object before writing `desktop-settings.toml`.
 *
 * @param {unknown} value The `patch.backlog` payload.
 * @returns {{ errors: { key: string, reason: string }[], updates: { enabled?: boolean | null, max_mb?: number | null } }}
 */
function validateBacklogPatch(value) {
    if (value === null) {
        return { errors: [], updates: { enabled: null, max_mb: null } }
    }
    if (typeof value !== 'object' || Array.isArray(value)) {
        return {
            errors: [{ key: 'backlog', reason: 'must be an object or null' }],
            updates: {},
        }
    }
    const errors = []
    const updates = {}
    for (const key of Object.keys(value)) {
        if (key !== 'enabled' && key !== 'max_mb') {
            errors.push({ key: `backlog.${key}`, reason: 'unknown setting' })
        }
    }
    if (Object.hasOwn(value, 'enabled')) {
        const enabled = value.enabled
        if (enabled === null || typeof enabled === 'boolean') updates.enabled = enabled
        else errors.push({ key: 'backlog.enabled', reason: 'must be true, false or null' })
    }
    if (Object.hasOwn(value, 'max_mb')) {
        const maxMb = value.max_mb
        if (maxMb === null) {
            updates.max_mb = null
        } else if (
            typeof maxMb === 'number' &&
            Number.isInteger(maxMb) &&
            maxMb >= BACKLOG_MAX_MB_MIN &&
            maxMb <= BACKLOG_MAX_MB_MAX
        ) {
            updates.max_mb = maxMb
        } else {
            errors.push({
                key: 'backlog.max_mb',
                reason: `must be a whole number between ${BACKLOG_MAX_MB_MIN} and ${BACKLOG_MAX_MB_MAX}`,
            })
        }
    }
    return { errors, updates }
}

function hasAnyBacklogValue(backlog) {
    return typeof backlog?.enabled === 'boolean' || Number.isInteger(backlog?.max_mb)
}

function mergeBacklogValues(current, updates) {
    const next = { ...current }
    if (Object.hasOwn(updates, 'enabled')) {
        if (updates.enabled === null) delete next.enabled
        else next.enabled = updates.enabled
    }
    if (Object.hasOwn(updates, 'max_mb')) {
        if (updates.max_mb === null) delete next.max_mb
        else next.max_mb = updates.max_mb
    }
    return next
}

function hasNativeBacklog(state) {
    return (
        Array.isArray(state?.keys) &&
        state.keys.some((entry) => entry.key === 'backlog.enabled' || entry.key === 'backlog.max_mb')
    )
}

const privilegeLabels = {
    allow_cleanup: 'Delete unused Docker images, volumes and build cache',
    allow_service_control: 'Enable, disable, start, stop and restart user startup items and services',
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

    async function readTextIfPresent(filePath) {
        if (!filePath) return null
        try {
            const text = await readFile(filePath, 'utf8')
            if (text.length > maxOverlayBytes) throw failure('The settings file is too large.')
            return text
        } catch (error) {
            if (error?.code === 'ENOENT') return null
            throw error
        }
    }

    async function readOverlay(directory) {
        return readTextIfPresent(join(directory, overlayFile))
    }

    async function writeFileAtomic(destination, text) {
        const directory = dirname(destination)
        await mkdir(directory, { recursive: true, mode: 0o700 })
        const temporary = join(directory, `.desktop-settings.${randomUUID()}.tmp`)
        try {
            await writeFile(temporary, text, { mode: 0o600 })
            await rename(temporary, destination)
        } catch (error) {
            await unlink(temporary).catch(() => undefined)
            throw error
        }
    }

    async function enrichBacklogState(state) {
        if (!state || hasNativeBacklog(state)) return state
        const [overlayText, fileText] = await Promise.all([
            readTextIfPresent(state.files?.overlay?.path),
            readTextIfPresent(state.files?.file?.path),
        ])
        const overlay = parseBacklogToml(overlayText)
        const file = parseBacklogToml(fileText)
        const enabledOverlay = typeof overlay.enabled === 'boolean' ? overlay.enabled : null
        const enabledFile = typeof file.enabled === 'boolean' ? file.enabled : null
        const enabledSource = enabledFile !== null ? 'file' : enabledOverlay !== null ? 'overlay' : 'default'
        const enabledEffective = enabledFile ?? enabledOverlay ?? BACKLOG_ENABLED_DEFAULT

        const maxMbOverlay = Number.isInteger(overlay.max_mb) ? clampBacklogMaxMb(overlay.max_mb) : null
        const maxMbFile = Number.isInteger(file.max_mb) ? clampBacklogMaxMb(file.max_mb) : null
        const maxMbSource = maxMbFile !== null ? 'file' : maxMbOverlay !== null ? 'overlay' : 'default'
        const maxMbEffective = maxMbFile ?? maxMbOverlay ?? BACKLOG_MAX_MB_DEFAULT

        return {
            ...state,
            keys: [
                ...state.keys,
                {
                    key: 'backlog.enabled',
                    group: 'backlog',
                    kind: 'bool',
                    editable: true,
                    locked: enabledFile !== null,
                    restartRequired: false,
                    raisesPrivilegeWhen: null,
                    layers: { overlay: enabledOverlay, file: enabledFile, env: null, flag: null },
                    effective: enabledEffective,
                    source: enabledSource,
                },
                {
                    key: 'backlog.max_mb',
                    group: 'backlog',
                    kind: 'mb',
                    editable: true,
                    locked: maxMbFile !== null,
                    restartRequired: false,
                    raisesPrivilegeWhen: null,
                    layers: { overlay: maxMbOverlay, file: maxMbFile, env: null, flag: null },
                    effective: maxMbEffective,
                    source: maxMbSource,
                    bounds: {
                        min: BACKLOG_MAX_MB_MIN,
                        max: BACKLOG_MAX_MB_MAX,
                        default: BACKLOG_MAX_MB_DEFAULT,
                    },
                },
            ],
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
        await writeFileAtomic(destination, text)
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
            return { state: await enrichBacklogState(await show(directory)) }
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
            const rawLocal = await show(undefined)
            const local = await enrichBacklogState(rawLocal)
            return { local, paired: await readPaired(account, rawLocal) }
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
            const rawBefore = await show(undefined)
            const before = await enrichBacklogState(rawBefore)
            const nativeBacklog = hasNativeBacklog(rawBefore)
            const hasBacklogPatch = !nativeBacklog && Object.hasOwn(patch, 'backlog')
            let backlogUpdates = {}
            if (hasBacklogPatch) {
                const validation = validateBacklogPatch(patch.backlog)
                if (validation.errors.length > 0) {
                    return { ok: false, errors: validation.errors, local: before }
                }
                const lockedErrors = []
                if (
                    Object.hasOwn(validation.updates, 'enabled') &&
                    before.keys.find((entry) => entry.key === 'backlog.enabled')?.locked
                ) {
                    lockedErrors.push({ key: 'backlog.enabled', reason: 'Pinned in config.toml. Edit it there.' })
                }
                if (
                    Object.hasOwn(validation.updates, 'max_mb') &&
                    before.keys.find((entry) => entry.key === 'backlog.max_mb')?.locked
                ) {
                    lockedErrors.push({ key: 'backlog.max_mb', reason: 'Pinned in config.toml. Edit it there.' })
                }
                if (lockedErrors.length > 0) {
                    return { ok: false, errors: lockedErrors, local: before }
                }
                backlogUpdates = validation.updates
            }
            const restPatch = hasBacklogPatch
                ? Object.fromEntries(Object.entries(patch).filter(([key]) => key !== 'backlog'))
                : patch
            const hasRestPatch = Object.keys(restPatch).length > 0
            const overlayPath = rawBefore.files.overlay.path
            const previousOverlayText = nativeBacklog ? null : await readTextIfPresent(overlayPath)
            const previousBacklog = parseBacklogToml(previousOverlayText)

            let result
            if (hasRestPatch || !hasBacklogPatch) {
                const escalations = escalationsOf(rawBefore, restPatch)
                if (escalations.length > 0) {
                    const allowed = await confirm({
                        title: 'Allow changes on this computer?',
                        message: 'NodeStats wants to allow actions that change this computer.',
                        detail: escalations.map(({ label }) => `• ${label}`).join('\n'),
                    })
                    if (allowed !== true) return { ok: false, cancelled: true, local: before }
                }
                const outcome = parseDocument(
                    await call(undefined, 'apply', [], hasBacklogPatch ? JSON.stringify(restPatch) : input),
                    isOutcome,
                )
                if (!outcome.ok) {
                    return {
                        ok: false,
                        errors: outcome.errors ?? [],
                        local: await enrichBacklogState(outcome.state ?? rawBefore),
                    }
                }
                const nextBacklog = hasBacklogPatch
                    ? mergeBacklogValues(previousBacklog, backlogUpdates)
                    : previousBacklog
                if (!nativeBacklog && (hasBacklogPatch || hasAnyBacklogValue(previousBacklog))) {
                    const writtenPath = outcome.state.files.overlay.path
                    const writtenText = await readTextIfPresent(writtenPath)
                    await writeFileAtomic(writtenPath, writeBacklogToml(writtenText, nextBacklog))
                }
                result = {
                    ok: true,
                    clamped: outcome.clamped ?? [],
                    replacedInvalidOverlay: outcome.replacedInvalidOverlay === true,
                    previousRevision: { local: outcome.previousPolicyRevision, paired: null },
                    restart: { local: outcome.restartRequired === true, paired: false },
                    local: await enrichBacklogState(outcome.state),
                    paired: null,
                }
            } else {
                const nextBacklog = mergeBacklogValues(previousBacklog, backlogUpdates)
                const nextText = writeBacklogToml(previousOverlayText, nextBacklog)
                if (nextText === '' && previousOverlayText !== null) {
                    await unlink(overlayPath).catch((error) => {
                        if (error?.code !== 'ENOENT') throw error
                    })
                } else if (nextText !== '') {
                    await writeFileAtomic(overlayPath, nextText)
                }
                result = {
                    ok: true,
                    clamped: [],
                    replacedInvalidOverlay: false,
                    previousRevision: { local: rawBefore.policy.revision, paired: null },
                    restart: { local: false, paired: false },
                    local: await enrichBacklogState(await show(undefined)),
                    paired: null,
                }
            }
            if (!account) return result
            const directory = pairedDirectory(account)
            if (!existsSync(directory)) return result
            try {
                const pairedBefore = await show(directory)
                await copyOverlay(dirname(result.local.files.overlay.path), directory)
                const pairedAfter = await show(directory)
                result.previousRevision.paired = pairedBefore.policy.revision
                result.restart.paired = restartNeeded(pairedBefore, pairedAfter)
                result.paired = { state: await enrichBacklogState(pairedAfter) }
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

module.exports = {
    createAgentSettings,
    escalationsOf,
    parseBacklogToml,
    restartNeeded,
    validateBacklogPatch,
    writeBacklogToml,
}
