import type {
    ControlCommandRequest,
    ControlJobState,
    ControlResultStatus,
    SupportedCommandKind,
} from '@fullstack-starter/shared'

/** Path a command took to the agent. */
export type CommandChannel = 'ws' | 'http'

/** Outcome stored with a finished command. Log excerpts are never persisted, only their length. */
export type CommandResult = {
    status: ControlResultStatus
    error?: { code: string; message: string }
    logChars?: number
}

/** Failure codes the server assigns itself. Agents may report further codes of their own. */
export const FailureCode = {
    timeout: 'timeout',
    targetUnavailable: 'targetUnavailable',
    policyDenied: 'policyDenied',
    commandExpired: 'commandExpired',
    agentError: 'agentError',
    agentRestarted: 'agentRestarted',
} as const

/** Command families that may not run twice at once on the same host, as in the original HTTP flow. */
export type CommandFamily = 'process' | 'workload' | 'update'

export const COMMAND_FAMILY_KINDS: Record<CommandFamily, readonly SupportedCommandKind[]> = {
    process: ['processForceQuit'],
    workload: ['workloadAction', 'workloadLogs'],
    update: ['selfUpdate'],
}

/** The family a command kind belongs to. */
export function commandFamily(kind: SupportedCommandKind): CommandFamily {
    if (COMMAND_FAMILY_KINDS.process.includes(kind)) return 'process'
    return COMMAND_FAMILY_KINDS.update.includes(kind) ? 'update' : 'workload'
}

type CommandBase = {
    id: string
    userId: string
    nodeId: string
    state: ControlJobState
    label: string
    requestKey: string | null
    requestedBy: string
    channel: CommandChannel | null
    attempts: number
    createdAt: Date
    expiresAt: Date
    sentAt: Date | null
    ackedAt: Date | null
    startedAt: Date | null
    timeoutAt: Date | null
    finishedAt: Date | null
    result: CommandResult | null
    failureCode: string | null
}

/** A persisted command bound to one account and one node. */
export type CommandRecord = CommandBase & ControlCommandRequest

/** Fields assigned when a command is queued. */
export type NewCommand = {
    id: string
    userId: string
    nodeId: string
    label: string
    requestKey: string | null
    requestedBy: string
    createdAt: Date
    expiresAt: Date
    request: ControlCommandRequest
}

/** Everything that can happen to a command. The lifecycle module decides which events apply in which state. */
export type CommandEvent =
    | { type: 'deliver'; at: Date; channel: CommandChannel; timeoutMs: number }
    | { type: 'ack'; at: Date; status: 'accepted' | 'running' }
    | {
          type: 'result'
          at: Date
          status: ControlResultStatus
          error?: { code: string; message: string }
          logChars?: number
      }
    | { type: 'expire'; at: Date }
    | { type: 'timeout'; at: Date }
    | { type: 'cancel'; at: Date; code: string }
    | { type: 'reject'; at: Date; code: string }
    | { type: 'requeue'; at: Date }
    | { type: 'abandon'; at: Date }

/** Column changes produced by an applied event. */
export type CommandPatch = Partial<
    Pick<
        CommandBase,
        | 'state'
        | 'channel'
        | 'attempts'
        | 'sentAt'
        | 'ackedAt'
        | 'startedAt'
        | 'timeoutAt'
        | 'finishedAt'
        | 'result'
        | 'failureCode'
    >
>

/** Result of offering an event to a command. */
export type Transition =
    { applied: true; patch: CommandPatch } | { applied: false; reason: 'terminal' | 'duplicate' | 'invalid' }
