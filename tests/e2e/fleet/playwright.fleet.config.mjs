import { defineConfig, devices } from '@playwright/test'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { locateChromium } from './support/browsers.mjs'
import { ORIGINS } from './support/bed.mjs'

const evidence = process.env.E2E_FLEET_EVIDENCE ?? join(homedir(), '.cache', 'nodestats-e2e-fleet', 'evidence')
const resultsFile = process.env.E2E_FLEET_RESULTS ?? 'results.json'

export default defineConfig({
    testDir: '.',
    testMatch: '**/*.fleet.mjs',
    globalSetup: './support/ensure-bed.mjs',
    fullyParallel: false,
    workers: 1,
    retries: 0,
    timeout: 120_000,
    expect: { timeout: 15_000 },
    outputDir: join(evidence, 'playwright'),
    reporter: [['list'], ['json', { outputFile: join(evidence, resultsFile) }]],
    use: {
        baseURL: ORIGINS.local,
        trace: 'retain-on-failure',
        screenshot: 'only-on-failure',
        actionTimeout: 15_000,
        viewport: { width: 1440, height: 900 },
    },
    projects: [
        {
            name: 'chromium',
            use: { ...devices['Desktop Chrome'], launchOptions: { executablePath: locateChromium() } },
        },
        { name: 'webkit', use: { ...devices['Desktop Safari'] } },
    ],
})
