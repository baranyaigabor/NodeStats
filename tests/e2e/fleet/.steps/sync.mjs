export default async ({ page }) => {
    const settings = await (await page.request.get('http://127.0.0.1:41800/api/monitor/alerts/settings')).json()
    console.log('server before', settings.preferences.recovery, settings.serverEvaluation)
    settings.preferences.recovery = true
    const put = await page.request.put('http://127.0.0.1:41800/api/monitor/alerts/settings', {
        data: settings,
        headers: { origin: 'http://127.0.0.1:41800' },
    })
    console.log(
        'api put',
        put.status(),
        (await (await page.request.get('http://127.0.0.1:41800/api/monitor/alerts/settings')).json()).preferences
            .recovery,
    )
    const fresh = await page.context().browser().newContext()
    const second = await fresh.newPage()
    second.on('request', (r) => {
        if (r.url().includes('/alerts/settings') && r.method() === 'PUT')
            console.log('PUT from fresh page', (r.postData() ?? '').slice(0, 500))
    })
    const cookies = await page.context().cookies()
    await fresh.addCookies(cookies)
    await second.goto('http://127.0.0.1:41800/user')
    await second.waitForTimeout(8000)
    console.log(
        'server after opening /user in a fresh context',
        (await (await page.request.get('http://127.0.0.1:41800/api/monitor/alerts/settings')).json()).preferences
            .recovery,
    )
    await fresh.close()
}
