'use client'

import { useEffect, useMemo, useRef, useState } from 'react'
import { seeded } from './motion'

export type Group = 'cpu' | 'gpu' | 'memory' | 'power' | 'temperature' | 'storage' | 'network' | 'system'
export const accents: Record<Group, string> = {
    cpu: '#ff8b4a',
    gpu: '#c89aff',
    memory: '#48dffc',
    power: '#ffce45',
    temperature: '#ff7082',
    storage: '#63e0a2',
    network: '#76a9ff',
    system: '#e7ee72',
}

export interface DemoNode {
    id: string
    name: string
    meta: string[]
    folder?: string
    online: boolean
    cpu: number
    gpu: number
    memory: number
    memoryTotal: number
    power: number
    temperature: number
    network: number
}

export const demoNodes: DemoNode[] = [
    {
        id: 'studio',
        name: 'Studio Mac',
        meta: ['macOS', '14 cores', 'Apple silicon'],
        online: true,
        cpu: 34,
        gpu: 21,
        memory: 41.2,
        memoryTotal: 64,
        power: 38,
        temperature: 57,
        network: 12.4,
    },
    {
        id: 'gaming',
        name: 'Gaming PC',
        meta: ['Windows 11', '16 cores', 'NVIDIA GPU'],
        online: true,
        cpu: 58,
        gpu: 86,
        memory: 22.6,
        memoryTotal: 32,
        power: 384,
        temperature: 71,
        network: 46.8,
    },
    {
        id: 'homelab',
        name: 'homelab-01',
        meta: ['Ubuntu 24.04', '12 containers', 'Docker'],
        folder: 'Homelab',
        online: true,
        cpu: 19,
        gpu: 4,
        memory: 11.8,
        memoryTotal: 32,
        power: 27,
        temperature: 44,
        network: 88.1,
    },
    {
        id: 'nas',
        name: 'nas',
        meta: ['Debian 13', '4 cores', 'ZFS'],
        folder: 'Homelab',
        online: true,
        cpu: 9,
        gpu: 0,
        memory: 6.1,
        memoryTotal: 16,
        power: 18,
        temperature: 39,
        network: 31.5,
    },
    {
        id: 'k3s',
        name: 'k3s-worker-2',
        meta: ['Kubernetes', '8 pods'],
        folder: 'Homelab',
        online: false,
        cpu: 0,
        gpu: 0,
        memory: 0,
        memoryTotal: 8,
        power: 0,
        temperature: 0,
        network: 0,
    },
]

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value))
const keys = ['cpu', 'gpu', 'memory', 'power', 'temperature', 'network'] as const
const spread: Record<(typeof keys)[number], number> = {
    cpu: 7,
    gpu: 8,
    memory: 0.6,
    power: 0.09,
    temperature: 1.4,
    network: 0.18,
}

/** Random-walks every online demo node around its baseline once per tick. */
export function useDemoReadings(tick: number) {
    const [nodes, setNodes] = useState(demoNodes)
    useEffect(() => {
        if (!tick) return
        setNodes((previous) =>
            previous.map((node, index) => {
                if (!node.online) return node
                const base = demoNodes[index]!
                const next = { ...node }
                for (const key of keys) {
                    const relative = key === 'power' || key === 'network'
                    const delta = (Math.random() - 0.5) * 2 * (relative ? base[key] * spread[key] : spread[key])
                    const pull = (base[key] - node[key]) * 0.25
                    const max = key === 'memory' ? node.memoryTotal : key === 'cpu' || key === 'gpu' ? 99 : 9999
                    next[key] = clamp(node[key] + delta + pull, key === 'gpu' && !base.gpu ? 0 : 1, max)
                }
                return next
            }),
        )
    }, [tick])
    return nodes
}

export const chartHistoryPoints = 46
function makeInitialSeries(latest: number[], seed: number) {
    const random = seeded(seed)
    return latest.map((value) => {
        let current = value
        return Array.from({ length: chartHistoryPoints + 1 }, () => {
            current = clamp(current + (random() - 0.5) * 14 + (value - current) * 0.2, 2, 98)
            return current
        })
    })
}

/** A scrolling history per series. The first frame is seeded so SSR and hydration agree. */
export function useSeries(tick: number, latest: number[], seed = 7) {
    const [state, setState] = useState(() => ({ seed, data: makeInitialSeries(latest, seed) }))
    const latestRef = useRef(latest)
    latestRef.current = latest

    useEffect(() => {
        setState((previous) =>
            previous.seed === seed ? previous : { seed, data: makeInitialSeries(latestRef.current, seed) },
        )
    }, [seed])

    useEffect(() => {
        if (!tick) return
        setState((previous) => ({
            seed: previous.seed,
            data: previous.data.map((line, index) => [...line.slice(1), latestRef.current[index] ?? 0]),
        }))
    }, [tick])

    return state.data
}

export function LiveChart({
    series,
    colors,
    tick,
    height = 180,
    fill = true,
    grid = true,
}: {
    series: number[][]
    colors: string[]
    tick: number
    height?: number
    fill?: boolean
    grid?: boolean
}) {
    const width = 600
    const step = width / (chartHistoryPoints - 1)
    const id = useMemo(() => `lp-g-${colors.join('').replace(/#/g, '')}-${height}`, [colors, height])
    const paths = series.map((line) => {
        const coords = line.map((value, index) => [(index - 1) * step, height - (value / 100) * (height - 12) - 4])
        let d = `M${coords[0]![0]},${coords[0]![1]}`
        for (let index = 1; index < coords.length; index++) {
            const [x0, y0] = coords[index - 1]!
            const [x1, y1] = coords[index]!
            const mid = (x0 + x1) / 2
            d += ` C${mid},${y0} ${mid},${y1} ${x1},${y1}`
        }
        return { line: d, area: `${d} L${width + step},${height} L${-step},${height} Z` }
    })
    return (
        <svg
            className='lp-chart'
            viewBox={`0 0 ${width} ${height}`}
            preserveAspectRatio='none'
            role='img'
            aria-label='Live readings chart'
        >
            <defs>
                {colors.map((color, index) => (
                    <linearGradient key={color} id={`${id}-${index}`} x1='0' x2='0' y1='0' y2='1'>
                        <stop offset='0%' stopColor={color} stopOpacity='0.32' />
                        <stop offset='100%' stopColor={color} stopOpacity='0' />
                    </linearGradient>
                ))}
            </defs>
            {grid &&
                [0.25, 0.5, 0.75].map((ratio) => (
                    <line
                        key={ratio}
                        className='lp-chart-grid'
                        x1='0'
                        x2={width}
                        y1={height * ratio}
                        y2={height * ratio}
                    />
                ))}
            <g key={tick} className='lp-chart-scroll' style={{ ['--lp-step' as string]: `${step}px` }}>
                {paths.map((path, index) => (
                    <g key={index}>
                        {fill && index === 0 && <path d={path.area} fill={`url(#${id}-${index})`} />}
                        <path
                            d={path.line}
                            fill='none'
                            stroke={colors[index]}
                            strokeWidth='2'
                            vectorEffect='non-scaling-stroke'
                            strokeLinecap='round'
                        />
                    </g>
                ))}
            </g>
        </svg>
    )
}
