import { LuArrowDown, LuArrowUp, LuGauge, LuNetwork } from 'react-icons/lu'
import { fmt, networkReadings, type Reading } from './data'

function busiest(readings: Reading[]) {
    return readings.reduce<number | undefined>(
        (highest, reading) => Math.max(highest ?? 0, reading.value ?? 0),
        undefined,
    )
}

function gpuUtilization(metrics: Reading[]) {
    const percentages = metrics.filter(
        ({ group, unit, value }) =>
            group === 'gpu' && unit === '%' && value != null && Number.isFinite(value) && value >= 0 && value <= 100,
    )
    const canonical = percentages.find(({ key }) => key === 'gpu.usage')?.value
    if (canonical != null) return { value: canonical, detail: 'Utilization' }

    const device = busiest(percentages.filter(({ key }) => /^gpu\.[^.]+\.usage$/.test(key)))
    if (device != null) return { value: device, detail: 'Busiest GPU' }

    const engine = busiest(
        percentages.filter(({ key }) => /^gpu\.(?:gpu\.[a-f0-9]+|\d+\.(?:renderer|tiler))$/.test(key)),
    )
    return { value: engine, detail: 'Busiest engine' }
}

export default function TaskManagerHostMetrics({ metrics }: { metrics: Reading[] }) {
    const gpu = gpuUtilization(metrics)
    const [download, upload] = networkReadings(
        metrics.filter(({ group, unit }) => group === 'network' && unit === 'B/s'),
        false,
    )
    const interfaceReading = [download, upload].find(({ reading }) => /\.(?:rx|tx)$/.test(reading?.key ?? ''))?.reading

    return (
        <>
            <section
                aria-label='Host GPU'
                className='min-w-0 rounded-xl border border-fuchsia-500/25 bg-gradient-to-br from-fuchsia-500/12 via-[#1a1b20] to-[#17181c] p-3'
            >
                <div className='flex items-center justify-between gap-2 text-xs text-fuchsia-200'>
                    <h2 className='inline-flex items-center gap-1.5 font-medium'>
                        <LuGauge className='size-3.5 text-fuchsia-400' aria-hidden='true' />
                        GPU
                    </h2>
                    <span className='font-mono text-[11px] text-muted-foreground'>Host</span>
                </div>
                {gpu.value == null ? (
                    <p className='mt-2 text-xs text-muted-foreground'>Unavailable</p>
                ) : (
                    <>
                        <div className='mt-1.5 flex flex-wrap items-baseline justify-between gap-x-2'>
                            <strong className='font-mono text-2xl font-semibold tabular-nums text-foreground'>
                                {fmt(gpu.value, '%')}
                            </strong>
                            <span className='font-mono text-[11px] text-muted-foreground'>{gpu.detail}</span>
                        </div>
                        <div aria-hidden='true' className='mt-2 h-1.5 overflow-hidden rounded-full bg-[#24262e]'>
                            <div
                                className='h-full rounded-full bg-gradient-to-r from-violet-400 to-fuchsia-400'
                                style={{ width: `${gpu.value}%` }}
                            />
                        </div>
                    </>
                )}
            </section>

            <section
                aria-label='Host network'
                className='min-w-0 rounded-xl border border-cyan-500/25 bg-gradient-to-br from-cyan-500/12 via-[#1a1b20] to-[#17181c] p-3'
            >
                <div className='flex flex-wrap items-center justify-between gap-x-2 text-xs text-cyan-200'>
                    <h2 className='inline-flex items-center gap-1.5 font-medium'>
                        <LuNetwork className='size-3.5 text-cyan-400' aria-hidden='true' />
                        Network
                    </h2>
                    <span
                        className='font-mono text-[11px] text-muted-foreground'
                        title={interfaceReading?.label.replace(/\s+(?:rx|tx)$/i, '')}
                    >
                        {interfaceReading ? 'Host · interface only' : 'Host'}
                    </span>
                </div>
                <dl className='mt-2 grid grid-cols-2 gap-2 font-mono text-xs tabular-nums'>
                    {[download, upload].map(({ name, reading }, index) => {
                        const Icon = index === 0 ? LuArrowDown : LuArrowUp
                        const value = reading?.value
                        return (
                            <div
                                key={name}
                                className='min-w-0 rounded-lg border border-cyan-500/25 bg-cyan-500/10 px-2 py-1'
                            >
                                <dt className='inline-flex items-center gap-1 text-[10px] text-cyan-300'>
                                    <Icon className='size-3 shrink-0' aria-hidden='true' />
                                    {name}
                                </dt>
                                <dd className='mt-0.5 break-words font-semibold text-foreground'>
                                    {value != null && Number.isFinite(value) && value >= 0
                                        ? fmt(value, 'B/s')
                                        : 'Unavailable'}
                                </dd>
                            </div>
                        )
                    })}
                </dl>
            </section>
        </>
    )
}
