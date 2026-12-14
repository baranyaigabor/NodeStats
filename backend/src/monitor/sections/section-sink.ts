import { Injectable, Logger, SetMetadata, type OnModuleInit } from '@nestjs/common'
import { DiscoveryService, Reflector } from '@nestjs/core'
import {
    RESERVED_SECTION_NAMES,
    SAMPLE_SECTION_SCHEMAS,
    SECTION_MAX_BYTES,
    SECTION_NAME_PATTERN,
    SectionMetaSchema,
    omitSectionMeta,
    sectionIsCurrent,
    type MonitorSample,
    type SectionMeta,
    type SectionStatus,
    type SectionValidation,
} from '@fullstack-starter/shared'
import type { PoolClient } from 'pg'
import type { z } from 'zod'
import type { SampleNode } from '../control/command-service.js'
import { SectionDrops, type SectionDropReason } from './section-drops.js'
import { SectionStore, type SectionUpsert } from './section-store.js'

const SECTION_SINK_METADATA = 'nodestats:sample-section-sink'

/** Shortest gap between two log lines about the same problem of the same section. */
const LOG_INTERVAL_MS = 60_000

/** Most sections of one sample the registry looks at. */
const MAX_SECTIONS_PER_SAMPLE = 64

/** Highest `version` field a section may report as its `sectionVersion`. */
const MAX_SECTION_VERSION = 1_000

/** Longest section name written to a log line. */
const LOGGED_NAME_LENGTH = 32

/** Top-level sample fields that are not sections. */
const NON_SECTION_FIELDS: ReadonlySet<string> = new Set([...RESERVED_SECTION_NAMES, 'desktopApp'])

/** What the ingest hands over for one accepted sample. */
export type SampleIngest = {
    client: PoolClient
    node: SampleNode
    sample: MonitorSample
    receivedAt: Date
}

/** What a sink receives for one section: the ingest context plus the validated payload and metadata. */
export type SampleSectionContext<Payload = unknown> = SampleIngest & {
    payload: Payload
    meta: SectionMeta
    previousStatus?: SectionStatus
}

/** A change of the reported status of a section, including its first report (`from` is then absent). */
export type SectionStateChange = {
    client: PoolClient
    nodeId: string
    userId: string
    section: string
    from?: SectionStatus
    to: SectionStatus
    receivedAt: Date
}

/**
 * The behavior a package adds for one named section. Every hook is optional except the validator.
 *
 * The registry stores the section in the generic section store before any hook runs, validates it with
 * `schema`, and calls the hooks inside the locked ingest transaction of the node. Hooks use `client` for every
 * query, never depend on each other and treat a missing section as no change.
 */
export interface SampleSectionSink<Payload = unknown> {
    /** The section name. A camelCase ASCII identifier that is neither reserved nor used by another sink. */
    readonly section: string
    /** Validates the payload fields. The metadata fields are read separately by the registry. */
    readonly schema: z.ZodType<Payload>
    /** Set to `false` when the sink keeps the section somewhere else and the generic store should skip it. */
    readonly persist?: boolean
    /**
     * Upsert hook: called after the store accepted a delivery with a valid payload, whatever its status. A sink
     * replaces stored state only when `sectionIsCurrent(meta)` holds and may still record the reported status.
     */
    ingest?(context: SampleSectionContext<Payload>): Promise<void>
    /** Event hook: called when the reported status differs from the stored one, for example `ok` to `denied`. */
    stateChanged?(change: SectionStateChange): Promise<void>
}

/** Marks a provider as a sample section sink. The registry collects every marked provider of the application. */
export const SectionSink = () => SetMetadata(SECTION_SINK_METADATA, true)

function isSampleSectionSink(value: unknown): value is SampleSectionSink {
    const candidate = value as Partial<SampleSectionSink> | null
    return typeof candidate?.section === 'string' && typeof candidate.schema?.safeParse === 'function'
}

type AdmittedSection = {
    name: string
    meta: SectionMeta
    kind: SectionValidation
    sink?: SampleSectionSink
    payload?: unknown
    stored?: Record<string, unknown>
    version: number
}

const isSectionValue = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value)

