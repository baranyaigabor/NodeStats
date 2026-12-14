'use client'

import { useEffect, useRef, type MouseEvent } from 'react'
import { coreNumber } from './core-topology'
import { cssColor, heatRgb, NO_DATA_BACKGROUND, NO_DATA_STRIPE } from './heatmap-color'
import { canvasHeight, columnSpan, labelStride, layoutFor, LABEL_WIDTH, rowGapFor } from './heatmap-layout'
import { cellFromPoint, type Heatmap, type HeatLayout, type HeatRow } from './heatmap-model'

const LABEL_COLOR = '#a4a5ac'
const LABEL_FONT = '10px ui-monospace, SFMono-Regular, Menlo, monospace'
const LABEL_GAP = 6
const STRIPE_TILE = 6
const STRIPE_WIDTH = 2

/** Position of a hovered cell inside its block. */
export interface HoverTarget {
    readonly row: number
    readonly column: number
    readonly x: number
    readonly y: number
}

function noDataPattern(context: CanvasRenderingContext2D): CanvasPattern | null {
    const tile = document.createElement('canvas')
    tile.width = STRIPE_TILE
    tile.height = STRIPE_TILE
    const painter = tile.getContext('2d')
    if (!painter) return null
    painter.fillStyle = NO_DATA_BACKGROUND
    painter.fillRect(0, 0, STRIPE_TILE, STRIPE_TILE)
    painter.strokeStyle = NO_DATA_STRIPE
    painter.lineWidth = STRIPE_WIDTH
    painter.beginPath()
    painter.moveTo(0, STRIPE_TILE)
    painter.lineTo(STRIPE_TILE, 0)
    painter.stroke()
    return context.createPattern(tile, 'repeat')
}

function paintRow(
    context: CanvasRenderingContext2D,
    row: HeatRow,
    top: number,
    height: number,
    layout: HeatLayout,
    noData: CanvasPattern | string,
): void {
    row.cells.forEach((value, column) => {
        const rgb = heatRgb(value)
        const span = columnSpan(column, layout)
        context.fillStyle = rgb ? cssColor(rgb) : noData
        context.fillRect(span.x, top, span.width, height)
    })
}

function paintLabels(context: CanvasRenderingContext2D, heatmap: Heatmap, rowHeight: number): void {
    const stride = labelStride(rowHeight)
    context.fillStyle = LABEL_COLOR
    context.font = LABEL_FONT
    context.textAlign = 'right'
    context.textBaseline = 'middle'
    heatmap.rows.forEach((row, index) => {
        if (index % stride === 0)
            context.fillText(String(coreNumber(row.id)), LABEL_WIDTH - LABEL_GAP, index * rowHeight + rowHeight / 2)
    })
}

function paint(canvas: HTMLCanvasElement, heatmap: Heatmap, width: number): void {
    const layout = layoutFor(heatmap.rows.length, heatmap.columns, width)
    const height = canvasHeight(layout)
    const ratio = window.devicePixelRatio || 1
    canvas.width = Math.round(width * ratio)
    canvas.height = Math.round(height * ratio)
    const context = canvas.getContext('2d')
    if (!context) return
    context.setTransform(ratio, 0, 0, ratio, 0, 0)
    const pattern = noDataPattern(context) ?? NO_DATA_BACKGROUND
    const rowHeight = layout.rowHeight - rowGapFor(layout.rowHeight)
    heatmap.rows.forEach((row, index) => paintRow(context, row, index * layout.rowHeight, rowHeight, layout, pattern))
    paintLabels(context, heatmap, layout.rowHeight)
}

/**
 * Draws one block of the heatmap on a canvas: a row per core, a column per time slot, color by load and a
 * striped pattern for slots without a measurement.
 * @param props.heatmap Rows and columns to draw.
 * @param props.width Width of the canvas in pixels.
 * @param props.label Accessible description of the block.
 * @param props.onHover Reports the hovered cell, or `null` when the pointer leaves.
 * @param props.onPick Reports the core of a clicked row.
 */
export default function HeatmapCanvas({
    heatmap,
    width,
    label,
    onHover,
    onPick,
}: {
    heatmap: Heatmap
    width: number
    label: string
    onHover: (target: HoverTarget | null) => void
    onPick: (id: number) => void
}) {
    const canvas = useRef<HTMLCanvasElement>(null)
    const layout = layoutFor(heatmap.rows.length, heatmap.columns, width)

    useEffect(() => {
        if (canvas.current) paint(canvas.current, heatmap, width)
    }, [heatmap, width])

    const locate = (event: MouseEvent<HTMLCanvasElement>) => {
        const box = event.currentTarget.getBoundingClientRect()
        const x = event.clientX - box.left
        const y = event.clientY - box.top
        const cell = cellFromPoint(x, y, layout)
        return cell && { ...cell, x, y }
    }

    return (
        <canvas
            ref={canvas}
            role='img'
            aria-label={label}
            className='core-heatmap-canvas'
            data-rows={heatmap.rows.length}
            data-columns={heatmap.columns}
            style={{ width, height: canvasHeight(layout) }}
            onMouseMove={(event) => onHover(locate(event))}
            onMouseLeave={() => onHover(null)}
            onClick={(event) => {
                const target = locate(event)
                if (target) onPick(heatmap.rows[target.row].id)
            }}
        />
    )
}
