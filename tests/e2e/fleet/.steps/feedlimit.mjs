export default async ({ page }) => {
    await page.evaluate(() => {
        window.__s = Array.from({ length: 4 }, () => new EventSource('/api/monitor/summary-feed'))
        window.__s.forEach((s, i) => {
            s.onerror = () => console.log('err', i, s.readyState)
        })
    })
    page.on('console', (m) => console.log('console', m.text()))
    await page.waitForTimeout(6000)
    console.log(await page.evaluate(() => window.__s.map((s) => s.readyState)))
    const status = await page.evaluate(async () => {
        const c = new AbortController()
        const r = await fetch('/api/monitor/summary-feed', { signal: c.signal })
        c.abort()
        return r.status
    })
    console.log('extra', status)
    console.log(await page.evaluate(() => window.__s.map((s) => s.readyState)))
}