function valueOf(section: Record<string, unknown>, meta: SectionMeta): Record<string, unknown> | undefined {
    return sectionIsCurrent(meta) ? omitSectionMeta(section) : undefined
}

function versionOf(raw: Record<string, unknown>): number {
    const { version } = raw
    return typeof version === 'number' && Number.isInteger(version) && version >= 1 && version <= MAX_SECTION_VERSION
        ? version
        : 1
}

/**
 * Handles the named sections of every accepted sample. A section is checked, stored in the generic section
 * store and handed to the sink registered for its name. A package adds a section by registering a sink or by
 * adding a schema to `SAMPLE_SECTION_SCHEMAS`, never by editing the ingest.
 *
 * - A name with a validator (a sink or a shared schema) is validated and stored `typed`.
 * - Any other name that follows the generic rules (camelCase name, JSON object, at most `SECTION_MAX_BYTES`,
 *   a `status` field) is stored `unvalidated`.
 * - Everything else is dropped and counted, and never rejects the sample.
 */
@Injectable()
export class SampleSectionRegistry {
    private readonly logger = new Logger(SampleSectionRegistry.name)
    private readonly sinks = new Map<string, SampleSectionSink>()
    private readonly lastLogged = new Map<string, number>()

    constructor(
        private readonly store: SectionStore,
        private readonly drops: SectionDrops,
    ) {}

    /**
     * Adds a sink.
     *
     * @param sink The sink to add.
     * @throws Error when the name is invalid, reserved or already registered.
     */
    register(sink: SampleSectionSink): void {
        const { section } = sink
        if (!SECTION_NAME_PATTERN.test(section)) throw new Error(`Invalid sample section name "${section}"`)
        if (NON_SECTION_FIELDS.has(section)) throw new Error(`Sample section name "${section}" is reserved`)
        if (this.sinks.has(section)) throw new Error(`Sample section "${section}" already has a sink`)
        this.sinks.set(section, sink)
    }

    /** The names of the sections that have a sink. */
    sections(): string[] {
        return [...this.sinks.keys()]
    }

    /**
     * Whether payloads of the name are validated.
     *
     * @param name The section name.
     * @returns `typed` when a sink or a shared schema validates the name, otherwise `unvalidated`.
     */
    validation(name: string): SectionValidation {
        return this.validatorOf(name) ? 'typed' : 'unvalidated'
    }

    /**
     * Stores every section the sample carries and calls the hooks of their sinks. A section that is malformed,
     * too large, refused by a limit or rejected by its sink is skipped for that sample. A hook that throws is
     * rolled back to its own savepoint, so the metrics and the other sections of the sample still commit.
     *
     * @param input The ingest context of the accepted sample.
     */
    async ingest(input: SampleIngest): Promise<void> {
        for (const [name, raw] of this.candidates(input.sample)) {
            const section = this.admit(name, raw)
            if (section) await this.run(section, input)
        }
    }

    private candidates(sample: MonitorSample): [string, Record<string, unknown>][] {
        const found: [string, Record<string, unknown>][] = []
        for (const [name, value] of Object.entries(sample)) {
            if (NON_SECTION_FIELDS.has(name) || !isSectionValue(value)) continue
            found.push([name, value])
            if (found.length === MAX_SECTIONS_PER_SAMPLE) break
        }
        return found
    }

    private validatorOf(name: string): z.ZodType | undefined {
        const sink = this.sinks.get(name)
        if (sink) return sink.schema
        return Object.hasOwn(SAMPLE_SECTION_SCHEMAS, name)
            ? SAMPLE_SECTION_SCHEMAS[name as keyof typeof SAMPLE_SECTION_SCHEMAS]
            : undefined
    }

    private admit(name: string, raw: Record<string, unknown>): AdmittedSection | undefined {
        if (!SECTION_NAME_PATTERN.test(name)) return this.drop(name, 'name')
        if (Buffer.byteLength(JSON.stringify(raw)) > SECTION_MAX_BYTES) return this.drop(name, 'size')
        const meta = SectionMetaSchema.parse(raw)
        const base = { name, meta, sink: this.sinks.get(name), version: versionOf(raw) }
        const validator = this.validatorOf(name)
        if (!validator) {
            if (typeof raw.status !== 'string') return this.drop(name, 'status')
            return { ...base, kind: 'unvalidated', stored: valueOf(raw, meta) }
        }
        const parsed = validator.safeParse(raw)
        if (parsed.success) {
            const stored = isSectionValue(parsed.data) ? valueOf(parsed.data, meta) : undefined
            return { ...base, kind: 'typed', payload: parsed.data, stored }
        }
        return sectionIsCurrent(meta) ? this.drop(name, 'invalid') : { ...base, kind: 'typed' }
    }

