import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
    SERVICE_MAP_MAX_OBSERVED_EDGES,
    TRAFFIC_SUMMARY_CAPABILITY,
    TRAFFIC_SUMMARY_CONFIG_KEY,
    TrafficSummarySchema,
    WORKLOAD_SECTION_SCHEMAS,
    WorkloadServiceMapEdgeSchema,
    WorkloadServiceMapSectionSchema,
} from '../dist/index.js'

const GOLDEN_FILE = join(
    dirname(fileURLToPath(import.meta.url)),
    '..',
    '..',
    'client',
    'src',
    'service_map',
    'fixtures',
    'service_map_traffic.golden.json',
)

const golden = () => JSON.parse(readFileSync(GOLDEN_FILE, 'utf8'))

test('the agent payload of an observed service map parses with its traffic fields', () => {
    const parsed = WorkloadServiceMapSectionSchema.parse(golden())
    assert.equal(parsed.trafficAccess, 'available')
    assert.equal(parsed.traffic.attribution, 'supported')
    assert.equal(parsed.traffic.connections, 5)
    assert.equal(parsed.trafficWindow.from, '1970-01-01T00:00:00Z')
    assert.equal(parsed.nodes.length, 6)
    assert.equal(parsed.edges.length, 6)
})

test('the connection counts of the summary add up', () => {
    const { traffic } = golden()
    const summary = TrafficSummarySchema.parse(traffic)
    assert.equal(
        summary.attributed + summary.inbound + summary.internal + summary.unattributed + summary.ambiguous,
        summary.connections,
    )
})

test('an observed edge keeps its connection count and never invents bytes, requests or errors', () => {
    const observed = golden().edges.filter((edge) => edge.type === 'observed')
    assert.equal(observed.length, 2)
    for (const edge of observed) {
        const parsed = WorkloadServiceMapEdgeSchema.parse(edge)
        assert.equal(parsed.protocol, 'tcp')
        assert.equal(typeof parsed.connections, 'number')
        assert.equal(parsed.bytes, undefined)
        assert.equal(parsed.requests, undefined)
        assert.equal(parsed.errors, undefined)
    }
})

test('a section without a traffic summary stays valid and a broken summary is dropped, not the section', () => {
    const plain = { ...golden(), traffic: undefined, trafficWindow: undefined, trafficAccess: 'unsupported' }
    assert.equal(WorkloadServiceMapSectionSchema.parse(plain).traffic, undefined)
    const broken = { ...golden(), traffic: { method: 'carrierPigeon' } }
    const parsed = WorkloadServiceMapSectionSchema.parse(broken)
    assert.equal(parsed.traffic, undefined)
    assert.equal(parsed.nodes.length, 6)
})

test('an unknown access state of the traffic reading is read as unknown', () => {
    const parsed = WorkloadServiceMapSectionSchema.parse({ ...golden(), trafficAccess: 'sometimes' })
    assert.equal(parsed.trafficAccess, 'unknown')
})

test('the capability is named and bounded the way the agent does', () => {
    assert.equal(TRAFFIC_SUMMARY_CAPABILITY, 'trafficSummary')
    assert.equal(TRAFFIC_SUMMARY_CONFIG_KEY, 'allow_traffic_summary')
    assert.equal(SERVICE_MAP_MAX_OBSERVED_EDGES, 300)
    assert.equal(WORKLOAD_SECTION_SCHEMAS.serviceMap, WorkloadServiceMapSectionSchema)
})
