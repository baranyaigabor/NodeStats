export default async ({ page }) => {
    const r = await page.request.get('http://127.0.0.1:41800/api/monitor/anomaly/suspects')
    console.log(r.status(), (await r.text()).slice(0, 1500))
    const c = await page.request.get('http://127.0.0.1:41800/api/monitor/anomaly/config')
    console.log(c.status(), (await c.text()).slice(0, 600))
}
