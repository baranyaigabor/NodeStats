import { randomBytes } from 'node:crypto'
import { ENROLLMENT_TOKEN_PREFIX } from '@fullstack-starter/shared'
import { hashSecret } from '../credential.js'

const TOKEN_ENTROPY_BYTES = 32

/** A freshly issued enrollment token and the hash that is stored instead of it. */
export interface IssuedEnrollmentToken {
    token: string
    tokenHash: string
}

/** Issues a random enrollment token. Only its hash is meant to be persisted. */
export function issueEnrollmentToken(): IssuedEnrollmentToken {
    const token = ENROLLMENT_TOKEN_PREFIX + randomBytes(TOKEN_ENTROPY_BYTES).toString('base64url')
    return { token, tokenHash: hashSecret(token) }
}

/** The stored hash for a presented enrollment token. */
export function enrollmentTokenHash(token: string): string {
    return hashSecret(token)
}
