import 'reflect-metadata'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { Logger } from '@nestjs/common'
import { Pool } from 'pg'
import { runMigrations } from '../../dist/database/migrations.js'
import { NodeControlStore } from '../../dist/monitor/control/node-control-store.js'
import { CapabilitiesSink } from '../../dist/monitor/sections/capabilities-sink.js'
import { OptInGate } from '../../dist/monitor/sections/opt-in-gate.js'
import { SectionDrops } from '../../dist/monitor/sections/section-drops.js'
import { sectionPolicyFromEnvironment } from '../../dist/monitor/sections/section-policy.js'
import { SampleSectionRegistry } from '../../dist/monitor/sections/section-sink.js'
import { SectionStore } from '../../dist/monitor/sections/section-store.js'
import { capabilityReport } from '../support/control-client.mjs'

export const SECOND = 1000
export const MINUTE = 60 * SECOND
export const HOUR = 60 * MINUTE
export const DAY = 24 * HOUR

/**
 * Opens a disposable database and applies the migrations.
 * @returns The pool and the warnings the section registry logged, so a test can prove that no sink failed.
 */
export async function openDatabase() {
    const url = new URL(process.env.TEST_DATABASE_URL || 'invalid:')
    assert.ok(url.pathname.endsWith('_test'), 'TEST_DATABASE_URL must select a disposable database ending in _test')
    process.env.DATABASE_URL = url.toString()
    const warnings = []
    Logger.overrideLogger(
        process.env.TEST_LOGS
            ? ['log', 'warn', 'error']
            : {
                  log() {},
                  error() {},
                  debug() {},
                  verbose() {},
                  fatal() {},
                  warn: (message) => warnings.push(String(message)),
              },
    )
    const pool = new Pool({ connectionString: url.toString(), options: '-c search_path=public' })
    await runMigrations(pool)
    return { pool, warnings }
}

export async function createUser(pool, id) {
    await pool.query('INSERT INTO "user"(id,name,email,created_at,updated_at) VALUES ($1,$1,$2,now(),now())', [
        id,
        id + '@example.test',
    ])
}

export async function createNode(pool, user, name) {
    const {
        rows: [node],
    } = await pool.query(
        `INSERT INTO monitor_node(user_id,name,platform,hostname,arch,token_hash,position,metrics,sample_at)
         VALUES ($1,$2,'linux',$2,'x86_64',$3,0,'[]',now()) RETURNING id`,
        [user, name, randomUUID()],
    )
    return node.id
}

const INGEST_ONLY_DATABASE = {
    get pool() {
        throw new Error('The ingest path writes through the transaction client and must not use the pool')
    },
}

/** Builds a registry with the given sinks. The section store only writes through the client of the ingest. */
export function createRegistry(...sinks) {
    const store = new SectionStore(INGEST_ONLY_DATABASE, sectionPolicyFromEnvironment({}))
    const gate = new OptInGate(new NodeControlStore(INGEST_ONLY_DATABASE), INGEST_ONLY_DATABASE)
    const registry = new SampleSectionRegistry(store, new SectionDrops(), gate)
    registry.register(new CapabilitiesSink(new NodeControlStore(INGEST_ONLY_DATABASE), registry))
    for (const sink of sinks) registry.register(sink)
    return registry
}

/**
 * Hands one sample to the registry inside a transaction, as the ingest of a node does.
 * @param sections Sections of the sample by name.
 */
export async function ingest(pool, registry, nodeId, sections, receivedAt = new Date()) {
    const client = await pool.connect()
    try {
        await client.query('BEGIN')
        const {
            rows: [{ user_id: userId }],
        } = await client.query('SELECT user_id FROM monitor_node WHERE id=$1', [nodeId])
        await registry.ingest({
            client,
            node: { id: nodeId, user_id: userId },
            sample: { at: receivedAt.toISOString(), metrics: [], ...sections },
            receivedAt,
        })
        await client.query('COMMIT')
    } catch (error) {
        await client.query('ROLLBACK')
        throw error
    } finally {
        client.release()
    }
}

/**
 * Builds the `capabilities` section of a sample that reports the given opt-in policy flags.
 * @param policy The policy flags, such as `{ auditEvents: false }`.
 * @param reportedAt When the agent built the report, which a newer report must follow.
 */
export function capabilitiesSection(policy, reportedAt) {
    return { capabilities: capabilityReport({ policy, reportedAt: reportedAt.toISOString() }) }
}

/** Fails when a sink logged a warning, which means that it threw and was rolled back. */
export function assertNoSinkFailures(warnings) {
    assert.deepEqual(warnings, [], 'a section sink failed')
}

export async function count(pool, sql, params = []) {
    const {
        rows: [row],
    } = await pool.query(sql, params)
    return Number(row.count)
}
