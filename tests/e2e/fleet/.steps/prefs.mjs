import { api } from '../support/api.mjs'
import { signIn } from '../support/session.mjs'
export default async ({ page, browser }) => {
    const before = await api(page, '/monitor/alerts/settings')
    const edited = { ...before.body, preferences: { ...before.body.preferences, recovery: true, threshold: 77 } }
    delete edited.revision
    const put = await api(page, '/monitor/alerts/settings', { method: 'PUT', data: { ...edited, revision: before.body.revision } })
    console.log('PUT', put.status, JSON.stringify(put.body.preferences).slice(0, 120), 'rev', put.body.revision)
    const fresh = await browser.newContext({ viewport: { width: 1440, height: 900 } })
    const other = await fresh.newPage()
    const puts = []
    other.on('request', (r) => { if (r.method() === 'PUT' && r.url().includes('alerts/settings')) puts.push(r.postData()) })
    await signIn(other, 'http://127.0.0.1:41800')
    await other.goto('http://127.0.0.1:41800/user')
    await other.waitForTimeout(8000)
    console.log('fresh-context PUT bodies', puts.length, (puts[0] ?? '').slice(0, 400))
    const after = await api(page, '/monitor/alerts/settings')
    console.log('after: recovery', after.body.preferences.recovery, 'threshold', after.body.preferences.threshold, 'rev', after.body.revision)
}
