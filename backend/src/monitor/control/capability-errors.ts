import {
    ConflictException,
    ForbiddenException,
    HttpException,
    HttpStatus,
    NotFoundException,
    UnprocessableEntityException,
} from '@nestjs/common'
import type { CapabilityDenialReason, ControlCapability } from '@fullstack-starter/shared'

type Refusal = { status: 'forbidden' | 'conflict'; code: string; message: string }

const REFUSALS: Record<CapabilityDenialReason, Refusal> = {
    unknown: {
        status: 'conflict',
        code: 'CAPABILITY_UNKNOWN',
        message: 'The agent has not reported this capability yet',
    },
    stale: {
        status: 'conflict',
        code: 'CAPABILITY_STALE',
        message: 'The last capability report of the agent is too old',
    },
    readOnly: { status: 'forbidden', code: 'CAPABILITY_READ_ONLY', message: 'The agent runs in read-only mode' },
    capabilityMissing: {
        status: 'forbidden',
        code: 'CAPABILITY_MISSING',
        message: 'The local policy of the agent does not allow this action',
    },
    engineUnavailable: {
        status: 'conflict',
        code: 'ENGINE_UNAVAILABLE',
        message: 'The required engine is not reachable on the host',
    },
    engineDenied: {
        status: 'forbidden',
        code: 'ENGINE_DENIED',
        message: 'The host denied access to the required engine',
    },
    engineUnknown: {
        status: 'conflict',
        code: 'ENGINE_UNKNOWN',
        message: 'The agent has not reported the state of the required engine',
    },
    notSupported: {
        status: 'forbidden',
        code: 'NOT_SUPPORTED',
        message: 'The agent does not support this action',
    },
}

const UNKNOWN_MESSAGES: Record<ControlCapability, string> = {
    processRead: 'Task Manager is offline or disabled',
    processKill: 'Task Manager is offline or disabled',
    dockerControl: 'Workload controls are disabled or the host is offline',
    kubernetesControl: 'Workload controls are disabled or the host is offline',
    logRead: 'Workload controls are disabled or the host is offline',
    benchmark: 'Benchmarks are unavailable on this host',
    stress: 'Stress and stability tests are unavailable on this host',
    updater: 'Updates are unavailable on this host',
    cleanup: 'Cleanup is unavailable on this host',
    serviceControl: 'Service and startup item controls are unavailable on this host',
}

function build(refusal: Refusal, message: string): HttpException {
    const body = { message, code: refusal.code }
    return refusal.status === 'forbidden' ? new ForbiddenException(body) : new ConflictException(body)
}

/**
 * The refusal sent when the capability gate denies a command, with a stable `code` the UI can explain.
 * An unknown capability keeps the wording of the original Task Manager and workload endpoints.
 *
 * @param reason Why the capability is not effective.
 * @param capability The capability the command needs.
 * @param context Optional words put in front of the reason when a command needs a second capability.
 */
export function capabilityRefusal(
    reason: CapabilityDenialReason,
    capability: ControlCapability,
    context?: string,
): HttpException {
    const refusal = REFUSALS[reason]
    const message = reason === 'unknown' ? UNKNOWN_MESSAGES[capability] : refusal.message
    return build(refusal, context ? `${context}: ${message}` : message)
}

/** The node cannot be reached at all. */
export function offlineRefusal(message: string): HttpException {
    return new ConflictException({ message, code: 'AGENT_OFFLINE' })
}

/** The target of the command is gone or not eligible. */
export function targetRefusal(message: string): HttpException {
    return new ConflictException({ message, code: 'TARGET_UNAVAILABLE' })
}

/** Another command of the same family is queued or running on the host. */
export function inProgressRefusal(message: string): HttpException {
    return new ConflictException({ message, code: 'COMMAND_IN_PROGRESS' })
}

/** The node already holds as many active commands as allowed. */
export function queueFullRefusal(): HttpException {
    return new HttpException(
        { message: 'Too many active commands on this node', code: 'RATE_LIMITED' },
        HttpStatus.TOO_MANY_REQUESTS,
    )
}

/** The command kind has its own endpoint and is not accepted by the generic command endpoint. */
export function dedicatedKindRefusal(kind: string): HttpException {
    return new UnprocessableEntityException({
        message: `The command kind ${kind} is started through its own endpoint`,
        code: 'COMMAND_KIND_DEDICATED',
    })
}

/** The node or command does not exist for this account. */
export function missingRefusal(message: string): HttpException {
    return new NotFoundException(message)
}
