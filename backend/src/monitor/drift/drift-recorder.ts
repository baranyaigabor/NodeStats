import { Injectable } from '@nestjs/common'
import type { DriftScope } from '@fullstack-starter/shared'
import type { PoolClient } from 'pg'
import { stepDrift, type BaselineState, type FactChange } from './drift-diff.js'
import { parseFactKey, type FactMap, type FactSnapshot } from './drift-facts.js'

/** Days a drift event is kept. */
export const DRIFT_EVENT_RETENTION_DAYS = 400

/** Most drift events one node keeps. */
export const DRIFT_EVENT_MAX_PER_NODE = 5000

const MS_PER_DAY = 86_400_000

type StateRow = { facts: FactMap; baseline_complete: boolean }

/**
 * Applies inventory snapshots to the baseline of a node and records the differences. Every call runs inside the locked
 * ingest transaction of the node, so two deliveries never interleave and a restart continues from the stored baseline.
 */
@Injectable()
export class DriftRecorder {
    /**
     * Records one snapshot.
     * @param client Client of the ingest transaction.
     * @param nodeId Node that reported the snapshot.
     * @param scope Scope of the inventory.
     * @param snapshot Canonical snapshot.
     * @param at Server receive time, stamped on the events.
     * @returns The changes that were recorded.
     */
    async record(
        client: PoolClient,
        nodeId: string,
        scope: DriftScope,
        snapshot: FactSnapshot,
        at: Date,
    ): Promise<FactChange[]> {
        const stored = await this.load(client, nodeId, scope)
        const step = stepDrift(stored, snapshot)
        await this.save(client, nodeId, scope, step.baseline, snapshot.complete, at)
        if (!step.changes.length) return []
        await this.insertEvents(client, nodeId, scope, step.changes, at)
        await this.prune(client, nodeId, at)
        return step.changes
    }

    private async load(client: PoolClient, nodeId: string, scope: DriftScope): Promise<BaselineState | null> {
        const { rows } = await client.query<StateRow>(
            'SELECT facts, baseline_complete FROM monitor_drift_state WHERE node_id=$1 AND scope=$2 FOR UPDATE',
            [nodeId, scope],
        )
        const row = rows[0]
        return row ? { facts: row.facts, complete: row.baseline_complete } : null
    }

    private async save(
        client: PoolClient,
        nodeId: string,
        scope: DriftScope,
        baseline: BaselineState,
        complete: boolean,
        at: Date,
    ): Promise<void> {
        await client.query(
            `INSERT INTO monitor_drift_state (node_id, scope, facts, baseline_complete, complete_at, updated_at)
             VALUES ($1, $2, $3::jsonb, $4, $5, $6)
             ON CONFLICT (node_id, scope) DO UPDATE SET
                 facts = EXCLUDED.facts,
                 baseline_complete = EXCLUDED.baseline_complete,
                 complete_at = COALESCE(EXCLUDED.complete_at, monitor_drift_state.complete_at),
                 updated_at = EXCLUDED.updated_at`,
            [nodeId, scope, JSON.stringify(baseline.facts), baseline.complete, complete ? at : null, at],
        )
    }

    private async insertEvents(
        client: PoolClient,
        nodeId: string,
        scope: DriftScope,
        changes: readonly FactChange[],
        at: Date,
    ): Promise<void> {
        const parts = changes.map((change) => ({ change, key: parseFactKey(change.key) }))
        const valid = parts.filter((part) => part.key !== null)
        await client.query(
            `INSERT INTO monitor_drift_event
                 (node_id, scope, category, subject, attribute, change, old_value, new_value, detected_at)
             SELECT $1::uuid, $2::text, t.category, t.subject, t.attribute, t.change, t.old_value, t.new_value,
                    $3::timestamptz
             FROM unnest($4::text[], $5::text[], $6::text[], $7::text[], $8::text[], $9::text[])
                 WITH ORDINALITY AS t(category, subject, attribute, change, old_value, new_value, position)
             ORDER BY t.position`,
            [
                nodeId,
                scope,
                at,
                valid.map((part) => part.key?.category),
                valid.map((part) => part.key?.subject ?? null),
                valid.map((part) => part.key?.attribute),
                valid.map((part) => part.change.change),
                valid.map((part) => part.change.oldValue),
                valid.map((part) => part.change.newValue),
            ],
        )
    }

    private async prune(client: PoolClient, nodeId: string, at: Date): Promise<void> {
        await client.query(
            `DELETE FROM monitor_drift_event
             WHERE node_id = $1
               AND (detected_at < $2
                    OR id IN (SELECT id FROM monitor_drift_event WHERE node_id = $1
                              ORDER BY detected_at DESC, id DESC OFFSET $3))`,
            [nodeId, new Date(at.getTime() - DRIFT_EVENT_RETENTION_DAYS * MS_PER_DAY), DRIFT_EVENT_MAX_PER_NODE],
        )
    }
}
