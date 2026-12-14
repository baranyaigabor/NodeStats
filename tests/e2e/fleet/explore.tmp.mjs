import { chromium, webkit } from '@playwright/test'
import { pathToFileURL } from 'node:url'
import { resolve } from 'node:path'
import { locateChromium } from './support/browsers.mjs'
import { signIn } from './support/session.mjs'
const [step, engine = 'chromium'] = process.argv.slice(2)
const browser =
    engine === 'webkit' ? await webkit.launch() : await chromium.launch({ executablePath: locateChromium() })
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
page.on('pageerror', (e) => console.log('pageerror', e.message.slice(0, 300)))
await signIn(page, 'http://127.0.0.1:41800')
await page.waitForSelector('text=fleet-mac')
const { default: run } = await import(pathToFileURL(resolve(step)).href)
try {
    await run({ page, browser })
} finally {
    await browser.close()
}
