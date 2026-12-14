import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto'
import type { NotificationChannelId } from '@fullstack-starter/shared'

const NONCE_BYTES = 12
const AUTH_TAG_BYTES = 16
const KEY_CONTEXT = 'nodestats-web-notifications-v1'

function destinationKey(): Buffer {
    return createHmac('sha256', process.env.BETTER_AUTH_SECRET!).update(KEY_CONTEXT).digest()
}

function additionalData(userId: string, channel: NotificationChannelId): Buffer {
    return Buffer.from(JSON.stringify([userId, channel]))
}

/**
 * Encrypts a validated destination so provider credentials never rest in plain text.
 * The channel is stored inside the ciphertext as well to stay readable by earlier releases.
 * @param userId Owner account, bound to the ciphertext.
 * @param channel Channel the destination belongs to, bound to the ciphertext.
 * @param config Validated provider configuration.
 */
export function encryptDestination(userId: string, channel: NotificationChannelId, config: object): string {
    const nonce = randomBytes(NONCE_BYTES)
    const cipher = createCipheriv('aes-256-gcm', destinationKey(), nonce).setAAD(additionalData(userId, channel))
    const message = Buffer.concat([cipher.update(JSON.stringify({ channel, ...config })), cipher.final()])
    return Buffer.concat([nonce, cipher.getAuthTag(), message]).toString('base64')
}

/**
 * Decrypts a stored destination and returns the provider configuration.
 * @param userId Owner account the ciphertext is bound to.
 * @param channel Channel the ciphertext is bound to.
 * @param packet Stored base64 ciphertext.
 */
export function decryptDestination(userId: string, channel: NotificationChannelId, packet: string): unknown {
    const bytes = Buffer.from(packet, 'base64')
    const tagEnd = NONCE_BYTES + AUTH_TAG_BYTES
    const decipher = createDecipheriv('aes-256-gcm', destinationKey(), bytes.subarray(0, NONCE_BYTES))
        .setAAD(additionalData(userId, channel))
        .setAuthTag(bytes.subarray(NONCE_BYTES, tagEnd))
    const plain = Buffer.concat([decipher.update(bytes.subarray(tagEnd)), decipher.final()]).toString('utf8')
    const config: Record<string, unknown> = JSON.parse(plain)
    delete config.channel
    return config
}
