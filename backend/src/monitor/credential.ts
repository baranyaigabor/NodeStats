import { createHash } from 'node:crypto'

export const hashSecret = (value: string) => createHash('sha256').update(value).digest('hex')
export function nodeCredentialHash(authorization: string | undefined) {
    const token = authorization?.match(/^Bearer (ns_[a-f0-9]{64})$/i)?.[1]
    return token ? hashSecret(token) : undefined
}

/**
 * Derives the device credential that belongs to a random secret. Pairing and enrollment both issue
 * credentials in this one format, and only the hash of the result is ever stored.
 */
export const deviceCredentialFor = (secret: string) => 'ns_' + hashSecret('node credential:' + secret)
