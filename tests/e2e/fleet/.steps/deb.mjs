export default async ({ page }) => {
    const B = 'http://127.0.0.1:41800/api/monitor'
    const tree = await (await page.request.get(`${B}/tree`)).json()
    for (const name of ['fleet-debian', 'fleet-ubuntu']) {
        const node = tree.nodes.find((n) => n.name === name)
        const live = await (await page.request.get(`${B}/nodes/${node.id}/live`)).json()
        console.log(
            name,
            JSON.stringify(
                live.metrics?.filter((m) => /cpu/i.test(m.key ?? m.id)).map((m) => [m.key ?? m.id, m.value]),
            ).slice(0, 600),
        )
    }
}
