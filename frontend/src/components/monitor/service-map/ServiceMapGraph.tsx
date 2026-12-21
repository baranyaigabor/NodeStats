'use client'

import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react'
import { LuMaximize, LuMinus, LuPlus, LuRotateCcw } from 'react-icons/lu'
import { fmt } from '../data'
import { NODE_HEIGHT, NODE_WIDTH, type GraphLayout, type PlacedEdge, type PlacedNode } from './graph-layout'
import {
    EMPTY_OVERLAY,
    describeEdge,
    emphasisOf,
    nodeSubtitle,
    nodeTitle,
    trafficParts,
    truncateLabel,
    type CompareOverlay,
    type Emphasis,
    type TrafficPart,
} from './map-model'
import { ARROW_DIRECTIONS, firstNodeId, neighborInDirection } from './map-navigation'
import NodeFinder, { FINDER_MIN_NODES } from './NodeFinder'
import { useElementSize } from './use-element-size'
import {
    PAN_STEP,
    ZOOM_STEP,
    centerOn,
    fitViewport,
    initialViewport,
    isVisible,
    panBy,
    revealViewport,
    zoomAt,
    type ViewPoint,
    type ViewSize,
    type Viewport,
} from './viewport'
import './service-map.css'

/** Size of the drawing area until it is measured, and where it cannot be measured. */
const DEFAULT_VIEW: ViewSize = { width: 960, height: 520 }
const TITLE_LENGTH = 24
const SUBTITLE_LENGTH = 30
const RESET_VIEWPORT: Viewport = { x: 0, y: 0, scale: 1 }
const UNIT_TEXT: Readonly<Record<TrafficPart['unit'], string>> = {
    requests: 'req',
    errors: 'err',
    bytes: '',
    connections: 'conn',
}

function trafficText(parts: readonly TrafficPart[]): string {
    return parts
        .map((part) => (part.unit === 'bytes' ? fmt(part.value, 'B') : `${part.value} ${UNIT_TEXT[part.unit]}`))
        .join(' · ')
}

function clientToView(svg: SVGSVGElement, clientX: number, clientY: number, view: ViewSize): ViewPoint {
    const matrix = svg.getScreenCTM()
    if (matrix === null) return { x: view.width / 2, y: view.height / 2 }
    const point = new DOMPoint(clientX, clientY).matrixTransform(matrix.inverse())
    return { x: point.x, y: point.y }
}

function EdgeView({ placed, emphasis, overlay }: { placed: PlacedEdge; emphasis: Emphasis; overlay: CompareOverlay }) {
    const { edge } = placed
    const parts = trafficParts(edge)
    const dim = emphasis.edges.size > 0 && !emphasis.edges.has(placed.key)
    return (
        <g
            className='map-edge'
            data-type={edge.type}
            data-dim={dim || undefined}
            data-errors={(edge.errors ?? 0) > 0 || undefined}
        >
            <path
                d={placed.path}
                markerEnd='url(#map-arrow)'
                data-added={overlay.addedEdges.has(placed.key) || undefined}
            />
            {parts.length > 0 && (
                <text x={placed.labelX} y={placed.labelY - 4} textAnchor='middle'>
                    {trafficText(parts)}
                </text>
            )}
            <title>{describeEdge(edge)}</title>
        </g>
    )
}

function nodeLabel(placed: PlacedNode, overlay: CompareOverlay): string {
    const marks = [
        overlay.addedNodes.has(placed.node.id) ? 'added since the snapshot' : undefined,
        overlay.changedNodes.has(placed.node.id) ? 'changed since the snapshot' : undefined,
    ].filter(Boolean)
    return [nodeTitle(placed.node), nodeSubtitle(placed.node), ...marks].filter(Boolean).join(', ')
}

function NodeView({
    placed,
    selected,
    focusable,
    emphasis,
    overlay,
    onSelect,
}: {
    placed: PlacedNode
    selected: boolean
    focusable: boolean
    emphasis: Emphasis
    overlay: CompareOverlay
    onSelect: (id: string) => void
}) {
    const { node } = placed
    const dim = emphasis.nodes.size > 0 && !emphasis.nodes.has(node.id)
    return (
        <g
            className='map-node'
            data-node={node.id}
            data-kind={node.kind}
            data-engine={node.engine}
            data-selected={selected || undefined}
            data-dim={dim || undefined}
            data-added={overlay.addedNodes.has(node.id) || undefined}
            data-changed={overlay.changedNodes.has(node.id) || undefined}
            transform={`translate(${placed.x} ${placed.y})`}
            role='button'
            tabIndex={focusable ? 0 : -1}
            aria-pressed={selected}
            aria-label={nodeLabel(placed, overlay)}
            onClick={() => onSelect(node.id)}
        >
            <rect width={NODE_WIDTH} height={NODE_HEIGHT} rx={6} />
            <text x={10} y={19} className='map-node-title'>
                {truncateLabel(nodeTitle(node), TITLE_LENGTH)}
            </text>
            <text x={10} y={34} className='map-node-subtitle'>
                {truncateLabel(nodeSubtitle(node), SUBTITLE_LENGTH)}
            </text>
            <title>{node.id}</title>
        </g>
    )
}

