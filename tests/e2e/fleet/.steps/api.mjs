export default async ({ page }) => {
    const tree = await (await page.request.get('http://127.0.0.1:41800/api/monitor/tree')).json()
    for (const node of tree.nodes) {
        const response = await page.request.get(`http://127.0.0.1:41800/api/monitor/nodes/${node.id}/tasks`)
        const body = await response.text()
        console.log(
            node.name,
            node.id,
            node.platform,
            'desktopApp=',
            node.desktopApp,
            response.status(),
            body.slice(0, 300),
        )
        const control = await page.request.get(`http://127.0.0.1:41800/api/monitor/nodes/${node.id}/control`)
        console.log('  control', control.status(), (await control.text()).slice(0, 700))
    }
}
