import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test, expect } from '@playwright/test'
import { ORIGINS } from './support/bed.mjs'
import { evidenceDirectory, shoot } from './support/evidence.mjs'
import { signIn } from './support/session.mjs'

const NODES = ['fleet-mac', 'fleet-debian', 'fleet-windows']

test('compare three fleet nodes and export an incident snapshot', async ({ page }, info) => {
    await signIn(page, ORIGINS.local)
    await page.goto(`${ORIGINS.local}/compare`)
    for (const name of NODES) {
        const checkbox = page.getByRole('checkbox', { name: new RegExp(`^${name}`) })
        await expect(async () => {
            await checkbox.click()
            await expect(checkbox).toBeChecked({ timeout: 1500 })
        }).toPass()
    }
    await expect(page.getByText('3 of 8 selected')).toBeVisible()
    await expect(page.getByRole('button', { name: 'Export snapshot' })).toBeEnabled()
    await shoot(page, info, 'compare-cpu')
    await page.getByRole('button', { name: 'Memory', exact: true }).click()
    await shoot(page, info, 'compare-memory')
    await page.getByRole('button', { name: 'Export snapshot' }).click()
    await shoot(page, info, 'compare-export-dialog')
    const downloadPromise = page.waitForEvent('download')
    await page.getByRole('button', { name: 'Download snapshot' }).click()
    const download = await downloadPromise
    const target = join(evidenceDirectory(info.project.name), 'compare-snapshot.zip')
    await download.saveAs(target)
    const listing = execFileSync('unzip', ['-Z1', target], { encoding: 'utf8' }).split(/\r?\n/).filter(Boolean)
    info.annotations.push({ type: 'zip-entries', description: listing.join(', ') })
    expect(listing).toContain('manifest.json')
    for (const name of NODES) {
        expect(listing.some((entry) => entry.endsWith(`${name}.csv`))).toBe(true)
        expect(listing.some((entry) => entry.endsWith(`${name}.json`))).toBe(true)
    }
    const manifest = JSON.parse(execFileSync('unzip', ['-p', target, 'manifest.json'], { encoding: 'utf8' }))
    expect(manifest.kind).toBe('nodestats.incident-snapshot')
    expect(manifest.targets.map((target) => target.name)).toEqual(NODES)
    expect(manifest.metrics.map((metric) => metric.key)).toEqual(expect.arrayContaining(['cpu.usage', 'memory.usage']))
    for (const name of NODES) {
        const csv = execFileSync('unzip', ['-p', target, listing.find((entry) => entry.endsWith(`${name}.csv`))], {
            encoding: 'utf8',
        }).split(/\r?\n/)
        expect(csv[0]).toBe('timestamp,source,sensor,unit,value,peak')
        const numeric = csv.slice(1).filter((row) => /,[0-9.]+,[0-9.]*$/.test(row))
        expect(numeric.length, `${name} has numeric CSV rows`).toBeGreaterThan(10)
    }
    expect(readFileSync(target).subarray(0, 2).toString()).toBe('PK')
})