function Controls({
    onZoom,
    onFit,
    onReset,
}: {
    onZoom: (factor: number) => void
    onFit: () => void
    onReset: () => void
}) {
    return (
        <div className='map-controls' role='group' aria-label='Zoom'>
            <button type='button' aria-label='Zoom in' onClick={() => onZoom(ZOOM_STEP)}>
                <LuPlus aria-hidden='true' />
            </button>
            <button type='button' aria-label='Zoom out' onClick={() => onZoom(1 / ZOOM_STEP)}>
                <LuMinus aria-hidden='true' />
            </button>
            <button type='button' aria-label='Fit the whole graph' onClick={onFit}>
                <LuMaximize aria-hidden='true' />
            </button>
            <button type='button' aria-label='Reset the zoom' onClick={onReset}>
                <LuRotateCcw aria-hidden='true' />
            </button>
        </div>
    )
}

/**
 * The topology graph. It draws a precomputed layout and handles the interaction: drag to pan, wheel and buttons to
 * zoom, arrow keys to move between nodes, Enter or Space to open the details of a node, Escape to close them,
 * `+`, `-` and `0` to zoom and fit. Configured and observed edges look different, a number appears on an edge only
 * when a measured source reported it, and a comparison marks the nodes and edges that are new.
 * The component keeps its own view, so the parent gives it a `key` that changes with the size of the layout and a
 * new graph starts fitted. A graph too large to be fitted at a readable size starts at that size with its top left
 * corner in view, and a graph of many nodes comes with a finder that brings a node into view.
 * @param props.layout Layout to draw.
 * @param props.selectedId Node whose details are open.
 * @param props.onSelect Called with the node to open, or `undefined` to close.
 * @param props.overlay Marks of a comparison with an earlier topology.
 * @param props.lastKnown Whether the graph is the last known one and not what runs now.
 */
