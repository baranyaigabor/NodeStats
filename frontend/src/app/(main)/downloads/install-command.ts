import { ENROLLMENT_TOKEN_PATTERN } from '@fullstack-starter/shared'

/** The shell family an install command is written for. */
export type InstallShell = 'posix' | 'powershell'

/** Everything needed to turn an enrollment into the commands a user pastes into a terminal. */
export type InstallRequest = {
    shell: InstallShell
    binary: string
    server: string
    token: string
    label?: string
}

/** Raised when a value cannot be placed into a terminal command without changing its meaning. */
export class InstallCommandError extends Error {
    constructor(message: string) {
        super(message)
        this.name = 'InstallCommandError'
    }
}

const TERMINAL_UNSAFE_TEXT = /[\p{Cc}\u2028\u2029\u202A-\u202E\u2066-\u2069]/u
const POWERSHELL_SINGLE_QUOTES = /['\u2018\u2019\u201A\u201B]/g
const POSIX_SINGLE_QUOTE = /'/g
const DEFAULT_API_BASE = '/api'

function assertPlainText(value: string, subject: string): void {
    if (TERMINAL_UNSAFE_TEXT.test(value)) {
        throw new InstallCommandError(`${subject} contains characters that cannot be pasted into a terminal safely`)
    }
}

/**
 * Quotes a value as one POSIX shell word. Single quotes switch off every expansion, so the only
 * character that needs care is the single quote itself, which closes, escapes and reopens the string.
 */
export function quotePosix(value: string): string {
    assertPlainText(value, 'The value')
    return `'${value.replace(POSIX_SINGLE_QUOTE, () => `'\\''`)}'`
}

/**
 * Quotes a value as one PowerShell string literal. PowerShell treats the typographic single quotes
 * as string delimiters as well, so each of them is doubled together with the ASCII apostrophe.
 */
export function quotePowerShell(value: string): string {
    assertPlainText(value, 'The value')
    return `'${value.replace(POWERSHELL_SINGLE_QUOTES, (quote) => quote + quote)}'`
}

/**
 * Resolves the origin an agent must contact from the API base the web app is configured with.
 * A relative base means the API is served next to the page.
 */
export function resolveServerOrigin(apiBase: string | undefined, pageOrigin: string): string {
    const base = apiBase?.trim() || DEFAULT_API_BASE
    const origin = new URL(base, pageOrigin)
    if (origin.protocol !== 'https:' && origin.protocol !== 'http:') {
        throw new InstallCommandError('The server address must use http or https')
    }
    return origin.origin
}

function assertServer(server: string, shell: InstallShell): void {
    assertPlainText(server, 'The server address')
    let protocol: string
    try {
        protocol = new URL(server).protocol
    } catch {
        throw new InstallCommandError('The server address is not a valid URL')
    }
    if (protocol !== 'https:' && protocol !== 'http:') {
        throw new InstallCommandError('The server address must use http or https')
    }
    if (shell === 'powershell' && server.includes('"')) {
        throw new InstallCommandError('Windows PowerShell cannot pass a server address that contains a double quote')
    }
}

function assertToken(token: string): void {
    if (!ENROLLMENT_TOKEN_PATTERN.test(token)) {
        throw new InstallCommandError('The enrollment token has an unexpected format')
    }
}

function posixEnrollLine({ binary, server, token, label }: InstallRequest): string {
    const name = label ? ` --name=${quotePosix(label)}` : ''
    return `${binary} enroll --token=${quotePosix(token)} --server=${quotePosix(server)}${name} && ${binary} setup`
}

function powershellEnrollLines({ binary, server, token, label }: InstallRequest): string[] {
    const enroll = `${binary} enroll --token ${quotePowerShell(token)} --server ${quotePowerShell(server)}`
    const setup = `if ($?) { ${binary} setup }`
    if (!label) return [enroll, setup]
    return [`$env:NODESTATS_NAME = ${quotePowerShell(label)}`, enroll, setup, 'Remove-Item Env:NODESTATS_NAME']
}

/**
 * Builds the commands that enroll the host with a one-time token and then register it as a service.
 * The label travels through an environment variable on PowerShell because Windows PowerShell 5.1
 * does not escape double quotes when it starts a native program.
 */
export function enrollmentLines(request: InstallRequest): string[] {
    assertToken(request.token)
    assertServer(request.server, request.shell)
    if (request.label !== undefined) assertPlainText(request.label, 'The label')
    switch (request.shell) {
        case 'posix':
            return [posixEnrollLine(request)]
        case 'powershell':
            return powershellEnrollLines(request)
        default: {
            const unreachable: never = request.shell
            throw new InstallCommandError(`Unsupported shell ${String(unreachable)}`)
        }
    }
}

const ENV_FILE_SERVER = /^https?:\/\/[A-Za-z0-9.:[\]-]+$/

function assertEnvFileServer(server: string): void {
    assertServer(server, 'posix')
    if (!ENV_FILE_SERVER.test(server)) {
        throw new InstallCommandError('The server address cannot be written to an environment file safely')
    }
}

/**
 * Builds the command that writes the private `nodestats.env` file a Docker Compose service reads.
 * The token never appears in the compose file itself, so the compose file can be shared safely.
 */
export function composeEnvFileLines(server: string, token: string): string[] {
    assertToken(token)
    assertEnvFileServer(server)
    return [
        `umask 077 && printf 'NODESTATS_SERVER=%s\\nNODESTATS_ENROLL_TOKEN=%s\\n' ${quotePosix(server)} ${quotePosix(token)} > nodestats.env`,
    ]
}

/**
 * Builds the commands that store the token in a Kubernetes Secret and install the Helm chart.
 * The Secret keeps the token out of the release values and out of the rendered manifests.
 */
export function kubernetesLines(server: string, token: string): string[] {
    assertToken(token)
    assertEnvFileServer(server)
    return [
        `kubectl create secret generic nodestats-enrollment --from-literal=token=${quotePosix(token)}`,
        `helm install nodestats-client ./deploy/helm/nodestats-agent --set server=${quotePosix(server)} --set enrollment.existingSecret=nodestats-enrollment`,
    ]
}
