import { useEffect, useRef, useState, type MutableRefObject } from 'react'
import type { IChartApi, ISeriesApi } from 'lightweight-charts'
import type { Candle } from '../candles'
import { anchorPoints, drawingStyle, moveAnchor, translateDrawing } from './edit'
import { cloneFibSettings } from './fib'
import { DEFAULT_ACCOUNT_SIZE, DEFAULT_RISK_PERCENT, positionLevels } from './position'
import { hitTestDrawing, type DrawingHit, type DrawingPrimitive } from './DrawingPrimitive'
import { coordinateToUnix } from './timeScale'
import {
  TOOL_POINTS,
  type ChartPoint,
  type Drawing,
  type DrawingBase,
  type DrawingTool,
  type FibSettings,
  type PositionDrawing,
} from './types'

function nextId(): string {
  return `draw-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`
}

function nearestCandleTime(candles: Candle[], time: number): number | null {
  if (candles.length === 0) {
    return null
  }
  let low = 0
  let high = candles.length - 1
  while (low < high) {
    const mid = Math.floor((low + high) / 2)
    if (candles[mid].time < time) {
      low = mid + 1
    } else {
      high = mid
    }
  }
  const next = candles[low]
  const previous = candles[low - 1]
  if (!previous || !next) {
    return next?.time ?? previous?.time ?? null
  }
  return Math.abs(previous.time - time) <= Math.abs(next.time - time) ? previous.time : next.time
}

function countBars(candles: Candle[], start: number, end: number): number {
  const min = Math.min(start, end)
  const max = Math.max(start, end)
  return candles.filter((candle) => candle.time >= min && candle.time <= max).length
}

function withBarCount(drawing: Drawing, candles: Candle[]): Drawing {
  if (drawing.type !== 'measure') {
    return drawing
  }
  return {
    ...drawing,
    barCount: countBars(candles, drawing.points[0].time, drawing.points[1].time),
  }
}

function completeDrawing(tool: DrawingTool, points: ChartPoint[], candles: Candle[]): Drawing | null {
  const id = nextId()
  const style = drawingStyle()
  if (tool === 'trendline' && points[0] && points[1]) {
    return { id, type: 'trendline', ...style, points: [points[0], points[1]] }
  }
  if ((tool === 'channel' || tool === 'parallelChannel') && points[0] && points[1] && points[2]) {
    return { id, type: tool, ...style, points: [points[0], points[1], points[2]] }
  }
  if (tool === 'horizontalLine' && points[0]) {
    return { id, type: 'horizontalLine', ...style, price: points[0].price, time: points[0].time }
  }
  if (tool === 'horizontalRay' && points[0]) {
    return { id, type: 'horizontalRay', ...style, point: points[0] }
  }
  if (tool === 'fibRetracement' && points[0] && points[1]) {
    return {
      id,
      type: 'fibRetracement',
      ...style,
      points: [points[0], points[1]],
      settings: cloneFibSettings(),
    }
  }
  if (tool === 'elliottImpulse' && points.length >= 5) {
    return {
      id,
      type: 'elliottImpulse',
      ...style,
      points: [points[0], points[1], points[2], points[3], points[4]],
    }
  }
  if ((tool === 'longPosition' || tool === 'shortPosition') && points[0]) {
    const levels = positionLevels(tool === 'longPosition' ? 'long' : 'short', points[0], candles)
    return {
      id,
      type: tool,
      ...style,
      color: '#d1d4dc',
      ...levels,
      accountSize: DEFAULT_ACCOUNT_SIZE,
      riskPercent: DEFAULT_RISK_PERCENT,
    }
  }
  if (tool === 'measure' && points[0] && points[1]) {
    return withBarCount(
      { id, type: 'measure', ...style, points: [points[0], points[1]], barCount: 0 },
      candles,
    )
  }
  return null
}

function isTypingTarget(target: EventTarget | null): boolean {
  const element = target as HTMLElement | null
  return Boolean(element && (element.tagName === 'INPUT' || element.tagName === 'TEXTAREA' || element.tagName === 'SELECT'))
}

type DragSession = {
  hit: DrawingHit
  origin: ChartPoint
  snapshot: Drawing
  moved: boolean
}