    private drop(name: string, reason: SectionDropReason): undefined {
        this.drops.record(name, reason)
        const shown = name.slice(0, LOGGED_NAME_LENGTH)
        this.logOnce(`${reason}:${shown}`, `Dropped the "${shown}" section: ${reason}`)
        return undefined
    }

    private async run(section: AdmittedSection, input: SampleIngest): Promise<void> {
        const savepoint = `ingest_section_${section.name}`
        await input.client.query(`SAVEPOINT ${savepoint}`)
        try {
            await this.handle(section, input)
            await input.client.query(`RELEASE SAVEPOINT ${savepoint}`)
        } catch (error) {
            await input.client.query(`ROLLBACK TO SAVEPOINT ${savepoint}`)
            this.drops.record(section.name, 'failed')
            this.logOnce(
                `failed:${section.name}`,
                `The "${section.name}" section failed: ${error instanceof Error ? error.message : 'unknown error'}`,
            )
        }
    }

    private async handle(section: AdmittedSection, input: SampleIngest): Promise<void> {
        const { sink, meta } = section
        const result = sink?.persist === false ? undefined : await this.persist(section, input)
        if (result && result.outcome !== 'stored') {
            if (result.outcome === 'budget') this.drop(section.name, 'budget')
            return
        }
        const previousStatus = result?.previousStatus
        if (sink?.ingest && section.payload !== undefined) {
            await sink.ingest({
                ...input,
                payload: section.payload,
                meta,
                ...(previousStatus ? { previousStatus } : {}),
            })
        }
        const status = meta.status ?? 'ok'
        if (result && sink?.stateChanged && previousStatus !== status) {
            await sink.stateChanged({
                client: input.client,
                nodeId: input.node.id,
                userId: input.node.user_id,
                section: section.name,
                ...(previousStatus ? { from: previousStatus } : {}),
                to: status,
                receivedAt: input.receivedAt,
            })
        }
    }

    private persist(section: AdmittedSection, input: SampleIngest): Promise<SectionUpsert> {
        const { meta } = section
        return this.store.upsert(input.client, {
            nodeId: input.node.id,
            userId: input.node.user_id,
            name: section.name,
            ...(section.stored ? { payload: section.stored } : {}),
            kind: section.kind,
            status: meta.status ?? 'ok',
            ...(meta.tier ? { tier: meta.tier } : {}),
            ...(meta.collectedAt ? { collectedAt: new Date(meta.collectedAt) } : {}),
            ...(meta.intervalMs ? { intervalMs: meta.intervalMs } : {}),
            partial: meta.partial === true,
            receivedAt: input.receivedAt,
            sectionVersion: section.version,
        })
    }

    private logOnce(key: string, message: string): void {
        const now = Date.now()
        if (now - (this.lastLogged.get(key) ?? 0) < LOG_INTERVAL_MS) return
        this.lastLogged.set(key, now)
        this.logger.warn(message)
    }
}

/** Registers every provider marked with {@link SectionSink} in the registry when the application starts. */
@Injectable()
export class SampleSectionDiscovery implements OnModuleInit {
    constructor(
        private readonly discovery: DiscoveryService,
        private readonly reflector: Reflector,
        private readonly registry: SampleSectionRegistry,
    ) {}

    onModuleInit(): void {
        for (const { instance, metatype } of this.discovery.getProviders()) {
            if (!metatype || !this.reflector.get<boolean>(SECTION_SINK_METADATA, metatype)) continue
            if (!isSampleSectionSink(instance))
                throw new Error(`${metatype.name} is marked as a section sink but does not implement SampleSectionSink`)
            this.registry.register(instance)
        }
    }
}
