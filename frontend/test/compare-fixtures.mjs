export const NODE_A = '00000000-0000-4000-8000-000000000001'
export const NODE_B = '00000000-0000-4000-8000-000000000002'
export const NODE_FOREIGN = '00000000-0000-4000-8000-000000000011'
export const WORKLOAD_A = 'workload.docker.a00000000003'
export const WORKLOAD_B = 'workload.docker.b00000000001'

export const NOW = Date.parse('2026-12-14T12:00:00.000Z')
export const HOUR = 3_600_000
export const WINDOW = {
    from: new Date(NOW - HOUR).toISOString(),
    to: new Date(NOW).toISOString(),
}
export const BOUNDS = { start: NOW - HOUR, end: NOW }

export const inventory = [
    {
        id: NODE_A,
        name: 'web-1',
        platform: 'linux',
        folderId: null,
        position: 0,
        lastSeen: new Date(NOW).toISOString(),
        workloads: [
            {
                id: WORKLOAD_A,
                kind: 'docker',
                name: 'nginx',
                running: true,
                composeProject: 'shop',
                composeService: 'nginx',
            },
        ],
    },
    { id: NODE_B, name: 'nas', platform: 'linux', folderId: null, position: 1, lastSeen: null, workloads: [] },
]

export const nodeTarget = (nodeId = NODE_A, name = 'web-1') => ({
    id: nodeId,
    kind: 'node',
    name,
    nodeId,
    nodeName: name,
})

export const workloadTarget = (
    nodeId = NODE_A,
    workloadId = WORKLOAD_A,
    name = 'shop / nginx',
    nodeName = 'web-1',
) => ({
    id: `${nodeId}~${workloadId}`,
    kind: 'workload',
    name,
    nodeId,
    nodeName,
    workloadId,
})

export const point = (offsetMs, value, extra = {}) => ({
    at: new Date(BOUNDS.start + offsetMs).toISOString(),
    value,
    min: extra.min ?? value,
    max: extra.max ?? value,
})

export const series = (entries, extra = {}) => ({
    from: WINDOW.from,
    to: WINDOW.to,
    resolutionSeconds: 60,
    series: entries,
    ...extra,
})

export function readZip(bytes) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    const endOffset = bytes.length - 22
    if (view.getUint32(endOffset, true) !== 0x06054b50) throw new Error('missing end of central directory')
    const count = view.getUint16(endOffset + 10, true)
    let cursor = view.getUint32(endOffset + 16, true)
    const decoder = new TextDecoder()
    const entries = []
    for (let index = 0; index < count; index++) {
        if (view.getUint32(cursor, true) !== 0x02014b50) throw new Error('bad central header')
        const crc = view.getUint32(cursor + 16, true)
        const size = view.getUint32(cursor + 24, true)
        const nameLength = view.getUint16(cursor + 28, true)
        const localOffset = view.getUint32(cursor + 42, true)
        const name = decoder.decode(bytes.subarray(cursor + 46, cursor + 46 + nameLength))
        if (view.getUint32(localOffset, true) !== 0x04034b50) throw new Error('bad local header')
        const localName = view.getUint16(localOffset + 26, true)
        const start = localOffset + 30 + localName
        entries.push({ name, crc, size, data: bytes.subarray(start, start + size) })
        cursor += 46 + nameLength
    }
    return entries
}