export function useChartDrawings({
  chartReady,
  pairId,
  chartRef,
  seriesRef,
  candlesRef,
  primitiveRef,
  strategyDrawings = [],
}: {
  chartReady: boolean
  pairId: string
  chartRef: MutableRefObject<IChartApi | null>
  seriesRef: MutableRefObject<ISeriesApi<'Candlestick'> | null>
  candlesRef: MutableRefObject<Candle[]>
  primitiveRef: MutableRefObject<DrawingPrimitive | null>
  strategyDrawings?: Drawing[]
}) {
  const [tool, setTool] = useState<DrawingTool | null>(null)
  const [draftPoints, setDraftPoints] = useState<ChartPoint[]>([])
  const [hoverPoint, setHoverPoint] = useState<ChartPoint | null>(null)
  const [hoveredId, setHoveredId] = useState<string | null>(null)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [drawingsByPair, setDrawingsByPair] = useState<Record<string, Drawing[]>>({})
  const [selectedCandlesByPair, setSelectedCandlesByPair] = useState<Record<string, Record<number, 1 | 2>>>({})
  const [orderBox, setOrderBox] = useState<PositionDrawing | null>(null)
  const selectedCandleFlags = selectedCandlesByPair[pairId] ?? {}

  const drawings = drawingsByPair[pairId] ?? []
  const drawingsRef = useRef(drawings)
  const strategyRef = useRef(strategyDrawings)
  const toolRef = useRef(tool)
  const draftRef = useRef(draftPoints)
  const selectedRef = useRef(selectedId)
  const dragRef = useRef<DragSession | null>(null)
  const lastOrderClick = useRef<{ id: string; at: number } | null>(null)
  const orderBoxRef = useRef(orderBox)
  orderBoxRef.current = orderBox
  drawingsRef.current = drawings
  strategyRef.current = strategyDrawings
  toolRef.current = tool
  draftRef.current = draftPoints
  selectedRef.current = selectedId

  const setPairDrawings = (updater: (current: Drawing[]) => Drawing[]) => {
    setDrawingsByPair((current) => ({
      ...current,
      [pairId]: updater(current[pairId] ?? []),
    }))
  }

  const dropMeasures = (keepId: string | null = null) => {
    setPairDrawings((current) => current.filter((drawing) => drawing.type !== 'measure' || drawing.id === keepId))
  }

  const deleteSelected = () => {
    const id = selectedRef.current
    if (!id) {
      return
    }
    setPairDrawings((current) => current.filter((drawing) => drawing.id !== id))
    setSelectedId(null)
  }

  const clearSelectedCandles = () => {
    setSelectedCandlesByPair((current) => ({ ...current, [pairId]: {} }))
  }

  const toggleSelectedCandle = (time: number, flag: 1 | 2) => {
    setSelectedCandlesByPair((current) => {
      const flags = { ...(current[pairId] ?? {}) }
      if (flags[time] !== undefined) {
        delete flags[time]
      } else {
        flags[time] = flag
      }
      return { ...current, [pairId]: flags }
    })
  }

  const replaceSelectedCandles = (flags: Record<number, 1 | 2>) => {
    setSelectedCandlesByPair((current) => ({ ...current, [pairId]: flags }))
  }

  const clearDrawings = () => {
    setPairDrawings(() => [])
    setSelectedId(null)
    setHoveredId(null)
    setDraftPoints([])
    setHoverPoint(null)
    clearSelectedCandles()
  }

  const updateSelectedFib = (settings: FibSettings) => {
    setPairDrawings((current) =>
      current.map((drawing) =>
        drawing.id === selectedRef.current && drawing.type === 'fibRetracement' ? { ...drawing, settings } : drawing,
      ),
    )
  }

  const updateSelectedStyle = (patch: Partial<Pick<DrawingBase, 'color' | 'lineWidth' | 'lineStyle'>>) => {
    setPairDrawings((current) =>
      current.map((drawing) => (drawing.id === selectedRef.current ? { ...drawing, ...patch } : drawing)),
    )
  }

  useEffect(() => {
    setDraftPoints([])
    setHoverPoint(null)
    setHoveredId(null)
    setSelectedId(null)
    setOrderBox(null)
  }, [pairId])

  useEffect(() => {
    setDraftPoints([])
    setHoverPoint(null)
  }, [tool])

  useEffect(() => {
    const activeTool = tool
    const showPreview =
      activeTool !== null &&
      activeTool !== 'candleSelect' &&
      activeTool !== 'candleSelect2' &&
      (draftPoints.length > 0 || (TOOL_POINTS[activeTool] === 1 && hoverPoint !== null))
    const previewPoints = draftPoints
    const barCount =
      activeTool === 'measure' && previewPoints[0] && hoverPoint
        ? countBars(candlesRef.current, previewPoints[0].time, hoverPoint.time)
        : 0
    const positionAnchor = previewPoints[0] ?? hoverPoint
    const position =
      (activeTool === 'longPosition' || activeTool === 'shortPosition') && positionAnchor
        ? positionLevels(activeTool === 'longPosition' ? 'long' : 'short', positionAnchor, candlesRef.current)
        : null
    primitiveRef.current?.setState({
      drawings: [...drawings.filter((drawing) => !drawing.id.startsWith('strategy-')), ...strategyDrawings],
      selectedId,
      hoveredId,
      preview: showPreview
        ? { tool: activeTool, points: previewPoints, hover: hoverPoint, barCount, position }
        : null,
    })
  }, [drawings, strategyDrawings, selectedId, hoveredId, tool, draftPoints, hoverPoint, primitiveRef, candlesRef])

  useEffect(() => {
    const chart = chartRef.current
    const series = seriesRef.current
    if (!chartReady || !chart || !series) {
      return
    }

    const element = chart.chartElement()

    const localPoint = (event: PointerEvent) => {
      const rect = element.getBoundingClientRect()
      return { x: event.clientX - rect.left, y: event.clientY - rect.top }
    }

    const inMainPane = (x: number, y: number) => {
      const scaleWidth = chart.priceScale('right').width()
      const timeHeight = chart.timeScale().height()
      const paneHeight = chart.panes()[0]?.getHeight() ?? element.clientHeight
      return x >= 0 && x <= element.clientWidth - scaleWidth && y >= 0 && y <= Math.min(paneHeight, element.clientHeight - timeHeight)
    }

    const toChartPoint = (x: number, y: number): ChartPoint | null => {
      if (!inMainPane(x, y)) {
        return null
      }
      const time = coordinateToUnix(chart, series, x)
      const price = series.coordinateToPrice(y)
      if (time === null || price === null) {
        return null
      }
      return { time, price }
    }

    const visibleDrawings = () => [
      ...drawingsRef.current.filter((drawing) => !drawing.id.startsWith('strategy-')),
      ...strategyRef.current,
    ]

    const hitAt = (x: number, y: number): DrawingHit | null => {
      const convert = primitiveRef.current?.converter()
      if (!convert) {
        return null
      }
      return hitTestDrawing(visibleDrawings(), convert, x, y, selectedRef.current)
    }

    let press: { x: number; y: number; point: ChartPoint | null; hit: DrawingHit | null } | null = null
    let blockPositionMenu = false

    const isPosition = (type: string | undefined) => type === 'longPosition' || type === 'shortPosition'

    const cancelPositionTool = () => {
      if (!isPosition(toolRef.current ?? undefined)) {
        return false
      }
      setDraftPoints([])
      setHoverPoint(null)
      setTool(null)
      return true
    }

    const onPointerDown = (event: PointerEvent) => {
      if (event.button === 2) {
        const local = localPoint(event)
        const point = toChartPoint(local.x, local.y)
        const hit = point ? hitAt(local.x, local.y) : null
        const drawing = hit ? drawingsRef.current.find((item) => item.id === hit.id) : null
        const holdingPosition =
          blockPositionMenu ||
          isPosition(toolRef.current ?? undefined) ||
          isPosition(dragRef.current?.snapshot.type) ||
          isPosition(drawing?.type)
        if (holdingPosition) {
          blockPositionMenu = true
          cancelPositionTool()
          event.preventDefault()
          event.stopPropagation()
          return
        }
      }
      if (event.button !== 0 || isTypingTarget(event.target)) {
        return
      }
      const local = localPoint(event)
      const point = toChartPoint(local.x, local.y)
      const hit = point ? hitAt(local.x, local.y) : null
      press = { x: local.x, y: local.y, point, hit }

      if (toolRef.current) {
        if (point) {
          event.stopPropagation()
        }
        return
      }

      if (!hit || !point) {
        return
      }

      const snapshot = visibleDrawings().find((drawing) => drawing.id === hit.id)
      if (!snapshot) {
        return
      }
      if (snapshot.id.startsWith('strategy-')) {
        event.stopPropagation()
        event.preventDefault()
        setSelectedId(hit.id)
        if (isPosition(snapshot.type)) {
          blockPositionMenu = true
        }
        return
      }
      event.stopPropagation()
      event.preventDefault()
      element.setPointerCapture(event.pointerId)
      setSelectedId(hit.id)
      if (snapshot.type !== 'measure') {
        dropMeasures(null)
      }
      dragRef.current = { hit, origin: point, snapshot, moved: false }
      if (isPosition(snapshot.type)) {
        blockPositionMenu = true
      }
    }

    const onPointerMove = (event: PointerEvent) => {
      const local = localPoint(event)
      const point = toChartPoint(local.x, local.y)
      if (toolRef.current) {
        setHoverPoint(point)
        setHoveredId(null)
      } else if (!dragRef.current) {
        setHoverPoint(null)
        const hit = hitAt(local.x, local.y)
        setHoveredId(hit?.id ?? null)
        element.style.cursor = hit?.kind === 'anchor' ? 'move' : hit ? 'pointer' : ''
      }

      const drag = dragRef.current
      if (!drag || !point) {
        return
      }
      const moved = Math.hypot(local.x - (press?.x ?? local.x), local.y - (press?.y ?? local.y)) > 3
      if (!moved) {
        return
      }
      drag.moved = true
      element.style.cursor = 'grabbing'
      const dTime = point.time - drag.origin.time
      const dPrice = point.price - drag.origin.price
      const next =
        drag.hit.kind === 'anchor'
          ? moveAnchor(drag.snapshot, drag.hit.index, point)
          : translateDrawing(drag.snapshot, dTime, dPrice)
      setPairDrawings((current) =>
        current.map((drawing) => (drawing.id === drag.hit.id ? withBarCount(next, candlesRef.current) : drawing)),
      )
    }

    const onPointerUp = (event: PointerEvent) => {
      if (event.button !== 0) {
        return
      }
      const local = localPoint(event)
      const pressPoint = press
      const drag = dragRef.current
      press = null
      dragRef.current = null
      if ((event.buttons & 1) === 0) {
        blockPositionMenu = false
      }
      element.style.cursor = toolRef.current ? 'crosshair' : ''

      const candleFlag = toolRef.current === 'candleSelect' ? 1 : toolRef.current === 'candleSelect2' ? 2 : null
      if (candleFlag && pressPoint?.point) {
        const moved = Math.hypot(local.x - pressPoint.x, local.y - pressPoint.y) > 4
        if (!moved) {
          const time = nearestCandleTime(candlesRef.current, pressPoint.point.time)
          if (time !== null) {
            toggleSelectedCandle(time, candleFlag)
          }
        }
        return
      }

      if (toolRef.current && pressPoint?.point) {
        const moved = Math.hypot(local.x - pressPoint.x, local.y - pressPoint.y) > 4
        if (!moved) {
          const activeTool = toolRef.current
          const nextPoints = [...draftRef.current, pressPoint.point]
          if (nextPoints.length >= TOOL_POINTS[activeTool]) {
            const drawing = completeDrawing(activeTool, nextPoints, candlesRef.current)
            if (drawing) {
              setPairDrawings((current) => {
                const withoutOldMeasures =
                  drawing.type === 'measure' ? current.filter((item) => item.type !== 'measure') : current
                return [...withoutOldMeasures, drawing]
              })
              setSelectedId(drawing.id)
              setTool(null)
            }
            setDraftPoints([])
          } else {
            setDraftPoints(nextPoints)
          }
        }
        return
      }

      if (drag?.moved) {
        lastOrderClick.current = null
        return
      }

      const clicked = pressPoint?.hit ? visibleDrawings().find((drawing) => drawing.id === pressPoint.hit?.id) : null
      const clickMoved = Math.hypot(local.x - (pressPoint?.x ?? local.x), local.y - (pressPoint?.y ?? local.y)) > 5
      if (
        clicked &&
        (clicked.type === 'longPosition' || clicked.type === 'shortPosition') &&
        !clickMoved
      ) {
        const now = performance.now()
        if (lastOrderClick.current?.id === clicked.id && now - lastOrderClick.current.at < 450) {
          setOrderBox(clicked)
          lastOrderClick.current = null
        } else {
          lastOrderClick.current = { id: clicked.id, at: now }
        }
      }

      if (!pressPoint?.hit && Math.hypot(local.x - (pressPoint?.x ?? local.x), local.y - (pressPoint?.y ?? local.y)) < 5) {
        setSelectedId(null)
        dropMeasures(null)
      }
    }

    const onContextMenu = (event: MouseEvent) => {
      event.preventDefault()
      event.stopPropagation()
      if (blockPositionMenu || isPosition(toolRef.current ?? undefined)) {
        cancelPositionTool()
        if ((event.buttons & 1) === 0) {
          blockPositionMenu = false
        }
        return
      }
      if (toolRef.current || draftRef.current.length > 0) {
        setDraftPoints([])
      }
    }

    element.addEventListener('pointerdown', onPointerDown, true)
    element.addEventListener('pointermove', onPointerMove)
    element.addEventListener('pointerup', onPointerUp)
    element.addEventListener('contextmenu', onContextMenu, true)
    return () => {
      element.removeEventListener('pointerdown', onPointerDown, true)
      element.removeEventListener('pointermove', onPointerMove)
      element.removeEventListener('pointerup', onPointerUp)
      element.removeEventListener('contextmenu', onContextMenu, true)
      element.style.cursor = ''
    }
  }, [chartReady, pairId, candlesRef, chartRef, primitiveRef, seriesRef])

  useEffect(() => {
    const chart = chartRef.current
    if (!chartReady || !chart) {
      return
    }
    const element = chart.chartElement()
    element.style.cursor = tool ? 'crosshair' : ''
  }, [tool, chartReady, chartRef])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (isTypingTarget(event.target)) {
        return
      }
      if (event.key === 'Escape') {
        if (orderBoxRef.current) {
          setOrderBox(null)
          return
        }
        if (draftRef.current.length > 0) {
          setDraftPoints([])
          return
        }
        if (selectedRef.current) {
          const selected = drawingsRef.current.find((drawing) => drawing.id === selectedRef.current)
          if (selected?.type === 'measure') {
            dropMeasures(null)
          }
          setSelectedId(null)
          return
        }
        setTool(null)
      }
      if ((event.key === 'Delete' || event.key === 'Backspace') && selectedRef.current) {
        event.preventDefault()
        deleteSelected()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  })

  const selected = drawings.find((drawing) => drawing.id === selectedId) ?? null
  const selectedFib = selected?.type === 'fibRetracement' ? selected : null
  const convert = primitiveRef.current?.converter()
  const anchor = selected && convert ? anchorPoints(selected)[0] : null
  const anchorX = anchor ? convert?.timeToX(anchor.time) : null
  const anchorY = anchor ? convert?.priceToY(anchor.price) : null
  const stylePosition =
    anchorX !== null && anchorX !== undefined && anchorY !== null && anchorY !== undefined
      ? { x: Math.max(8, anchorX - 20), y: Math.max(8, anchorY - 48) }
      : null

  return {
    tool,
    setTool,
    selectedId,
    setSelectedId,
    selected,
    selectedFib,
    stylePosition,
    updateSelectedFib,
    updateSelectedStyle,
    deleteSelected,
    clearDrawings,
    selectedCandleFlags,
    clearSelectedCandles,
    replaceSelectedCandles,
    orderBox,
    closeOrderBox: () => setOrderBox(null),
  }
}
