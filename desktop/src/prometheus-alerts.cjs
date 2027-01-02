/* eslint-disable @typescript-eslint/no-require-imports -- Electron main process module. */
const { randomUUID } = require('node:crypto')
const { existsSync } = require('node:fs')
const { mkdir, readFile, rename, rm, stat, writeFile } = require('node:fs/promises')
const { dirname, join } = require('node:path')
const { queryPrometheus } = require('./prometheus.cjs')

const source = join(__dirname, '../../shared/dist/prometheus-alerts.cjs')
const {
    evaluatePrometheusAlert,
    initialPrometheusAlertStatus,
    parsePrometheusAlertRule,
    parsePrometheusAlertStatus,
    prometheusAlertIntervalMs,
    prometheusAlertLimit,
    readPrometheusAlertSample,
} = require(existsSync(source) ? source : join(__dirname, '../.generated/prometheus-alerts.cjs'))

const idPattern = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i

function normalizeEndpoint(endpoint) {
    if (typeof endpoint !== 'string' || endpoint.length > 2048 || !/^https?:\/\/[^/?#]+/i.test(endpoint))
        throw new Error('Enter a valid Prometheus server URL.')
    if (/[\s\\?#]/.test(endpoint) || /^https?:\/\/[^/]*@/i.test(endpoint))
        throw new Error('Use a server URL without credentials, a query string, or a fragment.')
    const url = new URL(endpoint)
    if (url.username || url.password || /%2f|%5c/i.test(url.pathname))
        throw new Error('Use a server URL without credentials or encoded slashes.')
    return url.origin + url.pathname.replace(/\/+$/, '')
}

function normalizeAccount(account) {
    if (account !== null && (typeof account !== 'string' || !account.length || account.length > 160))
        throw new Error('Invalid Prometheus alert account.')
    return account
}

function normalizeEntry(entry) {
    if (!idPattern.test(entry?.id ?? '') || !idPattern.test(entry?.revision ?? ''))
        throw new Error('Invalid saved Prometheus alert.')
    return {
        account: normalizeAccount(entry.account),
        endpoint: normalizeEndpoint(entry.endpoint),
        id: entry.id,
        revision: entry.revision,
        rule: parsePrometheusAlertRule(entry.rule),
        status: parsePrometheusAlertStatus(entry.status),
    }
}

function createPrometheusAlerts({ filename, getAccount, notify, now = Date.now, query = queryPrometheus }) {
    let queue = Promise.resolve()
    let timer
    let stopped = true
    let emptyCache = null

    function serial(operation) {
        const run = queue.then(operation)
        queue = run.catch(() => {})
        return run
    }

    async function readStat() {
        try {
            const info = await stat(filename)
            return { missing: false, mtimeMs: info.mtimeMs, size: info.size }
        } catch (error) {
            if (error?.code === 'ENOENT') return { missing: true, mtimeMs: 0, size: 0 }
            throw error
        }
    }

    async function isKnownEmpty() {
        if (!emptyCache) return false
        const current = await readStat()
        return (
            current.missing === emptyCache.missing &&
            current.mtimeMs === emptyCache.mtimeMs &&
            current.size === emptyCache.size
        )
    }

    async function read() {
        let data
        try {
            data = await readFile(filename, 'utf8')
        } catch (error) {
            if (error?.code === 'ENOENT') {
                emptyCache = { missing: true, mtimeMs: 0, size: 0 }
                return []
            }
            throw error
        }
        const entries = JSON.parse(data)
        if (!Array.isArray(entries) || entries.length > 120) throw new Error('Invalid saved Prometheus alerts.')
        if (entries.length === 0) emptyCache = await readStat()
        else emptyCache = null
        return entries.map(normalizeEntry)
    }

    async function write(entries) {
        await mkdir(dirname(filename), { recursive: true })
        const temporary = filename + '.' + randomUUID()
        try {
            await writeFile(temporary, JSON.stringify(entries), { mode: 0o600 })
            await rename(temporary, filename)
            emptyCache = entries.length === 0 ? await readStat() : null
        } finally {
            await rm(temporary, { force: true }).catch(() => undefined)
        }
    }

    async function request(input) {
        const account = normalizeAccount(input?.account)
        if (account !== null && (await getAccount()) !== account) throw new Error('Invalid Prometheus alert account.')
        const endpoint = normalizeEndpoint(input?.endpoint)
        const matches = (entry) => entry.account === account && entry.endpoint === endpoint
        return serial(async () => {
            const entries = await read()
            const action = input.action
            if (action === 'create') {
                if (
                    entries.length >= 120 ||
                    entries.filter((entry) => entry.account === account).length >= prometheusAlertLimit
                )
                    throw new Error(`An account can have up to ${prometheusAlertLimit} Prometheus alerts.`)
                entries.push({
                    account,
                    endpoint,
                    id: randomUUID(),
                    revision: randomUUID(),
                    rule: parsePrometheusAlertRule(input.rule),
                    status: initialPrometheusAlertStatus,
                })
            } else if (action === 'update' || action === 'delete') {
                const index = entries.findIndex((entry) => matches(entry) && entry.id === input.id)
                if (index < 0) throw new Error('Prometheus alert not found.')
                if (action === 'update') {
                    const rule = parsePrometheusAlertRule(input.rule)
                    entries[index] = {
                        ...entries[index],
                        rule,
                        revision: randomUUID(),
                        status: initialPrometheusAlertStatus,
                    }
                } else entries.splice(index, 1)
            } else if (action !== 'list') {
                throw new Error('Invalid Prometheus alert action.')
            }
            if (action !== 'list') await write(entries)
            return entries.filter(matches).map(({ id, rule, status }) => ({ id, ...rule, ...status }))
        })
    }

    async function getSample({ endpoint, rule }) {
        const url = new URL(endpoint + '/api/v1/query')
        url.search = new URLSearchParams({ query: rule.expression, timeout: '10s', limit: '2' }).toString()
        try {
            const response = await query(url.href)
            return readPrometheusAlertSample(response.status, response.body)
        } catch {
            return { kind: 'error' }
        }
    }

    async function evaluateDue() {
        if (await isKnownEmpty()) return
        const stored = await serial(read)
        if (stopped || !stored.length) return
        const hasSignedInRules = stored.some(({ account }) => account !== null)
        const account = hasSignedInRules ? await getAccount().catch(() => null) : null
        const at = now()
        const due = stored
            .filter(
                (entry) =>
                    (entry.account === null || entry.account === account) &&
                    (entry.status.checkedAt === null || at - entry.status.checkedAt >= prometheusAlertIntervalMs),
            )
            .sort((a, b) => (a.status.checkedAt ?? 0) - (b.status.checkedAt ?? 0))
            .slice(0, 4)
        if (stopped || !due.length) return
        const results = await Promise.all(due.map(async (entry) => ({ entry, sample: await getSample(entry) })))
        if (stopped) return
        const canNotify = results.some(({ entry }) => entry.account !== null)
            ? await getAccount().catch(() => null)
            : null
        const fired = await serial(async () => {
            if (stopped) return []
            const entries = await read()
            const transitions = []
            let changed = false
            for (const { entry, sample } of results) {
                if (entry.account !== null && entry.account !== canNotify) continue
                const current = entries.find(
                    (candidate) => candidate.id === entry.id && candidate.revision === entry.revision,
                )
                if (!current) continue
                const status = evaluatePrometheusAlert(current.rule, current.status, sample, now())
                if (status.state === 'firing' && status.lastFiredAt !== current.status.lastFiredAt)
                    transitions.push({ account: current.account, name: current.rule.name, value: status.value })
                current.status = status
                changed = true
            }
            if (changed) await write(entries)
            return transitions
        })
        if (!stopped && fired.length) notify(fired)
    }

    async function run() {
        try {
            await evaluateDue()
        } catch {
            // Preserve disk state on read/write failure. IPC surfaces the error if the user opens Alerts.
        } finally {
            if (!stopped) timer = setTimeout(() => void run(), 5000).unref()
        }
    }

    return {
        request,
        start() {
            if (!stopped) return
            stopped = false
            void run()
        },
        stop() {
            stopped = true
            clearTimeout(timer)
        },
    }
}

module.exports = { createPrometheusAlerts }
