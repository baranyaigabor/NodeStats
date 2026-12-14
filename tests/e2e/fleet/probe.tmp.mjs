import { chromium } from '@playwright/test'
import { locateChromium } from './support/browsers.mjs'
import { signIn } from './support/session.mjs'
const browser = await chromium.launch({ executablePath: locateChromium() })
const page = await browser.newPage()
await signIn(page, 'http://127.0.0.1:41800')
for (const path of ['/api/monitor/tree?summary=1', '/api/monitor/tree', '/api/monitor/anomaly/suspects']) {
    const started = Date.now()
    const response = await page.request
        .get('http://127.0.0.1:41800' + path, { timeout: 60000 })
        .catch((e) => ({ status: () => e.message.slice(0, 100), text: async () => '' }))
    const text = await response.text()
    console.log(path, response.status(), Date.now() - started, 'ms', text.slice(0, 300))
}
await browser.close()
