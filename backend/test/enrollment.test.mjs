import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import {
    ENROLLMENT_TOKEN_PATTERN,
    EnrollmentCreateSchema,
    EnrollmentRedeemSchema,
    SelfUpdateArgsSchema,
    enrollmentPlatformMatches,
} from '@fullstack-starter/shared'
import {
    enrollmentPolicyFromEnvironment,
    expiryFrom,
    resolveTtlMinutes,
} from '../dist/monitor/enrollment/enrollment-policy.js'
import { enrollmentTokenHash, issueEnrollmentToken } from '../dist/monitor/enrollment/enrollment-token.js'

const identity = { name: 'host', platform: 'linux' }

test('enrollment tokens are random, prefixed and stored as a SHA-256 hash', () => {
    const first = issueEnrollmentToken()
    const second = issueEnrollmentToken()
    assert.match(first.token, ENROLLMENT_TOKEN_PATTERN)
    assert.notEqual(first.token, second.token)
    assert.equal(first.tokenHash, createHash('sha256').update(first.token).digest('hex'))
    assert.equal(enrollmentTokenHash(first.token), first.tokenHash)
})

test('the lifetime defaults to 15 minutes, is configurable and is bounded', () => {
    const defaults = enrollmentPolicyFromEnvironment({})
    assert.deepEqual(defaults, { defaultTtlMinutes: 15, maxTtlMinutes: 60 })
    const configured = enrollmentPolicyFromEnvironment({
        NODESTATS_ENROLLMENT_TTL_MINUTES: '30',
        NODESTATS_ENROLLMENT_MAX_TTL_MINUTES: '120',
        UNRELATED: 'ignored',
    })
    assert.deepEqual(configured, { defaultTtlMinutes: 30, maxTtlMinutes: 120 })
    assert.equal(resolveTtlMinutes(configured, undefined), 30)
    assert.equal(resolveTtlMinutes(configured, 120), 120)
    assert.throws(() => resolveTtlMinutes(configured, 121), RangeError)
    assert.deepEqual(enrollmentPolicyFromEnvironment({ NODESTATS_ENROLLMENT_TTL_MINUTES: '' }), defaults)
})

test('invalid lifetime configuration names the offending variable', () => {
    for (const environment of [
        { NODESTATS_ENROLLMENT_TTL_MINUTES: '0' },
        { NODESTATS_ENROLLMENT_TTL_MINUTES: 'soon' },
        { NODESTATS_ENROLLMENT_MAX_TTL_MINUTES: '1441' },
    ]) {
        assert.throws(() => enrollmentPolicyFromEnvironment(environment), /NODESTATS_ENROLLMENT_/)
    }
    assert.throws(
        () =>
            enrollmentPolicyFromEnvironment({
                NODESTATS_ENROLLMENT_TTL_MINUTES: '90',
                NODESTATS_ENROLLMENT_MAX_TTL_MINUTES: '60',
            }),
        /cannot exceed/,
    )
})

test('the expiry is the creation time plus the lifetime', () => {
    const now = new Date('2026-01-01T00:00:00.000Z')
    assert.equal(expiryFrom(now, 15).toISOString(), '2026-01-01T00:15:00.000Z')
})

test('creation requests accept only known, bounded fields', () => {
    assert.ok(EnrollmentCreateSchema.safeParse({}).success)
    assert.ok(EnrollmentCreateSchema.safeParse({ label: 'Rack 3', platform: 'macos', ttlMinutes: 10 }).success)
    for (const hostile of [
        { label: '' },
        { label: 'x'.repeat(81) },
        { label: 'line\nbreak' },
        { label: 'nul\u0000byte' },
        { platform: 'solaris' },
        { ttlMinutes: 0 },
        { ttlMinutes: 1.5 },
        { extra: true },
    ]) {
        assert.equal(EnrollmentCreateSchema.safeParse(hostile).success, false, JSON.stringify(hostile))
    }
    assert.ok(EnrollmentCreateSchema.safeParse({ label: `it's "quoted" $(x) \`y\` ;rm` }).success)
})

test('redeem requests need a well formed token and an identity', () => {
    const token = issueEnrollmentToken().token
    assert.ok(EnrollmentRedeemSchema.safeParse({ token, identity }).success)
    for (const body of [
        { identity },
        { token: 'nsenr_short', identity },
        { token: 'ns_' + 'a'.repeat(64), identity },
        { token: token + 'x', identity },
        { token, identity: {} },
        { token, identity, extra: 1 },
    ]) {
        assert.equal(EnrollmentRedeemSchema.safeParse(body).success, false)
    }
})

test('platform binding maps the agent platform names', () => {
    assert.equal(enrollmentPlatformMatches('linux', 'linux'), true)
    assert.equal(enrollmentPlatformMatches('macos', ' macOS '), true)
    assert.equal(enrollmentPlatformMatches('windows', 'linux'), false)
    assert.equal(enrollmentPlatformMatches('container', 'docker'), true)
    assert.equal(enrollmentPlatformMatches('container', 'kubernetes'), true)
    assert.equal(enrollmentPlatformMatches('container', 'linux'), false)
    assert.equal(enrollmentPlatformMatches('linux', 'docker'), false)
})

test('update arguments carry a channel or a version and never a URL', () => {
    assert.ok(SelfUpdateArgsSchema.safeParse({}).success)
    assert.ok(SelfUpdateArgsSchema.safeParse({ channel: 'beta', version: '2.10.0' }).success)
    for (const hostile of [
        { url: 'https://evil.example/agent' },
        { channel: 'https://evil.example' },
        { channel: '../stable' },
        { channel: 'Stable' },
        { version: '2.1' },
        { version: '2.01.0' },
        { version: '2.1.0-beta' },
    ]) {
        assert.equal(SelfUpdateArgsSchema.safeParse(hostile).success, false, JSON.stringify(hostile))
    }
})
