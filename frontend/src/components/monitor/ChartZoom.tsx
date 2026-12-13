'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import { usePlotArea } from 'recharts'

const dragThreshold = 5

export type ChartTimeZoom = (range: { from: string; to: string }) => void

export default function ChartZoom({
    start,
    end,
    onZoom,
    onValueZoom,
}: {
    start: number
    end: number
} & (
    { onZoom: ChartTimeZoom; onValueZoom?: never } | { onZoom?: never; onValueZoom: (range: [number, number]) => void }
)) {
    const plot = usePlotArea()
    const rectRef = useRef<SVGRectElement>(null)
    const [anchor, setAnchor] = useState<number | null>(null)
    const [preview, setPreview] = useState<{ from: number; to: number } | null>(null)
    const [dragging, setDragging] = useState(false)
    const pointer = useRef<{ id: number; x: number; at: number; dragged: boolean } | null>(null)

    const previewFrame = useRef<number | null>(null)
    const latestPreview = useRef<{ from: number; clientX: number } | null>(null)

    const clearPreviewFrame = useCallback(() => {
        if (previewFrame.current !== null) cancelAnimationFrame(previewFrame.current)
        previewFrame.current = null
        latestPreview.current = null
    }, [])

    useEffect(() => clearPreviewFrame, [clearPreviewFrame])

    const cancel = useCallback(() => {
        pointer.current = null
        setDragging(false)
        setAnchor(null)
        setPreview(null)
        clearPreviewFrame()
    }, [clearPreviewFrame])

    const constrain = useCallback((time: number) => Math.min(end, Math.max(start, time)), [end, start])

    const timeAtClientX = useCallback(
        (clientX: number) => {
            const bounds = rectRef.current?.getBoundingClientRect()
            if (!bounds || bounds.width <= 0) return start
            return constrain(start + ((clientX - bounds.left) / bounds.width) * (end - start))
        },
        [constrain, end, start],
    )

    const move = useCallback(
        (clientX: number, pointerId: number) => {
            const down = pointer.current
            if (down) {
                if (down.id !== pointerId) return
                if (Math.abs(clientX - down.x) >= dragThreshold) down.dragged = true
                if (!down.dragged) return
            }
            const from = down?.at ?? anchor
            if (from === null) return

            latestPreview.current = { from, clientX }
            if (previewFrame.current !== null) return
            previewFrame.current = requestAnimationFrame(() => {
                previewFrame.current = null
                const next = latestPreview.current
                latestPreview.current = null
                if (!next) return
                const to = timeAtClientX(next.clientX)
                setPreview((current) =>
                    current?.from === next.from && current.to === to ? current : { from: next.from, to },
                )
            })
        },
        [anchor, timeAtClientX],
    )

    const select = useCallback(
        (first: number, second: number) => {
            const lower = constrain(Math.min(first, second))
            const upper = constrain(Math.max(first, second))
            cancel()
            if (onValueZoom) {
                if (upper > lower) onValueZoom([lower, upper])
            } else {
                const from = Math.round(lower)
                const to = Math.round(upper)
                if (to > from) onZoom({ from: new Date(from).toISOString(), to: new Date(to).toISOString() })
            }
        },
        [cancel, constrain, onValueZoom, onZoom],
    )

    const zoomInAt = useCallback(
        (clientX: number) => {
            const at = timeAtClientX(clientX)
            const half = (end - start) / 4
            select(Math.max(start, at - half), Math.min(end, at + half))
        },
        [end, select, start, timeAtClientX],
    )

    useEffect(() => {
        function onKeyDown(event: KeyboardEvent) {
            if (event.key === 'Escape') cancel()
        }
        window.addEventListener('keydown', onKeyDown)
        return () => window.removeEventListener('keydown', onKeyDown)
    }, [cancel])

    const finishDrag = useCallback(
        (clientX: number, pointerId: number) => {
            const down = pointer.current
            if (down?.id !== pointerId) return
            pointer.current = null
            clearPreviewFrame()
            setDragging(false)
            const at = timeAtClientX(clientX)
            if (down.dragged || Math.abs(clientX - down.x) >= dragThreshold) {
                select(down.at, at)
            } else if (anchor !== null) {
                const width = rectRef.current?.getBoundingClientRect().width ?? 0
                const nearAnchor = width > 0 && (Math.abs(anchor - at) / (end - start)) * width < dragThreshold
                if (nearAnchor) zoomInAt(clientX)
                else select(anchor, at)
            } else {
                setAnchor(at)
                setPreview({ from: at, to: at })
            }
        },
        [anchor, clearPreviewFrame, end, select, timeAtClientX, zoomInAt],
    )

    useEffect(() => {
        if (!dragging && anchor === null) return

        function onPointerMove(event: PointerEvent) {
            if (event.target !== rectRef.current) move(event.clientX, event.pointerId)
        }

        function onPointerUp(event: PointerEvent) {
            finishDrag(event.clientX, event.pointerId)
        }

        function onPointerCancel(event: PointerEvent) {
            if (pointer.current?.id === event.pointerId) cancel()
        }

        function onWindowPointerDown(event: PointerEvent) {
            if (anchor !== null && !pointer.current && event.target !== rectRef.current) {
                cancel()
            }
        }

        window.addEventListener('pointermove', onPointerMove)
        window.addEventListener('pointerup', onPointerUp)
        window.addEventListener('pointercancel', onPointerCancel)
        window.addEventListener('pointerdown', onWindowPointerDown)
        return () => {
            window.removeEventListener('pointermove', onPointerMove)
            window.removeEventListener('pointerup', onPointerUp)
            window.removeEventListener('pointercancel', onPointerCancel)
            window.removeEventListener('pointerdown', onWindowPointerDown)
        }
    }, [anchor, cancel, dragging, finishDrag, move])

    if (!plot || plot.width <= 0 || plot.height <= 0 || end <= start) return null

    const xFor = (time: number) => plot.x + ((constrain(time) - start) / (end - start)) * plot.width
    const mark = preview?.from ?? anchor
    const firstX = mark === null ? null : xFor(mark)
    const secondX = preview ? xFor(preview.to) : firstX

    return (
        <g data-range-selecting={firstX !== null ? '' : undefined}>
            {firstX !== null && secondX !== null && (
                <g pointerEvents='none' aria-hidden='true'>
                    <rect
                        x={Math.min(firstX, secondX)}
                        y={plot.y}
                        width={Math.abs(secondX - firstX)}
                        height={plot.height}
                        fill='var(--primary)'
                        opacity={0.18}
                    />
                    <line x1={firstX} x2={firstX} y1={plot.y} y2={plot.y + plot.height} stroke='var(--primary)' />
                    <line x1={secondX} x2={secondX} y1={plot.y} y2={plot.y + plot.height} stroke='var(--primary)' />
                </g>
            )}
            <rect
                ref={rectRef}
                x={plot.x}
                y={0}
                width={plot.width}
                height='100%'
                fill='transparent'
                aria-hidden='true'
                className='cursor-crosshair select-none touch-none'
                onPointerDown={(event) => {
                    if (!event.isPrimary || event.button !== 0 || event.ctrlKey) return
                    const at = timeAtClientX(event.clientX)
                    pointer.current = { id: event.pointerId, x: event.clientX, at, dragged: false }
                    setDragging(true)
                    event.currentTarget.setPointerCapture?.(event.pointerId)
                }}
                onPointerMove={(event) => move(event.clientX, event.pointerId)}
                onPointerUp={(event) => finishDrag(event.clientX, event.pointerId)}
                onPointerCancel={cancel}
                onContextMenu={cancel}
            />
        </g>
    )
}
