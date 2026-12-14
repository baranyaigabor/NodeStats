/**
 * Tolerant reader of the `uptimeChecks` section an agent reports: the latest result of every probe an administrator
 * configured, and the probes the agent refused to run. Every check is read on its own, so one malformed result
 * never hides the others.
 * @module
 */
import { z } from 'zod'
import { NETWORK_SECTION_LIMITS, UptimeCheckResultSchema } from '@fullstack-starter/shared'
import { parseSectionPayload } from '@/lib/monitor/sections/section-payload'
import type { NodeSection } from '@/lib/monitor/sections/section-model'
import { lenient, parseEntries } from '../insights/tolerant'

const timestamp = z.iso.datetime({ offset: true })
const count = z.number().int().min(0)

const CheckWireSchema = UptimeCheckResultSchema.extend({
    changedAt: lenient(timestamp),
    timeoutSeconds: lenient(z.number().int().min(1)),
    failureThreshold: lenient(z.number().int().min(1)),
    tls: lenient(
        z.object({
            error: lenient(z.string().max(1024)),
            notAfter: lenient(timestamp),
            daysRemaining: lenient(z.number().int()),
        }),
    ),
    consecutiveFailures: lenient(count),
})

const RejectedWireSchema = z.object({
    name: z.string().max(64),
    reason: lenient(z.string().max(160)),
})

const SectionWireSchema = z.object({
    checks: lenient(z.array(z.unknown()).max(NETWORK_SECTION_LIMITS.uptimeChecks)),
    rejected: lenient(z.array(z.unknown()).max(NETWORK_SECTION_LIMITS.uptimeChecks)),
})

/** One probe as the agent reports it. */
export type AgentCheck = z.infer<typeof CheckWireSchema>

/** A probe the agent refused to run, with the reason it gave. */
export type RejectedCheck = z.infer<typeof RejectedWireSchema>

/** What the `uptimeChecks` section says. */
export interface UptimeChecksReading {
    readonly checks: readonly AgentCheck[]
    readonly rejected: readonly RejectedCheck[]
    /** Entries that did not match the contract and were left out. */
    readonly skipped: number
}

/**
 * Reads the `uptimeChecks` section.
 * @param section The section of the node, or `undefined` while it loads.
 * @returns The reading, or `undefined` when the section carries no data.
 */
export function readUptimeChecks(section: NodeSection | undefined): UptimeChecksReading | undefined {
    const wire = parseSectionPayload(section, SectionWireSchema)
    if (wire === undefined) return undefined
    const checks = parseEntries(CheckWireSchema, wire.checks)
    const rejected = parseEntries(RejectedWireSchema, wire.rejected)
    return { checks: checks.entries, rejected: rejected.entries, skipped: checks.skipped + rejected.skipped }
}
