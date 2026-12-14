import { z } from 'zod'
import { MonitorIdentitySchema } from './monitor.js'

/** Prefix of an enrollment token. A device credential starts with `ns_`, so the two never mix up. */
export const ENROLLMENT_TOKEN_PREFIX = 'nsenr_'

/** Shape of an enrollment token: the prefix and 32 random bytes in unpadded base64url. */
export const ENROLLMENT_TOKEN_PATTERN = /^nsenr_[A-Za-z0-9_-]{43}$/

/** Shape of the device credential an enrollment redeems into. Identical to the pairing credential. */
export const DEVICE_CREDENTIAL_PATTERN = /^ns_[a-f0-9]{64}$/

/** Lifetime of an enrollment when the request does not choose one. */
export const ENROLLMENT_DEFAULT_TTL_MINUTES = 15

/** Shortest lifetime an enrollment can be given. */
export const ENROLLMENT_MIN_TTL_MINUTES = 1

/** Longest lifetime an enrollment can be given unless the server configuration allows more. */
export const ENROLLMENT_MAX_TTL_MINUTES = 60

/** Pending enrollments one account may hold at the same time. */
export const ENROLLMENT_MAX_PENDING = 20

/** Longest label an enrollment can carry. */
export const ENROLLMENT_LABEL_MAX_LENGTH = 80

/** Target platforms an enrollment can be bound to. `container` covers Docker and Kubernetes agents. */
export const ENROLLMENT_PLATFORMS = ['macos', 'linux', 'windows', 'container'] as const

export const EnrollmentPlatformSchema = z.enum(ENROLLMENT_PLATFORMS)
export type EnrollmentPlatform = z.infer<typeof EnrollmentPlatformSchema>

/** A label is plain text without control characters. */
export const EnrollmentLabelSchema = z
    .string()
    .trim()
    .min(1)
    .max(ENROLLMENT_LABEL_MAX_LENGTH)
    .regex(/^[^\p{Cc}]+$/u, 'The label cannot contain control characters')

/** Body of the request that creates an enrollment. Every field is optional. */
export const EnrollmentCreateSchema = z
    .object({
        label: EnrollmentLabelSchema.optional(),
        platform: EnrollmentPlatformSchema.optional(),
        ttlMinutes: z.number().int().min(ENROLLMENT_MIN_TTL_MINUTES).optional(),
    })
    .strict()
export type EnrollmentCreate = z.infer<typeof EnrollmentCreateSchema>

const timestamp = z.iso.datetime({ offset: true })

/** A pending enrollment as the account sees it. The token is never part of it after creation. */
export const EnrollmentSchema = z.object({
    id: z.uuid(),
    label: EnrollmentLabelSchema.nullable(),
    platform: EnrollmentPlatformSchema.nullable(),
    createdAt: timestamp,
    expiresAt: timestamp,
})
export type Enrollment = z.infer<typeof EnrollmentSchema>

/** The creation response. `token` is shown exactly once and cannot be read again. */
export const EnrollmentCreatedSchema = EnrollmentSchema.extend({
    token: z.string().regex(ENROLLMENT_TOKEN_PATTERN),
})
export type EnrollmentCreated = z.infer<typeof EnrollmentCreatedSchema>

export const EnrollmentListSchema = z.object({ enrollments: z.array(EnrollmentSchema).max(ENROLLMENT_MAX_PENDING) })
export type EnrollmentList = z.infer<typeof EnrollmentListSchema>

/** Body of the unauthenticated redeem request an agent sends. */
export const EnrollmentRedeemSchema = z
    .object({
        token: z.string().regex(ENROLLMENT_TOKEN_PATTERN),
        identity: MonitorIdentitySchema,
    })
    .strict()
export type EnrollmentRedeem = z.infer<typeof EnrollmentRedeemSchema>

/** The redeem response: the new node and its credential in the format the pairing flow already uses. */
export const EnrollmentRedeemResultSchema = z.object({
    nodeId: z.uuid(),
    token: z.string().regex(DEVICE_CREDENTIAL_PATTERN),
})
export type EnrollmentRedeemResult = z.infer<typeof EnrollmentRedeemResultSchema>

/** Whether an agent platform name satisfies the platform an enrollment is bound to. */
export function enrollmentPlatformMatches(bound: EnrollmentPlatform, agentPlatform: string): boolean {
    const normalized = agentPlatform.trim().toLowerCase()
    return bound === 'container' ? normalized === 'docker' || normalized === 'kubernetes' : normalized === bound
}

/** Release channels a remote update can follow. `stable` is the default feed. */
export const UPDATE_CHANNEL_PATTERN = /^[a-z][a-z0-9-]{0,31}$/

/** Strict semantic version without pre-release or build metadata, as the signed feed publishes it. */
export const UPDATE_VERSION_PATTERN = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/

/** Arguments of the `selfUpdate` command. There is deliberately no URL: the origin is local trusted configuration. */
export const SelfUpdateArgsSchema = z
    .object({
        channel: z.string().regex(UPDATE_CHANNEL_PATTERN).optional(),
        version: z.string().regex(UPDATE_VERSION_PATTERN).optional(),
    })
    .strict()
export type SelfUpdateArgs = z.infer<typeof SelfUpdateArgsSchema>

/** Error codes an agent reports for an update job, mapped onto the shared command result. */
export const UPDATE_FAILURE_CODES = [
    'updateRolledBack',
    'updateUnsupported',
    'updateFeedUnavailable',
    'updateSignatureInvalid',
    'updateVersionUnavailable',
    'updateHashMismatch',
    'updateDownloadInterrupted',
    'updateSwapFailed',
    'updateAlreadyCurrent',
] as const

export const UpdateFailureCodeSchema = z.enum(UPDATE_FAILURE_CODES)
export type UpdateFailureCode = z.infer<typeof UpdateFailureCodeSchema>

/** The final outcome of an update job as the account sees it. */
export const UPDATE_JOB_OUTCOMES = ['pending', 'succeeded', 'rolledBack', 'failed', 'unsupported'] as const

export const UpdateJobOutcomeSchema = z.enum(UPDATE_JOB_OUTCOMES)
export type UpdateJobOutcome = z.infer<typeof UpdateJobOutcomeSchema>

/** Status of the most recent update job of a node. */
export const UpdateJobStatusSchema = z.object({
    commandId: z.uuid(),
    outcome: UpdateJobOutcomeSchema,
    reason: z.string().max(512).optional(),
    code: z.string().max(64).optional(),
    requestedAt: timestamp,
    finishedAt: timestamp.optional(),
})
export type UpdateJobStatus = z.infer<typeof UpdateJobStatusSchema>

/** Body of the request that starts an update job. */
export const UpdateJobRequestSchema = SelfUpdateArgsSchema.extend({ requestId: z.uuid().optional() }).strict()
export type UpdateJobRequest = z.infer<typeof UpdateJobRequestSchema>

/** The latest update job of a node, or `null` when none ever ran. */
export const UpdateJobViewSchema = z.object({ job: UpdateJobStatusSchema.nullable() })
export type UpdateJobView = z.infer<typeof UpdateJobViewSchema>
