import { test, expect } from '@playwright/test'
import { ORIGINS } from './support/bed.mjs'
import { shoot } from './support/evidence.mjs'
import { signIn } from './support/session.mjs'
import { openNode, showFleet } from './support/workspace.mjs'

const KILOWATT_HOUR = 1000
const MS_PER_DAY = 86_400_000
const FIRST_DAY = '2026-12-01'
const FIRST_PRICE = 50
const TOMORROW_PRICE = 500
const TODAY_PRICE = 120

function isoDay(offsetDays) {
    return new Date(Date.now() + offsetDays * MS_PER_DAY).toISOString().slice(0, 10)
}

async function removeAllPeriods(page) {
    const form = page.getByRole('region', { name: 'Electricity price' })
    const remove = form.getByRole('button', { name: 'Remove' }).first()
    const confirm = form.getByRole('button', { name: 'Confirm removal' })
    while (
        await remove.waitFor({ timeout: 2000 }).then(
            () => true,
            () => false,
        )
    ) {
        await remove.click()
        await confirm.click()
        await expect(confirm).toBeHidden()
    }
}

async function addPricePeriod(page, validFrom, price) {
    const form = page.getByRole('region', { name: 'Electricity price' })
    await form.getByRole('textbox', { name: 'Valid from (start of day)' }).fill(validFrom)
    await form.getByRole('textbox', { name: /^Price per kWh/ }).fill(String(price))
    await form.getByRole('button', { name: 'Add price period' }).click()
    await expect(form.getByText(validFrom).first()).toBeVisible()
}

async function readToday(page, info, name) {
    const card = page.getByRole('region', { name: 'Energy cost' })
    await card.scrollIntoViewIfNeeded()
    await expect(card.getByText('Today')).toBeVisible()
    await expect(card.getByText(/Wh · /).first()).toBeVisible()
    await shoot(page, info, name)
    const text = await card.innerText()
    const cost = Number(/Today\s+€([0-9.,]+)/.exec(text)?.[1].replace(',', ''))
    const wattHours = Number(/Today[\s\S]*?\n([0-9.,]+) Wh/.exec(text)?.[1].replace(',', ''))
    return { cost, wattHours }
}

test('energy cost card prices the energy with the tariff valid on the day', async ({ page }, info) => {
    await signIn(page, ORIGINS.local)
    await page.goto(`${ORIGINS.local}/desktop#energy`)
    await expect(page.getByRole('region', { name: 'Electricity price' })).toBeVisible()
    await removeAllPeriods(page)
    await addPricePeriod(page, FIRST_DAY, FIRST_PRICE)
    await addPricePeriod(page, isoDay(1), TOMORROW_PRICE)
    await shoot(page, info, 'energy-tariff-periods')
    await page.goto(`${ORIGINS.local}/user`)
    await showFleet(page)
    await openNode(page, 'fleet-mac')
    const beforeChange = await readToday(page, info, 'energy-card-before-day-change')
    expect(beforeChange.wattHours).toBeGreaterThan(0)
    expect(beforeChange.cost).toBeCloseTo((beforeChange.wattHours / KILOWATT_HOUR) * FIRST_PRICE, 0)
    await page.goto(`${ORIGINS.local}/desktop#energy`)
    await addPricePeriod(page, isoDay(0), TODAY_PRICE)
    await page.goto(`${ORIGINS.local}/user`)
    await showFleet(page)
    await openNode(page, 'fleet-mac')
    const afterChange = await readToday(page, info, 'energy-card-today-price')
    expect(afterChange.cost).toBeCloseTo((afterChange.wattHours / KILOWATT_HOUR) * TODAY_PRICE, 0)
    expect(afterChange.cost).toBeGreaterThan(beforeChange.cost)
})
