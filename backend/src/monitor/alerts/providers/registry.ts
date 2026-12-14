import type { NotificationChannelId, NotificationMessage } from '@fullstack-starter/shared'
import { discordChannel, emailChannel, slackChannel, telegramChannel } from './chat-providers.js'
import { ChannelConfigurationError, erase, type ErasedChannel, type NotificationChannel } from './contract.js'
import { ntfyChannel, webhookChannel } from './custom-providers.js'

/**
 * Adapter slot of the reserved mobile push channel. The interface is fixed here so a later work package can plug in
 * an implementation without changing the alert pipeline. Nothing implements it yet.
 */
export interface PushAdapter {
    deliver(subscription: unknown, message: NotificationMessage): Promise<void>
}

export const pushUnavailableMessage = 'Mobile push delivery is not available yet.'

/** Placeholder provider that keeps the `push` id reserved and refuses every configuration. */
export const reservedPushChannel: NotificationChannel<never> = {
    id: 'push',
    validateConfiguration() {
        throw new ChannelConfigurationError(pushUnavailableMessage)
    },
    describe: () => ({ label: 'Mobile push' }),
    deliveryTarget: () => 'push',
    async send() {
        throw new ChannelConfigurationError(pushUnavailableMessage)
    },
}

const providers: Record<NotificationChannelId, ErasedChannel> = {
    discord: erase(discordChannel),
    telegram: erase(telegramChannel),
    slack: erase(slackChannel),
    email: erase(emailChannel),
    ntfy: erase(ntfyChannel),
    webhook: erase(webhookChannel),
}

/**
 * Returns the provider that implements a channel id.
 * @param id Channel id accepted by the API.
 */
export function channelProvider(id: NotificationChannelId): ErasedChannel {
    return providers[id]
}
