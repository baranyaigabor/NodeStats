import assert from 'node:assert/strict'
import { test } from 'node:test'
import { prometheusSnapshot } from '../dist/index.js'

const metric = (key, unit, value) => ({ key, unit, value, label: 'private', scope: 'private' })

test('fan readings export as labelled RPM gauges next to the fan count', () => {
    const output = prometheusSnapshot(
        [
            metric('fan.count', 'fans', 2),
            metric('fan.0.rpm', 'RPM', 1200),
            metric('fan.0.min', 'RPM', 500),
            metric('fan.0.max', 'RPM', 6000),
            metric('fan.1.rpm', 'RPM', 0),
        ],
        new Date(1000),
    )
    assert.equal(
        output,
        '# TYPE nodestats_fan_count gauge\nnodestats_fan_count 2 1000\n' +
            '# TYPE nodestats_fan_speed_rpm gauge\n' +
            'nodestats_fan_speed_rpm{fan="0"} 1200 1000\n' +
            'nodestats_fan_speed_rpm{fan="1"} 0 1000\n' +
            '# TYPE nodestats_fan_minimum_speed_rpm gauge\nnodestats_fan_minimum_speed_rpm{fan="0"} 500 1000\n' +
            '# TYPE nodestats_fan_maximum_speed_rpm gauge\nnodestats_fan_maximum_speed_rpm{fan="0"} 6000 1000\n',
    )
})

test('fan readings with another unit, a bad key or no value are not exported', () => {
    const output = prometheusSnapshot(
        [
            metric('fan.0.rpm', '%', 50),
            metric('fan.x.rpm', 'RPM', 50),
            metric('fan.0.speed', 'RPM', 50),
            metric('fan.1.rpm', 'RPM', null),
        ],
        new Date(1000),
    )
    assert.equal(output, '\n')
})