export default function ServiceMapGraph({
    layout,
    selectedId,
    onSelect,
    overlay = EMPTY_OVERLAY,
    lastKnown,
}: {
    layout: GraphLayout
    selectedId: string | undefined
    onSelect: (id: string | undefined) => void
    overlay?: CompareOverlay
    lastKnown: boolean
}) {
    const content = useMemo(() => ({ width: layout.width, height: layout.height }), [layout.width, layout.height])
    const svgRef = useRef<SVGSVGElement>(null)
    const view = useElementSize(svgRef, DEFAULT_VIEW)
    const viewRef = useRef(view)
    const [viewport, setMeasuredViewport] = useState<Viewport>(() => initialViewport(content, view))
    const [startedIn, setStartedIn] = useState(view)
    const [moved, setMoved] = useState(false)
    const setViewport = useCallback((next: Viewport | ((current: Viewport) => Viewport)) => {
        setMoved(true)
        setMeasuredViewport(next)
    }, [])
    const [focusId, setFocusId] = useState<string | undefined>(() => selectedId ?? firstNodeId(layout))
    const [seenSelectedId, setSeenSelectedId] = useState(selectedId)
    const drag = useRef<{ x: number; y: number } | undefined>(undefined)
    const emphasis = useMemo(() => emphasisOf(layout, selectedId), [layout, selectedId])

    if (!moved && (view.width !== startedIn.width || view.height !== startedIn.height)) {
        setStartedIn(view)
        setMeasuredViewport(initialViewport(content, view))
    }

    useEffect(() => {
        viewRef.current = view
    }, [view])

    useEffect(() => {
        const element = svgRef.current
        if (element === null) return undefined
        const onWheel = (event: WheelEvent) => {
            event.preventDefault()
            const focus = clientToView(element, event.clientX, event.clientY, viewRef.current)
            setViewport((current) => zoomAt(current, event.deltaY < 0 ? ZOOM_STEP : 1 / ZOOM_STEP, focus))
        }
        element.addEventListener('wheel', onWheel, { passive: false })
        return () => element.removeEventListener('wheel', onWheel)
    }, [setViewport])

    const moveFocus = useCallback(
        (id: string) => {
            setFocusId(id)
            const placed = layout.byId.get(id)
            if (placed === undefined) return
            setViewport((current) =>
                isVisible(current, { x: placed.x, y: placed.y, width: NODE_WIDTH, height: NODE_HEIGHT }, view)
                    ? current
                    : centerOn(current, { x: placed.x, y: placed.y, width: NODE_WIDTH, height: NODE_HEIGHT }, view),
            )
            svgRef.current?.querySelector<SVGGElement>(`[data-node="${CSS.escape(id)}"]`)?.focus()
        },
        [layout, view, setViewport],
    )

    const find = (placed: PlacedNode) => {
        const box = { x: placed.x, y: placed.y, width: NODE_WIDTH, height: NODE_HEIGHT }
        setFocusId(placed.node.id)
        setViewport((current) => revealViewport(current, box, view))
        onSelect(placed.node.id)
    }

    if (selectedId !== seenSelectedId) {
        setSeenSelectedId(selectedId)
        if (selectedId !== undefined && layout.byId.has(selectedId)) setFocusId(selectedId)
    }

    const zoom = (factor: number) =>
        setViewport((current) => zoomAt(current, factor, { x: view.width / 2, y: view.height / 2 }))

    const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
        const direction = ARROW_DIRECTIONS[event.key]
        if (direction !== undefined) {
            event.preventDefault()
            if (event.shiftKey) {
                const delta = { left: [PAN_STEP, 0], right: [-PAN_STEP, 0], up: [0, PAN_STEP], down: [0, -PAN_STEP] }[
                    direction
                ]
                setViewport((current) => panBy(current, delta[0], delta[1]))
                return
            }
            const next = focusId === undefined ? firstNodeId(layout) : neighborInDirection(layout, focusId, direction)
            if (next !== undefined) moveFocus(next)
            return
        }
        if ((event.key === 'Enter' || event.key === ' ') && focusId !== undefined) {
            event.preventDefault()
            onSelect(focusId)
        } else if (event.key === 'Escape') onSelect(undefined)
        else if (event.key === '+' || event.key === '=') zoom(ZOOM_STEP)
        else if (event.key === '-') zoom(1 / ZOOM_STEP)
        else if (event.key === '0') setViewport(fitViewport(content, view))
    }

    const onPointerDown = (event: PointerEvent<SVGSVGElement>) => {
        if ((event.target as Element).closest('[data-node]')) return
        drag.current = { x: event.clientX, y: event.clientY }
        event.currentTarget.setPointerCapture(event.pointerId)
    }
    const onPointerMove = (event: PointerEvent<SVGSVGElement>) => {
        const start = drag.current
        const matrix = event.currentTarget.getScreenCTM()
        if (start === undefined || matrix === null) return
        drag.current = { x: event.clientX, y: event.clientY }
        setViewport((current) =>
            panBy(current, (event.clientX - start.x) / matrix.a, (event.clientY - start.y) / matrix.d),
        )
    }
    const endDrag = () => {
        drag.current = undefined
    }

    return (
        <>
            {layout.nodes.length >= FINDER_MIN_NODES && <NodeFinder nodes={layout.nodes} onFind={find} />}
            <div
                className='map-canvas'
                data-last-known={lastKnown || undefined}
                role='group'
                aria-label='Service map graph. Arrow keys move between nodes, Enter opens details, plus and minus zoom.'
                onKeyDown={onKeyDown}
            >
                <svg
                    ref={svgRef}
                    viewBox={`0 0 ${view.width} ${view.height}`}
                    role='presentation'
                    onPointerDown={onPointerDown}
                    onPointerMove={onPointerMove}
                    onPointerUp={endDrag}
                    onPointerCancel={endDrag}
                >
                    <defs>
                        <marker
                            id='map-arrow'
                            viewBox='0 0 10 10'
                            refX='9'
                            refY='5'
                            markerWidth='7'
                            markerHeight='7'
                            orient='auto'
                        >
                            <path d='M0 0 L10 5 L0 10 z' />
                        </marker>
                    </defs>
                    <rect className='map-background' width={view.width} height={view.height} />
                    <g transform={`translate(${viewport.x} ${viewport.y}) scale(${viewport.scale})`}>
                        {layout.edges.map((placed) => (
                            <EdgeView key={placed.key} placed={placed} emphasis={emphasis} overlay={overlay} />
                        ))}
                        {layout.nodes.map((placed) => (
                            <NodeView
                                key={placed.node.id}
                                placed={placed}
                                selected={placed.node.id === selectedId}
                                focusable={placed.node.id === focusId}
                                emphasis={emphasis}
                                overlay={overlay}
                                onSelect={onSelect}
                            />
                        ))}
                    </g>
                </svg>
                <Controls
                    onZoom={zoom}
                    onFit={() => setViewport(fitViewport(content, view))}
                    onReset={() => setViewport(RESET_VIEWPORT)}
                />
            </div>
        </>
    )
}
