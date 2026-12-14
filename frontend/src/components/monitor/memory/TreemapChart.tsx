'use client'

import { useMemo, useRef, type KeyboardEvent } from 'react'
import { patternId, type Swatch } from './treemap-swatches'
import { squarify, tileLabelMode, type TreemapTile } from './treemap-layout'
import { useElementWidth } from './use-element-width'
import './memory.css'

/** Width used until the chart is measured, and by the server render. */
export const DEFAULT_CHART_WIDTH = 640

const MIN_CHART_HEIGHT = 150
const MAX_CHART_HEIGHT = 260
const HEIGHT_RATIO = 0.36
const TILE_GAP = 1.5
const TEXT_INSET = 8
const NAME_BASELINE = 17
const DETAIL_BASELINE = 33

/** One tile of the chart, with the text that describes it. */
export interface ChartTile {
    readonly key: string
    readonly label: string
    /** Second line of the tile, for example the size and the share. */
    readonly detail: string
    readonly bytes: number
    /** Full sentence for assistive technology and the tooltip. */
    readonly description: string
    readonly swatch: Swatch
    /** Whether selecting the tile opens a drill-down. */
    readonly activatable: boolean
}

/**
 * Height of a chart of the given width.
 * @param width Width in pixels.
 */
export function chartHeight(width: number): number {
    return Math.min(MAX_CHART_HEIGHT, Math.max(MIN_CHART_HEIGHT, Math.round(width * HEIGHT_RATIO)))
}

interface TileShapeProps {
    readonly layout: TreemapTile
    readonly tile: ChartTile
    readonly prefix: string
    readonly onActivate?: (key: string) => void
}

function TileShape({ layout, tile, prefix, onActivate }: TileShapeProps) {
    const x = layout.x + TILE_GAP
    const y = layout.y + TILE_GAP
    const width = Math.max(0, layout.width - TILE_GAP * 2)
    const height = Math.max(0, layout.height - TILE_GAP * 2)
    const longest = tile.label.length >= tile.detail.length ? tile.label : tile.detail
    const mode = tileLabelMode({ ...layout, width, height }, longest)
    const activate = tile.activatable && onActivate ? () => onActivate(tile.key) : undefined
    function onKeyDown(event: KeyboardEvent) {
        if (!activate || (event.key !== 'Enter' && event.key !== ' ')) return
        event.preventDefault()
        activate()
    }
    return (
        <g
            className='treemap-tile'
            data-key={tile.key}
            data-activatable={activate ? 'true' : undefined}
            role={activate ? 'button' : 'img'}
            tabIndex={0}
            aria-label={tile.description}
            onClick={activate}
            onKeyDown={onKeyDown}
        >
            <title>{tile.description}</title>
            <rect x={x} y={y} width={width} height={height} rx='4' fill={tile.swatch.color} />
            <rect
                x={x}
                y={y}
                width={width}
                height={height}
                rx='4'
                fill={`url(#${patternId(prefix, tile.swatch.pattern)})`}
            />
            <rect className='treemap-outline' x={x} y={y} width={width} height={height} rx='4' />
            {mode !== 'none' && (
                <g className='treemap-text' aria-hidden='true'>
                    <text x={x + TEXT_INSET} y={y + NAME_BASELINE}>
                        {tile.label}
                    </text>
                    {mode === 'full' && (
                        <text className='treemap-detail' x={x + TEXT_INSET} y={y + DETAIL_BASELINE}>
                            {tile.detail}
                        </text>
                    )}
                </g>
            )}
        </g>
    )
}

/**
 * Treemap of weighted tiles drawn as SVG. Tile areas are proportional to their bytes. Every tile is reachable by
 * keyboard, carries its name, size and share as text, and has its own fill pattern, so it never relies on color
 * alone. A tile with a drill-down opens it with a click, Enter or Space. The chart lays itself out in real
 * pixels, so its text stays readable at every width.
 * @param props.title Name of the chart for assistive technology.
 * @param props.tiles Tiles in any order. Tiles without bytes get no rectangle and live in the legend.
 * @param props.prefix Prefix of the pattern definitions provided by `SwatchDefinitions`.
 * @param props.onActivate Called with the key of the tile the viewer opened.
 */
export default function TreemapChart({
    title,
    tiles,
    prefix,
    onActivate,
}: {
    title: string
    tiles: readonly ChartTile[]
    prefix: string
    onActivate?: (key: string) => void
}) {
    const container = useRef<HTMLDivElement>(null)
    const width = useElementWidth(container, DEFAULT_CHART_WIDTH)
    const height = chartHeight(width)
    const layout = useMemo(
        () =>
            squarify(
                tiles.map(({ key, bytes }) => ({ key, value: bytes })),
                { x: 0, y: 0, width, height },
            ),
        [tiles, width, height],
    )
    const byKey = new Map(tiles.map((tile) => [tile.key, tile]))
    return (
        <div ref={container} className='treemap' style={{ height }}>
            <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} role='group' aria-label={title}>
                {layout.map((rect) => {
                    const tile = byKey.get(rect.key)
                    return (
                        tile && (
                            <TileShape
                                key={rect.key}
                                layout={rect}
                                tile={tile}
                                prefix={prefix}
                                onActivate={onActivate}
                            />
                        )
                    )
                })}
            </svg>
        </div>
    )
}
