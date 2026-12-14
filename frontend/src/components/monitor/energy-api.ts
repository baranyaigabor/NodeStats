import {
    AccountEnergySchema,
    EnergyTariffListSchema,
    EnergyTariffSchema,
    NodeEnergySchema,
    type EnergyGranularity,
    type EnergyTariff,
    type EnergyTariffInput,
} from '@fullstack-starter/shared'
import { parseApiResponse } from '@/lib/api/api-helper'
import { monitor } from './data'

const TARIFFS_PATH = '/energy/tariffs'

function granularityQuery(granularity: EnergyGranularity): string {
    return `granularity=${granularity}`
}

/**
 * Reads the tariff periods of the signed-in account.
 * @param signal Cancels the request.
 */
export async function readTariffs(signal?: AbortSignal): Promise<EnergyTariff[]> {
    const body = await monitor<unknown>(TARIFFS_PATH, 'GET', undefined, signal)
    return parseApiResponse(body, EnergyTariffListSchema).tariffs
}

/**
 * Adds a tariff period.
 * @param input Fields of the new period.
 */
export async function createTariff(input: EnergyTariffInput): Promise<EnergyTariff> {
    return parseApiResponse(await monitor<unknown>(TARIFFS_PATH, 'POST', input), EnergyTariffSchema)
}

/**
 * Replaces the fields of a tariff period.
 * @param id Period to change.
 * @param input New fields.
 */
export async function updateTariff(id: string, input: EnergyTariffInput): Promise<EnergyTariff> {
    return parseApiResponse(await monitor<unknown>(`${TARIFFS_PATH}/${id}`, 'PUT', input), EnergyTariffSchema)
}

/**
 * Removes a tariff period.
 * @param id Period to remove.
 */
export async function deleteTariff(id: string): Promise<void> {
    await monitor<unknown>(`${TARIFFS_PATH}/${id}`, 'DELETE')
}

/**
 * Reads the energy and cost of one node over the default window of the granularity.
 * @param nodeId Node to report on.
 * @param granularity Length of one period.
 * @param signal Cancels the request.
 */
export async function readNodeEnergy(nodeId: string, granularity: EnergyGranularity, signal?: AbortSignal) {
    const path = `/nodes/${encodeURIComponent(nodeId)}/energy?${granularityQuery(granularity)}`
    return parseApiResponse(await monitor<unknown>(path, 'GET', undefined, signal), NodeEnergySchema)
}

/**
 * Reads the energy and cost summed over every node of the account.
 * @param granularity Length of one period.
 * @param signal Cancels the request.
 */
export async function readAccountEnergy(granularity: EnergyGranularity, signal?: AbortSignal) {
    const path = `/energy?${granularityQuery(granularity)}`
    return parseApiResponse(await monitor<unknown>(path, 'GET', undefined, signal), AccountEnergySchema)
}
