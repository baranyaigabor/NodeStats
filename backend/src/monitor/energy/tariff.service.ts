import { ConflictException, Injectable, NotFoundException } from '@nestjs/common'
import { ENERGY_MAX_TARIFFS, type EnergyTariff, type EnergyTariffInput } from '@fullstack-starter/shared'
import { randomUUID } from 'node:crypto'
import type { Pool, PoolClient } from 'pg'
import { DatabaseService } from '../../database/database.service.js'

const TARIFF_LOCK_NAMESPACE = 519250024
const UNIQUE_VIOLATION = '23505'

type TariffRecord = {
    id: string
    effective_from: Date
    currency: string
    price_per_kwh: string
    billing_time_zone: string
}

const COLUMNS = 'id,effective_from,currency,price_per_kwh,billing_time_zone'

function toTariff(record: TariffRecord): EnergyTariff {
    return {
        id: record.id,
        effectiveFrom: record.effective_from.toISOString(),
        currency: record.currency,
        pricePerKwh: Number(record.price_per_kwh),
        billingTimeZone: record.billing_time_zone,
    }
}

/**
 * Reads the tariff periods of an account in ascending order of their start.
 * @param db Pool or connection to read with.
 * @param userId Owner of the tariffs.
 */
export async function listTariffs(db: Pick<Pool, 'query'>, userId: string): Promise<EnergyTariff[]> {
    const { rows } = await db.query<TariffRecord>(
        `SELECT ${COLUMNS} FROM monitor_energy_tariff WHERE user_id=$1 ORDER BY effective_from`,
        [userId],
    )
    return rows.map(toTariff)
}

function assertConsistent(others: readonly EnergyTariff[], input: EnergyTariffInput): void {
    if (others.length === 0) return
    if (others.some((other) => other.currency !== input.currency))
        throw new ConflictException(
            `All tariff periods of an account share one currency (${others[0].currency}). Remove the other periods to change it.`,
        )
    if (others.some((other) => other.billingTimeZone !== input.billingTimeZone))
        throw new ConflictException(
            `All tariff periods of an account share one billing time zone (${others[0].billingTimeZone}). Remove the other periods to change it.`,
        )
}

/**
 * Keeps the tariff periods of an account. Writes of one account are serialized, so the limit, the shared currency and
 * the shared billing time zone hold even when requests overlap.
 */
@Injectable()
export class TariffService {
    constructor(private readonly database: DatabaseService) {}

    /** Lists the account's tariff periods in ascending order of `effectiveFrom`. */
    list(userId: string): Promise<EnergyTariff[]> {
        return listTariffs(this.database.pool, userId)
    }

    /**
     * Adds a tariff period.
     * @throws ConflictException When the limit is reached, the instant is taken, or currency or zone differ.
     */
    create(userId: string, input: EnergyTariffInput): Promise<EnergyTariff> {
        return this.write(userId, async (client, existing) => {
            if (existing.length >= ENERGY_MAX_TARIFFS)
                throw new ConflictException(`An account keeps at most ${ENERGY_MAX_TARIFFS} tariff periods.`)
            assertConsistent(existing, input)
            const { rows } = await client.query<TariffRecord>(
                `INSERT INTO monitor_energy_tariff(id,user_id,effective_from,currency,price_per_kwh,billing_time_zone)
                 VALUES ($1,$2,$3,$4,$5,$6) RETURNING ${COLUMNS}`,
                [randomUUID(), userId, input.effectiveFrom, input.currency, input.pricePerKwh, input.billingTimeZone],
            )
            return toTariff(rows[0])
        })
    }

    /**
     * Replaces a tariff period.
     * @throws NotFoundException When the account has no such period.
     * @throws ConflictException When the instant is taken, or currency or zone differ from the other periods.
     */
    update(userId: string, id: string, input: EnergyTariffInput): Promise<EnergyTariff> {
        return this.write(userId, async (client, existing) => {
            if (!existing.some((tariff) => tariff.id === id)) throw new NotFoundException('Tariff not found')
            assertConsistent(
                existing.filter((tariff) => tariff.id !== id),
                input,
            )
            const { rows } = await client.query<TariffRecord>(
                `UPDATE monitor_energy_tariff SET effective_from=$3,currency=$4,price_per_kwh=$5,billing_time_zone=$6
                 WHERE id=$1 AND user_id=$2 RETURNING ${COLUMNS}`,
                [id, userId, input.effectiveFrom, input.currency, input.pricePerKwh, input.billingTimeZone],
            )
            return toTariff(rows[0])
        })
    }

    /**
     * Removes a tariff period.
     * @throws NotFoundException When the account has no such period.
     */
    async remove(userId: string, id: string): Promise<void> {
        await this.write(userId, async (client, existing) => {
            if (!existing.some((tariff) => tariff.id === id)) throw new NotFoundException('Tariff not found')
            await client.query('DELETE FROM monitor_energy_tariff WHERE id=$1 AND user_id=$2', [id, userId])
        })
    }

    private async write<T>(
        userId: string,
        work: (client: PoolClient, existing: EnergyTariff[]) => Promise<T>,
    ): Promise<T> {
        const client = await this.database.pool.connect()
        try {
            await client.query('BEGIN')
            await client.query('SELECT pg_advisory_xact_lock($1, hashtext($2))', [TARIFF_LOCK_NAMESPACE, userId])
            const result = await work(client, await listTariffs(client, userId))
            await client.query('COMMIT')
            return result
        } catch (error) {
            await client.query('ROLLBACK')
            if ((error as { code?: string }).code === UNIQUE_VIOLATION)
                throw new ConflictException('Another tariff period already starts at that instant.')
            throw error
        } finally {
            client.release()
        }
    }
}
