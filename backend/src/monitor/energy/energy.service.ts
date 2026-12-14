import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common'
import type {
    AccountEnergy,
    EnergyQuery,
    EnergySource,
    EnergySourceResponse,
    EnergyTariff,
    NodeEnergy,
} from '@fullstack-starter/shared'
import type { Pool, PoolClient } from 'pg'
import { DatabaseService } from '../../database/database.service.js'
import type { HourEnergy } from './energy-cost.js'
import { buildReport, describeEffectiveSource, periodsFor, resolveWindow, type ReportWindow } from './energy-report.js'
import {
    countTrackedNodes,
    findOwnedNode,
    readAccountHours,
    readNodeHours,
    type OwnedNode,
} from './energy-read-store.js'
import { lockNode, readCursor, resetNodeEnergy } from './energy-store.js'
import { chooseAutomaticSource, describeSource, findSelectableSource, parsePowerMetrics } from './power-source.js'
import { TariffService } from './tariff.service.js'

type HourLoader = (fromMs: number, toMs: number) => Promise<HourEnergy[]>

/**
 * Serves the energy and cost of nodes and accounts, and the choice of the power source of a node.
 *
 * Every read and write is scoped to the requesting account, and a node of another account is reported as missing.
 */
@Injectable()
export class EnergyService {
    constructor(
        private readonly database: DatabaseService,
        private readonly tariffs: TariffService,
    ) {}

    /**
     * Energy, coverage and cost of one node per local billing day or month.
     * @throws NotFoundException When the node is not the account's.
     * @throws BadRequestException When the window holds too many periods.
     */
    async nodeEnergy(
        userId: string,
        nodeId: string,
        query: EnergyQuery,
        nowMs: number = Date.now(),
    ): Promise<NodeEnergy> {
        const node = await this.ownedNode(userId, nodeId)
        const tracked = node.sourceKey && node.sourceKind ? { sourceKey: node.sourceKey, kind: node.sourceKind } : null
        const body = await this.report(userId, query, nowMs, (fromMs, toMs) =>
            readNodeHours(this.database.pool, nodeId, fromMs, toMs),
        )
        const source = describeEffectiveSource(parsePowerMetrics(node.metrics), node.overrideKey, tracked)
        return { nodeId, source, ...body }
    }

    /**
     * Energy, coverage and cost summed over every node of the account.
     * @throws BadRequestException When the window holds too many periods.
     */
    async accountEnergy(userId: string, query: EnergyQuery, nowMs: number = Date.now()): Promise<AccountEnergy> {
        const body = await this.report(userId, query, nowMs, (fromMs, toMs) =>
            readAccountHours(this.database.pool, userId, fromMs, toMs),
        )
        return { trackedNodes: await countTrackedNodes(this.database.pool, userId), ...body }
    }

    /**
     * Designates the power reading a node's energy is accounted from, or clears the designation.
     *
     * Changing the effective source discards the node's accounted energy, which the worker rebuilds from the stored
     * history with the new source, so one node never mixes two sources.
     * @param key Metric key to use, or `null` to return to the automatic choice.
     * @throws NotFoundException When the node is not the account's.
     * @throws BadRequestException When the node does not report that key as a power reading in W or Wh.
     */
    async setSource(userId: string, nodeId: string, key: string | null): Promise<EnergySourceResponse> {
        const client = await this.database.pool.connect()
        try {
            await client.query('BEGIN')
            const source = await this.applySource(client, userId, nodeId, key)
            await client.query('COMMIT')
            return { source }
        } catch (error) {
            await client.query('ROLLBACK')
            throw error
        } finally {
            client.release()
        }
    }

    private async applySource(
        client: PoolClient,
        userId: string,
        nodeId: string,
        key: string | null,
    ): Promise<EnergySource | null> {
        const node = await this.ownedNode(userId, nodeId, client)
        await lockNode(client, nodeId)
        const metrics = parsePowerMetrics(node.metrics)
        const chosen = key === null ? chooseAutomaticSource(metrics) : findSelectableSource(metrics, key)
        if (key !== null && !chosen) throw new BadRequestException('The node does not report that power reading.')
        await this.storeOverride(client, nodeId, key)
        const cursor = await readCursor(client, nodeId)
        if (cursor && cursor.sourceKey !== chosen?.key) await resetNodeEnergy(client, nodeId)
        return chosen ? describeSource(chosen, key === null ? 'automatic' : 'manual') : null
    }

    private async storeOverride(client: PoolClient, nodeId: string, key: string | null): Promise<void> {
        if (key === null) {
            await client.query('DELETE FROM monitor_energy_source WHERE node_id=$1', [nodeId])
            return
        }
        await client.query(
            `INSERT INTO monitor_energy_source(node_id,power_key,updated_at) VALUES ($1,$2,now())
             ON CONFLICT (node_id) DO UPDATE SET power_key=EXCLUDED.power_key, updated_at=EXCLUDED.updated_at`,
            [nodeId, key],
        )
    }

    private async ownedNode(
        userId: string,
        nodeId: string,
        db: Pick<Pool, 'query'> = this.database.pool,
    ): Promise<OwnedNode> {
        const node = await findOwnedNode(db, userId, nodeId)
        if (!node) throw new NotFoundException('Node not found')
        return node
    }

    private async report(userId: string, query: EnergyQuery, nowMs: number, loadHours: HourLoader) {
        const tariffs = await this.tariffs.list(userId)
        const window = resolveWindow(query, nowMs)
        const { timeZone, periods } = this.cutPeriods(tariffs, window)
        const hours = await loadHours(periods[0].startMs, periods[periods.length - 1].endMs)
        return buildReport(tariffs, window, timeZone, periods, hours)
    }

    private cutPeriods(tariffs: EnergyTariff[], window: ReportWindow) {
        try {
            return periodsFor(tariffs, window)
        } catch (error) {
            if (error instanceof RangeError) throw new BadRequestException('The window holds too many periods.')
            throw error
        }
    }
}
