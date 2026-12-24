import assert from 'node:assert/strict'
import test from 'node:test'
import { loadTsModule } from './ts-graph.mjs'

const protections = loadTsModule(
    new URL('../src/components/monitor/cleanup/cleanup-protections.ts', import.meta.url),
    {},
)

const imageResource = (name, facts = {}) => ({
    id: `docker/local/_/image/${name}`,
    kind: 'image',
    engine: 'docker',
    name,
    instance: `inst-${name}`,
    estimatedBytes: 1000,
    inUse: false,
    executable: true,
    selectable: true,
    blockedReason: null,
    assessment: null,
    facts,
})

const volumeResource = (name, facts = {}) => ({
    id: `docker/local/_/volume/${name}`,
    kind: 'volume',
    engine: 'docker',
    name,
    instance: name,
    estimatedBytes: 1000,
    inUse: false,
    executable: true,
    selectable: true,
    blockedReason: null,
    assessment: null,
    facts,
})

test('images offer every image of repository (recommended) and this image', () => {
    const choices = protections.protectionChoicesFor(imageResource('api:latest', { repository: 'api', tag: 'latest' }))
    assert.deepEqual(choices, [
        {
            input: { kind: 'imageRepository', value: 'api', label: 'api' },
            label: 'Every image of api',
            recommended: true,
        },
        {
            input: { kind: 'item', value: 'docker/local/_/image/api:latest', label: 'api:latest' },
            label: 'This image',
            recommended: false,
        },
    ])

    const v1Choices = protections.protectionChoicesFor(imageResource('ghcr.io/org/web:v1', undefined))
    assert.equal(v1Choices[0].input.kind, 'imageRepository')
    assert.equal(v1Choices[0].input.value, 'ghcr.io/org/web')
    assert.equal(v1Choices[0].recommended, true)
})

test('compose volumes offer every volume of project (recommended) and this volume', () => {
    const choices = protections.protectionChoicesFor(volumeResource('shop_pgdata', { composeProject: 'shop' }))
    assert.deepEqual(choices, [
        {
            input: { kind: 'composeProjectVolume', value: 'shop', label: 'shop' },
            label: 'Every volume of project shop',
            recommended: true,
        },
        {
            input: { kind: 'item', value: 'docker/local/_/volume/shop_pgdata', label: 'shop_pgdata' },
            label: 'This volume',
            recommended: false,
        },
    ])

    const plainChoices = protections.protectionChoicesFor(volumeResource('scratch'))
    assert.equal(plainChoices.length, 1)
    assert.equal(plainChoices[0].input.kind, 'item')
    assert.equal(plainChoices[0].recommended, false)
})

test('helpers find exact pins, matching patterns, and format rule labels', () => {
    const img = imageResource('api:latest', { repository: 'api', tag: 'latest' })
    const itemPin = {
        id: '11111111-1111-4111-8111-111111111111',
        kind: 'item',
        value: img.id,
        label: 'api:latest',
        createdAt: '2026-12-24T00:00:00.000Z',
    }
    const repoPin = {
        id: '22222222-2222-4222-8222-222222222222',
        kind: 'imageRepository',
        value: 'api',
        label: 'api',
        createdAt: '2026-12-24T00:00:00.000Z',
    }
    const volPin = {
        id: '33333333-3333-4333-8333-333333333333',
        kind: 'composeProjectVolume',
        value: 'shop',
        label: 'shop',
        createdAt: '2026-12-24T00:00:00.000Z',
    }
    const list = [itemPin, repoPin, volPin]
    assert.equal(protections.exactPinFor(img, list)?.id, itemPin.id)
    assert.equal(protections.matchingPatternFor(img, list)?.id, repoPin.id)
    assert.deepEqual(
        protections.patternProtections(list).map((entry) => entry.id),
        [repoPin.id, volPin.id],
    )
    assert.equal(protections.protectionRuleLabel(repoPin), 'Every image of api')
    assert.equal(protections.protectionRuleLabel(volPin), 'Every volume of project shop')
    assert.equal(protections.protectionRuleLabel(itemPin), 'api:latest')
})
