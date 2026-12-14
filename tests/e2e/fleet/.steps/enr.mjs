import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { generateInstallCommand } from '../support/enrollment.mjs'
import { run, startService, stopService } from '../../../../infrastructure/e2e-fleet/process-tools.mjs'
import { sql } from '../../../../infrastructure/e2e-fleet/database.mjs'
export default async ({ page }) => {
    const bin = '/Users/boss/.cache/nodestats-e2e-fleet/bin/0.2.5/macos-arm64/nodestats'
    const c = await generateInstallCommand(page, 'http://127.0.0.1:41800', { tab: 'macos', label: 'probe-debug' })
    const dir = mkdtempSync(join(tmpdir(), 'dbg-'))
    const r = run(bin, ['enroll', '--token', c.token, '--server', c.server, '--name', c.name, '--state-dir', dir])
    console.log(r.status, r.stdout)
    startService('probe-agent', bin, ['run'], { env: { NODESTATS_STATE_DIR: dir } })
    for (let i = 0; i < 6; i += 1) {
        await page.waitForTimeout(5000)
        console.log(i, sql('select id,name from monitor_node'))
        const tree = await (await page.request.get('http://127.0.0.1:41800/api/monitor/tree')).json()
        console.log(tree.nodes.map((n) => n.name).join(','))
    }
    await stopService('probe-agent')
    for (const n of (await (await page.request.get('http://127.0.0.1:41800/api/monitor/tree')).json()).nodes.filter(
        (x) => x.name.startsWith('probe-'),
    ))
        await page.request.delete(`http://127.0.0.1:41800/api/monitor/nodes/${n.id}`, {
            headers: { origin: 'http://127.0.0.1:41800' },
        })
}
