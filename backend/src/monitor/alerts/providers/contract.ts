import type { NotificationChannelContract, NotificationMessage } from '@fullstack-starter/shared'

export const DEFAULT_DELIVERY_TIMEOUT_MS = 10_000
export const MAX_PROVIDER_RESPONSE_BYTES = 8192

/** Result of a guarded outbound request. The body is bounded and may be truncated. */
export type PublicPostResponse = { status: number; body: string }

export type PublicPostRequest = {
    url: string
    headers: Record<string, string>
    body: string
    timeoutMs: number
}

/** Outbound request path for user supplied targets. Implementations must refuse non public addresses. */
export type PublicPost = (request: PublicPostRequest) => Promise<PublicPostResponse>

export type MailSender = { send(message: { to: string; subject: string; text: string }): Promise<unknown> }

/** Host services a provider may use. Everything is injectable so providers stay deterministic in tests. */
export type ChannelContext = {
    fetch: typeof globalThis.fetch
    postPublic: PublicPost
    mail: MailSender
    accountEmail: () => Promise<string>
    timeoutMs: number
}

export type NotificationChannel<TConfig> = NotificationChannelContract<TConfig, ChannelContext>

/**
 * A provider whose configuration type is erased so a registry can hold all of them. Callers only pass values to
 * `describe`, `deliveryTarget` and `send` that `validateConfiguration` returned.
 */
export type ErasedChannel = {
    readonly id: NotificationChannel<unknown>['id']
    validateConfiguration(input: unknown): unknown
    describe(config: unknown): ReturnType<NotificationChannel<unknown>['describe']>
    deliveryTarget(config: unknown): string
    send(config: unknown, message: NotificationMessage, context: ChannelContext): Promise<void>
}

/**
 * Erases the configuration type of a provider for storage in a registry.
 * @param channel Typed provider.
 */
export function erase<TConfig>(channel: NotificationChannel<TConfig>): ErasedChannel {
    return {
        id: channel.id,
        validateConfiguration: (input) => channel.validateConfiguration(input),
        describe: (config) => channel.describe(config as TConfig),
        deliveryTarget: (config) => channel.deliveryTarget(config as TConfig),
        send: (config, message, context) => channel.send(config as TConfig, message, context),
    }
}

/** Thrown for a destination that fails validation. The message is safe to show and never echoes input. */
export class ChannelConfigurationError extends Error {
    constructor(message: string) {
        super(message)
        this.name = 'ChannelConfigurationError'
    }
}

/** Thrown when a provider could not deliver. The message is generic and never contains destination data. */
export class ChannelDeliveryError extends Error {
    constructor(
        message: string,
        readonly retryable: boolean,
    ) {
        super(message)
        this.name = 'ChannelDeliveryError'
    }
}

export type DeliveryPolicy = { maxAttempts: number; backoffMs: readonly number[] }

/** A test message is sent once so the user sees the real outcome immediately. */
export const TEST_DELIVERY_POLICY: DeliveryPolicy = { maxAttempts: 1, backoffMs: [] }
/** Immediate publication retries once on a transient failure. Persistent retries are handled by the dispatcher. */
export const PUBLISH_DELIVERY_POLICY: DeliveryPolicy = { maxAttempts: 2, backoffMs: [1500] }
/** The dispatcher claims one attempt at a time and schedules the next attempt itself. */
export const SINGLE_ATTEMPT_POLICY: DeliveryPolicy = TEST_DELIVERY_POLICY

export const TEST_NOTIFICATION = {
    title: 'NodeStats test notification',
    body: 'This channel can receive NodeStats alerts.',
}

/**
 * Builds the message of the "Send test message" action so it uses the same shape as a real alert.
 * @param id Unique id of this test delivery.
 * @param at Epoch milliseconds.
 */
export function testMessage(id: string, at: number): NotificationMessage {
    return { ...TEST_NOTIFICATION, kind: 'test', id, at, rule: null, node: null }
}

const sleepFor = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

/**
 * The single delivery path for test messages and real alerts. It validates the stored configuration again, enforces
 * the bounded retry policy and only lets safe errors escape.
 * @param channel Provider that implements the destination type.
 * @param rawConfig Stored destination, validated again before use.
 * @param message Notification to deliver.
 * @param context Host services for the provider.
 * @param policy Attempt limit and backoff.
 * @param sleep Injectable delay between attempts.
 */
export async function sendThroughChannel(
    channel: ErasedChannel,
    rawConfig: unknown,
    message: NotificationMessage,
    context: ChannelContext,
    policy: DeliveryPolicy,
    sleep: (ms: number) => Promise<void> = sleepFor,
): Promise<void> {
    const config = channel.validateConfiguration(rawConfig)
    for (let attempt = 1; ; attempt++) {
        try {
            await channel.send(config, message, context)
            return
        } catch (error) {
            const retryable = error instanceof ChannelDeliveryError && error.retryable
            if (!retryable || attempt >= policy.maxAttempts) throw error
            await sleep(policy.backoffMs[attempt - 1] ?? policy.backoffMs.at(-1) ?? 0)
        }
    }
}

/**
 * Classifies an HTTP status of a provider response. Rate limits and server errors are worth retrying.
 * @param status HTTP status code.
 */
export function statusFailure(status: number): ChannelDeliveryError {
    const retryable = status === 429 || status >= 500
    return new ChannelDeliveryError('Notification provider returned an error.', retryable)
}

/**
 * Posts JSON to a fixed provider origin. Redirects fail the delivery and the timeout is bounded.
 * @param context Host services.
 * @param url Provider endpoint.
 * @param body JSON body.
 */
export async function postFixedJson(context: ChannelContext, url: string, body: object): Promise<Response> {
    try {
        return await context.fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
            redirect: 'error',
            signal: AbortSignal.timeout(context.timeoutMs),
        })
    } catch {
        throw new ChannelDeliveryError('Notification provider is unreachable.', true)
    }
}
