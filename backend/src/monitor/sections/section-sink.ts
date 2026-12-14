import { Injectable, Logger, SetMetadata, type OnModuleInit } from '@nestjs/common'
import { DiscoveryService, Reflector } from '@nestjs/core'
import {
    RESERVED_SECTION_NAMES,
    SECTION_MAX_BYTES,
    SECTION_NAME_PATTERN,
    SectionMetaSchema,
    type MonitorSample,
    type SectionMeta,
} from '@fullstack-starter/shared'
import type { PoolClient } from 'pg'
import type { z } from 'zod'
import type { SampleNode } from '../control/command-service.js'

const SECTION_SINK_METADATA = 'nodestats:sample-section-sink'

/** Shortest gap between two log lines about the same problem of the same section. */
const LOG_INTERVAL_MS = 60_000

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
}

/**
 * Handles one named top-level section of a sample.
 *
 * `ingest` runs inside the locked ingest transaction of the node, after the metrics were stored and only when
 * the section is present, valid and within `SECTION_MAX_BYTES`. A sink must treat a missing section as no
 * change, only replace stored state when `sectionIsCurrent(meta)` holds, and use `client` for every query.
 * Sinks run in an undefined order and must not depend on each other.
 */
export interface SampleSectionSink<Payload = unknown> {
    /** The section name. A camelCase ASCII identifier that is neither reserved nor used by another sink. */
    readonly section: string
    /** Validates the payload fields. The metadata fields are read separately by the registry. */
    readonly schema: z.ZodType<Payload>
    ingest(context: SampleSectionContext<Payload>): Promise<void>
}

/** Marks a provider as a sample section sink. The registry collects every marked provider of the application. */
export const SectionSink = () => SetMetadata(SECTION_SINK_METADATA, true)

function isSampleSectionSink(value: unknown): value is SampleSectionSink {
    const candidate = value as Partial<SampleSectionSink> | null
    return (
        typeof candidate?.section === 'string' &&
        typeof candidate.ingest === 'function' &&
        typeof candidate.schema?.safeParse === 'function'
    )
}

/**
 * The sinks of the sample sections by name. The ingest calls {@link SampleSectionRegistry.ingest} once per
 * accepted sample, so a package adds a section by registering a sink and never by editing the ingest.
 */
@Injectable()
export class SampleSectionRegistry {
    private readonly logger = new Logger(SampleSectionRegistry.name)
    private readonly sinks = new Map<string, SampleSectionSink>()
    private readonly lastLogged = new Map<string, number>()

    /**
     * Adds a sink.
     *
     * @param sink The sink to add.
     * @throws Error when the name is invalid, reserved or already registered.
     */
    register(sink: SampleSectionSink): void {
        const { section } = sink
        if (!SECTION_NAME_PATTERN.test(section)) throw new Error(`Invalid sample section name "${section}"`)
        if ((RESERVED_SECTION_NAMES as readonly string[]).includes(section))
            throw new Error(`Sample section name "${section}" is reserved`)
        if (this.sinks.has(section)) throw new Error(`Sample section "${section}" already has a sink`)
        this.sinks.set(section, sink)
    }

    /** The names of the registered sections. */
    sections(): string[] {
        return [...this.sinks.keys()]
    }

    /**
     * Hands every registered section that the sample carries to its sink. A section that is malformed or too
     * large is skipped. A sink that throws is rolled back to its own savepoint and logged, so one faulty
     * section never rejects the sample or the other sections.
     *
     * @param input The ingest context of the accepted sample.
     */
    async ingest(input: SampleIngest): Promise<void> {
        for (const sink of this.sinks.values()) {
            const raw = input.sample[sink.section]
            if (raw === undefined) continue
            const accepted = this.admit(sink, raw)
            if (accepted) await this.run(sink, { ...input, ...accepted })
        }
    }

    private admit(sink: SampleSectionSink, raw: unknown) {
        const meta = SectionMetaSchema.safeParse(raw)
        const payload = sink.schema.safeParse(raw)
        if (!meta.success || !payload.success || Buffer.byteLength(JSON.stringify(raw)) > SECTION_MAX_BYTES) {
            this.logOnce(`skipped:${sink.section}`, `Skipped the invalid or oversized "${sink.section}" section`)
            return undefined
        }
        return { payload: payload.data, meta: meta.data }
    }

    private async run(sink: SampleSectionSink, context: SampleSectionContext): Promise<void> {
        const savepoint = `ingest_section_${sink.section}`
        await context.client.query(`SAVEPOINT ${savepoint}`)
        try {
            await sink.ingest(context)
            await context.client.query(`RELEASE SAVEPOINT ${savepoint}`)
        } catch (error) {
            await context.client.query(`ROLLBACK TO SAVEPOINT ${savepoint}`)
            this.logOnce(
                `failed:${sink.section}`,
                `The "${sink.section}" section sink failed: ${error instanceof Error ? error.message : 'unknown error'}`,
            )
        }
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
