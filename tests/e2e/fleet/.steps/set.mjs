export default async ({ page }) => {
    const r = await page.request.get('http://127.0.0.1:41800/api/monitor/alerts/settings')
    console.log(r.status(), (await r.text()).slice(0, 2500))
}
