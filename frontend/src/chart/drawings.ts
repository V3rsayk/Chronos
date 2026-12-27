import {
  barToTime,
  barToX,
  formatMomentLabel,
  formatPrice,
  priceToY,
  timeToBar,
  xToBar,
  yToPrice,
} from './projection'
import {
  DEFAULT_FIB_LEVELS,
  DEFAULT_GANN_PRICE_LEVELS,
  DEFAULT_GANN_TIME_LEVELS,
  type AnchorPoint,
  type Candle,
  type ChartMode,
  type ChartViewport,
  type DrawableTool,
  type Drawing,
  type DrawingStyle,
  type LineStyle,
  type PlotGeometry,
} from './types'

export interface DrawingContext {
  candles: readonly Candle[]
  viewport: ChartViewport
  geom: PlotGeometry
  stepMin: number
  decimals: number
  mode: ChartMode
  startEpochMin?: number
}

export interface ScreenPoint {
  x: number
  y: number
}

export interface DrawingHandle {
  id: string
  x: number
  y: number
}

export interface DrawingHit {
  drawingId: string
  part: 'handle' | 'body'
  handleId?: string
}

export interface ComputedFibLevel {
  value: number
  price: number
  color: string
}

export interface ComputedGannGrid {
  priceLines: { value: number; price: number; color: string }[]
  timeLines: { value: number; time: number; color: string }[]
}

export interface PositionMetrics {
  entry: number
  tp: number
  sl: number
  reward: number
  risk: number
  rewardPct: number
  riskPct: number
  rr: number
}

export interface DraftDrawing {
  tool: DrawableTool
  points: AnchorPoint[]
  style: DrawingStyle
}

const HANDLE_HIT_RADIUS = 8
const LINE_HIT_THRESHOLD = 7
const HANDLE_DRAW_RADIUS = 4.5
const MIN_PRICE = 1e-8

export function anchorToScreen(anchor: AnchorPoint, ctx: DrawingContext): ScreenPoint {
  const bar = timeToBar(ctx.candles, anchor.time, ctx.stepMin)
  return {
    x: barToX(bar, ctx.viewport.leftBar, ctx.viewport.rightBar, ctx.geom.plotWidth),
    y: priceToY(
      anchor.price,
      ctx.viewport.priceLow,
      ctx.viewport.priceHigh,
      ctx.geom.priceTop,
      ctx.geom.priceBottom,
      ctx.viewport.scaleMode,
    ),
  }
}

export function screenToAnchor(x: number, y: number, ctx: DrawingContext): AnchorPoint {
  const bar = xToBar(x, ctx.viewport.leftBar, ctx.viewport.rightBar, ctx.geom.plotWidth)
  return {
    time: barToTime(ctx.candles, bar, ctx.stepMin),
    price: yToPrice(
      y,
      ctx.viewport.priceLow,
      ctx.viewport.priceHigh,
      ctx.geom.priceTop,
      ctx.geom.priceBottom,
      ctx.viewport.scaleMode,
    ),
  }
}

export function snapAngle45(origin: ScreenPoint, target: ScreenPoint): ScreenPoint {
  const dx = target.x - origin.x
  const dy = target.y - origin.y
  const dist = Math.hypot(dx, dy)
  if (dist < 1e-6) return target
  const angle = Math.atan2(dy, dx)
  const snapped = Math.round(angle / (Math.PI / 4)) * (Math.PI / 4)
  return {
    x: origin.x + Math.cos(snapped) * dist,
    y: origin.y + Math.sin(snapped) * dist,
  }
}

export function distanceToSegment(
  px: number,
  py: number,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
): number {
  const dx = x2 - x1
  const dy = y2 - y1
  const lenSq = dx * dx + dy * dy
  if (lenSq < 1e-9) return Math.hypot(px - x1, py - y1)
  const t = Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / lenSq))
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy))
}

export function computeArrowhead(
  from: ScreenPoint,
  to: ScreenPoint,
  headLength = 12,
): [ScreenPoint, ScreenPoint] {
  const angle = Math.atan2(to.y - from.y, to.x - from.x)
  const spread = Math.PI / 6
  return [
    {
      x: to.x - headLength * Math.cos(angle - spread),
      y: to.y - headLength * Math.sin(angle - spread),
    },
    {
      x: to.x - headLength * Math.cos(angle + spread),
      y: to.y - headLength * Math.sin(angle + spread),
    },
  ]
}

export function computeFibLevels(
  p0: AnchorPoint,
  p1: AnchorPoint,
  style: DrawingStyle,
): ComputedFibLevel[] {
  const raw = style.levels ?? DEFAULT_FIB_LEVELS
  const base = style.reverse ? p0.price : p1.price
  const delta = style.reverse ? p1.price - p0.price : p0.price - p1.price
  return raw
    .filter((lvl) => lvl.enabled)
    .map((lvl) => ({
      value: lvl.value,
      price: base + delta * lvl.value,
      color: lvl.color,
    }))
    .sort((a, b) => a.value - b.value)
}

export function computeGannGrid(
  p0: AnchorPoint,
  p1: AnchorPoint,
  style: DrawingStyle,
): ComputedGannGrid {
  const rawPrice = style.priceLevels ?? DEFAULT_GANN_PRICE_LEVELS
  const rawTime = style.timeLevels ?? DEFAULT_GANN_TIME_LEVELS
  const lowPrice = Math.min(p0.price, p1.price)
  const highPrice = Math.max(p0.price, p1.price)
  const minTime = Math.min(p0.time, p1.time)
  const maxTime = Math.max(p0.time, p1.time)
  const priceBase = style.reverse ? highPrice : lowPrice
  const priceDelta = style.reverse ? lowPrice - highPrice : highPrice - lowPrice
  const timeDelta = maxTime - minTime

  return {
    priceLines: rawPrice
      .filter((lvl) => lvl.enabled)
      .map((lvl) => ({
        value: lvl.value,
        price: priceBase + priceDelta * lvl.value,
        color: lvl.color,
      }))
      .sort((a, b) => a.value - b.value),
    timeLines: rawTime
      .filter((lvl) => lvl.enabled)
      .map((lvl) => ({
        value: lvl.value,
        time: minTime + timeDelta * lvl.value,
        color: lvl.color,
      }))
      .sort((a, b) => a.value - b.value),
  }
}

export function computePositionMetrics(
  tool: 'long_position' | 'short_position',
  points: readonly AnchorPoint[],
): PositionMetrics {
  const entry = points[0]?.price ?? 0
  const tp = points[1]?.price ?? entry
  const sl = points[2]?.price ?? entry
  const sign = tool === 'long_position' ? 1 : -1
  const reward = sign * (tp - entry)
  const risk = sign * (entry - sl)
  const base = Math.max(1e-9, Math.abs(entry))
  const rewardPct = (reward / base) * 100
  const riskPct = (risk / base) * 100
  const rr = risk > 1e-9 ? reward / risk : 0
  return { entry, tp, sl, reward, risk, rewardPct, riskPct, rr }
}

export function createPositionAnchors(
  tool: 'long_position' | 'short_position',
  entry: AnchorPoint,
  ctx: DrawingContext,
  dragEnd?: AnchorPoint,
): AnchorPoint[] {
  const isLong = tool === 'long_position'
  const sign = isLong ? 1 : -1
  const entryPrice = Math.max(MIN_PRICE, entry.price)
  const safeEntry: AnchorPoint = { time: entry.time, price: entryPrice }
  const entryBar = timeToBar(ctx.candles, safeEntry.time, ctx.stepMin)
  const defaultBars = Math.max(6, Math.round((ctx.viewport.rightBar - ctx.viewport.leftBar) * 0.14))
  const defaultRightTime = barToTime(ctx.candles, entryBar + defaultBars, ctx.stepMin)

  const entryY = priceToY(
    entryPrice,
    ctx.viewport.priceLow,
    ctx.viewport.priceHigh,
    ctx.geom.priceTop,
    ctx.geom.priceBottom,
    ctx.viewport.scaleMode,
  )
  const priceHeight = Math.max(40, ctx.geom.priceBottom - ctx.geom.priceTop)
  const defaultTpPx = priceHeight * 0.14
  const defaultSlPx = priceHeight * 0.07
  const yAt = (y: number) =>
    Math.max(
      MIN_PRICE,
      yToPrice(
        y,
        ctx.viewport.priceLow,
        ctx.viewport.priceHigh,
        ctx.geom.priceTop,
        ctx.geom.priceBottom,
        ctx.viewport.scaleMode,
      ),
    )

  if (dragEnd) {
    const rightTime = dragEnd.time !== safeEntry.time ? dragEnd.time : defaultRightTime
    const dragY = priceToY(
      Math.max(MIN_PRICE, dragEnd.price),
      ctx.viewport.priceLow,
      ctx.viewport.priceHigh,
      ctx.geom.priceTop,
      ctx.geom.priceBottom,
      ctx.viewport.scaleMode,
    )
    const deltaPx = Math.abs(entryY - dragY)
    if (sign * (dragEnd.price - entryPrice) > 0 && deltaPx > 6) {
      const tpPrice = Math.max(MIN_PRICE, dragEnd.price)
      const slY = isLong ? entryY + deltaPx * 0.5 : entryY - deltaPx * 0.5
      return [
        safeEntry,
        { time: rightTime, price: tpPrice },
        { time: rightTime, price: yAt(slY) },
      ]
    }
    const tpY = isLong ? entryY - defaultTpPx : entryY + defaultTpPx
    const slY = isLong ? entryY + defaultSlPx : entryY - defaultSlPx
    return [
      safeEntry,
      { time: rightTime, price: yAt(tpY) },
      { time: rightTime, price: yAt(slY) },
    ]
  }

  const tpY = isLong ? entryY - defaultTpPx : entryY + defaultTpPx
  const slY = isLong ? entryY + defaultSlPx : entryY - defaultSlPx
  return [
    safeEntry,
    { time: defaultRightTime, price: yAt(tpY) },
    { time: defaultRightTime, price: yAt(slY) },
  ]
}

export function canDragDrawing(drawing: Drawing): boolean {
  return !drawing.style.locked && !drawing.style.hidden
}

export function lineEndpoints(
  s0: ScreenPoint,
  s1: ScreenPoint,
  style: DrawingStyle,
  geom: PlotGeometry,
): [ScreenPoint, ScreenPoint] | null {
  const extLeft = style.extendLeft
  const extRight = style.extendRight
  if (!extLeft && !extRight) return [s0, s1]

  const dx = s1.x - s0.x
  const dy = s1.y - s0.y
  if (Math.hypot(dx, dy) < 1e-9) return [s0, s1]

  const pad = 32
  const xMin = -pad
  const xMax = geom.plotWidth + pad
  const yMin = geom.plotTop - pad
  const yMax = geom.plotBottom + pad

  let tMin = extLeft ? -Infinity : 0
  let tMax = extRight ? Infinity : 1

  const clips: readonly [p: number, q: number][] = [
    [-dx, s0.x - xMin],
    [dx, xMax - s0.x],
    [-dy, s0.y - yMin],
    [dy, yMax - s0.y],
  ]

  for (const [p, q] of clips) {
    if (Math.abs(p) < 1e-12) {
      if (q < 0) return null
      continue
    }
    const ratio = q / p
    if (p < 0) tMin = Math.max(tMin, ratio)
    else tMax = Math.min(tMax, ratio)
    if (tMin > tMax) return null
  }

  return [
    { x: s0.x + tMin * dx, y: s0.y + tMin * dy },
    { x: s0.x + tMax * dx, y: s0.y + tMax * dy },
  ]
}

export function getDrawingHandles(drawing: Drawing, ctx: DrawingContext): DrawingHandle[] {
  const pts = drawing.points
  if (pts.length === 0) return []

  switch (drawing.tool) {
    case 'horizontal': {
      const s0 = anchorToScreen(pts[0], ctx)
      return [{ id: 'p0', x: ctx.geom.plotWidth * 0.5, y: s0.y }]
    }
    case 'vertical': {
      const s0 = anchorToScreen(pts[0], ctx)
      return [{ id: 'p0', x: s0.x, y: (ctx.geom.plotTop + ctx.geom.plotBottom) * 0.5 }]
    }
    case 'rectangle': {
      if (pts.length < 2) return []
      const s0 = anchorToScreen(pts[0], ctx)
      const s1 = anchorToScreen(pts[1], ctx)
      const left = Math.min(s0.x, s1.x)
      const right = Math.max(s0.x, s1.x)
      const top = Math.min(s0.y, s1.y)
      const bottom = Math.max(s0.y, s1.y)
      const midX = (left + right) / 2
      const midY = (top + bottom) / 2
      return [
        { id: 'tl', x: left, y: top },
        { id: 't', x: midX, y: top },
        { id: 'tr', x: right, y: top },
        { id: 'r', x: right, y: midY },
        { id: 'br', x: right, y: bottom },
        { id: 'b', x: midX, y: bottom },
        { id: 'bl', x: left, y: bottom },
        { id: 'l', x: left, y: midY },
      ]
    }
    case 'long_position':
    case 'short_position': {
      if (pts.length < 3) return []
      const sEntry = anchorToScreen(pts[0], ctx)
      const sTp = anchorToScreen(pts[1], ctx)
      const sSl = anchorToScreen(pts[2], ctx)
      const midX = (sEntry.x + sTp.x) / 2
      return [
        { id: 'entry', x: sEntry.x, y: sEntry.y },
        { id: 'tp', x: midX, y: sTp.y },
        { id: 'sl', x: midX, y: sSl.y },
        { id: 'width', x: sTp.x, y: sEntry.y },
      ]
    }
    case 'path':
      return pts.map((pt, index) => {
        const s = anchorToScreen(pt, ctx)
        return { id: `v${index}`, x: s.x, y: s.y }
      })
    case 'trend':
    case 'ray':
    case 'extended':
    case 'fibonacci':
    case 'gann_box':
      return pts.slice(0, 2).map((pt, index) => {
        const s = anchorToScreen(pt, ctx)
        return { id: `p${index}`, x: s.x, y: s.y }
      })
  }
}

function hitDrawingBody(drawing: Drawing, x: number, y: number, ctx: DrawingContext): boolean {
  const pts = drawing.points
  if (pts.length === 0) return false

  switch (drawing.tool) {
    case 'horizontal': {
      const s0 = anchorToScreen(pts[0], ctx)
      return Math.abs(y - s0.y) <= LINE_HIT_THRESHOLD
    }
    case 'vertical': {
      const s0 = anchorToScreen(pts[0], ctx)
      return Math.abs(x - s0.x) <= LINE_HIT_THRESHOLD
    }
    case 'trend':
    case 'ray':
    case 'extended': {
      if (pts.length < 2) return false
      const clipped = lineEndpoints(
        anchorToScreen(pts[0], ctx),
        anchorToScreen(pts[1], ctx),
        drawing.style,
        ctx.geom,
      )
      if (!clipped) return false
      const [start, end] = clipped
      return distanceToSegment(x, y, start.x, start.y, end.x, end.y) <= LINE_HIT_THRESHOLD
    }
    case 'rectangle': {
      if (pts.length < 2) return false
      const s0 = anchorToScreen(pts[0], ctx)
      const s1 = anchorToScreen(pts[1], ctx)
      const left = drawing.style.extendLeft ? 0 : Math.min(s0.x, s1.x)
      const right = drawing.style.extendRight ? ctx.geom.plotWidth : Math.max(s0.x, s1.x)
      const top = Math.min(s0.y, s1.y)
      const bottom = Math.max(s0.y, s1.y)
      return (
        x >= left - LINE_HIT_THRESHOLD &&
        x <= right + LINE_HIT_THRESHOLD &&
        y >= top - LINE_HIT_THRESHOLD &&
        y <= bottom + LINE_HIT_THRESHOLD
      )
    }
    case 'long_position':
    case 'short_position': {
      if (pts.length < 3) return false
      const sEntry = anchorToScreen(pts[0], ctx)
      const sTp = anchorToScreen(pts[1], ctx)
      const sSl = anchorToScreen(pts[2], ctx)
      const left = Math.min(sEntry.x, sTp.x)
      const right = Math.max(sEntry.x, sTp.x)
      const top = Math.min(sEntry.y, sTp.y, sSl.y)
      const bottom = Math.max(sEntry.y, sTp.y, sSl.y)
      return (
        x >= left - LINE_HIT_THRESHOLD &&
        x <= right + LINE_HIT_THRESHOLD &&
        y >= top - LINE_HIT_THRESHOLD &&
        y <= bottom + LINE_HIT_THRESHOLD
      )
    }
    case 'fibonacci': {
      if (pts.length < 2) return false
      const s0 = anchorToScreen(pts[0], ctx)
      const s1 = anchorToScreen(pts[1], ctx)
      if (distanceToSegment(x, y, s0.x, s0.y, s1.x, s1.y) <= LINE_HIT_THRESHOLD) return true
      const left = drawing.style.extendLeft ? 0 : Math.min(s0.x, s1.x)
      const right = drawing.style.extendRight ? ctx.geom.plotWidth : Math.max(s0.x, s1.x)
      if (x < left - LINE_HIT_THRESHOLD || x > right + LINE_HIT_THRESHOLD) return false
      const levels = computeFibLevels(pts[0], pts[1], drawing.style)
      return levels.some((lvl) => {
        const ly = priceToY(
          lvl.price,
          ctx.viewport.priceLow,
          ctx.viewport.priceHigh,
          ctx.geom.priceTop,
          ctx.geom.priceBottom,
          ctx.viewport.scaleMode,
        )
        return Math.abs(y - ly) <= LINE_HIT_THRESHOLD
      })
    }
    case 'gann_box': {
      if (pts.length < 2) return false
      const s0 = anchorToScreen(pts[0], ctx)
      const s1 = anchorToScreen(pts[1], ctx)
      const left = Math.min(s0.x, s1.x)
      const right = Math.max(s0.x, s1.x)
      const top = Math.min(s0.y, s1.y)
      const bottom = Math.max(s0.y, s1.y)
      return (
        x >= left - LINE_HIT_THRESHOLD &&
        x <= right + LINE_HIT_THRESHOLD &&
        y >= top - LINE_HIT_THRESHOLD &&
        y <= bottom + LINE_HIT_THRESHOLD
      )
    }
    case 'path': {
      if (pts.length < 2) return false
      for (let i = 0; i < pts.length - 1; i++) {
        const a = anchorToScreen(pts[i], ctx)
        const b = anchorToScreen(pts[i + 1], ctx)
        if (distanceToSegment(x, y, a.x, a.y, b.x, b.y) <= LINE_HIT_THRESHOLD) return true
      }
      return false
    }
  }
}

export function hitTestDrawings(
  drawings: readonly Drawing[],
  x: number,
  y: number,
  ctx: DrawingContext,
  selectedId: string | null,
): DrawingHit | null {
  const ordered = [...drawings].filter((d) => !d.style.hidden).reverse()
  if (selectedId) {
    const idx = ordered.findIndex((d) => d.id === selectedId)
    if (idx > 0) {
      const [selected] = ordered.splice(idx, 1)
      ordered.unshift(selected)
    }
  }

  for (const drawing of ordered) {
    if (!canDragDrawing(drawing)) continue
    for (const handle of getDrawingHandles(drawing, ctx)) {
      if (Math.hypot(x - handle.x, y - handle.y) <= HANDLE_HIT_RADIUS) {
        return { drawingId: drawing.id, part: 'handle', handleId: handle.id }
      }
    }
  }

  for (const drawing of ordered) {
    if (hitDrawingBody(drawing, x, y, ctx)) {
      return { drawingId: drawing.id, part: 'body' }
    }
  }

  return null
}

export function applyHandleDrag(
  drawing: Drawing,
  handleId: string,
  targetAnchor: AnchorPoint,
  ctx: DrawingContext,
  shiftKey = false,
): AnchorPoint[] {
  const pts = drawing.points.map((pt) => ({ ...pt }))

  switch (drawing.tool) {
    case 'horizontal':
      return [{ time: pts[0]?.time ?? targetAnchor.time, price: targetAnchor.price }]
    case 'vertical':
      return [{ time: targetAnchor.time, price: pts[0]?.price ?? targetAnchor.price }]
    case 'trend':
    case 'ray':
    case 'extended': {
      if (pts.length < 2) return pts
      const idx = handleId === 'p0' ? 0 : 1
      const otherIdx = idx === 0 ? 1 : 0
      let nextAnchor = targetAnchor
      if (shiftKey) {
        const originScreen = anchorToScreen(pts[otherIdx], ctx)
        const targetScreen = anchorToScreen(targetAnchor, ctx)
        const locked = snapAngle45(originScreen, targetScreen)
        nextAnchor = screenToAnchor(locked.x, locked.y, ctx)
      }
      pts[idx] = nextAnchor
      return pts
    }
    case 'rectangle': {
      if (pts.length < 2) return pts
      let minTime = Math.min(pts[0].time, pts[1].time)
      let maxTime = Math.max(pts[0].time, pts[1].time)
      let highPrice = Math.max(pts[0].price, pts[1].price)
      let lowPrice = Math.min(pts[0].price, pts[1].price)

      if (handleId === 'tl' || handleId === 'bl' || handleId === 'l') minTime = targetAnchor.time
      if (handleId === 'tr' || handleId === 'br' || handleId === 'r') maxTime = targetAnchor.time
      if (handleId === 'tl' || handleId === 'tr' || handleId === 't') highPrice = targetAnchor.price
      if (handleId === 'bl' || handleId === 'br' || handleId === 'b') lowPrice = targetAnchor.price

      return [
        { time: minTime, price: highPrice },
        { time: maxTime, price: lowPrice },
      ]
    }
    case 'long_position':
    case 'short_position': {
      if (pts.length < 3) return pts
      const isLong = drawing.tool === 'long_position'
      const [entry, tp, sl] = pts
      if (handleId === 'tp') {
        const clamped = isLong
          ? Math.max(MIN_PRICE, Math.max(entry.price, targetAnchor.price))
          : Math.max(MIN_PRICE, Math.min(entry.price, targetAnchor.price))
        return [entry, { time: tp.time, price: clamped }, sl]
      }
      if (handleId === 'sl') {
        const clamped = isLong
          ? Math.max(MIN_PRICE, Math.min(entry.price, targetAnchor.price))
          : Math.max(MIN_PRICE, Math.max(entry.price, targetAnchor.price))
        return [entry, tp, { time: sl.time, price: clamped }]
      }
      if (handleId === 'width') {
        return [
          entry,
          { time: targetAnchor.time, price: tp.price },
          { time: targetAnchor.time, price: sl.price },
        ]
      }
      const lo = Math.max(MIN_PRICE, Math.min(tp.price, sl.price))
      const hi = Math.max(lo, Math.max(tp.price, sl.price))
      const clampedEntry = Math.min(hi, Math.max(lo, targetAnchor.price))
      return [{ time: targetAnchor.time, price: clampedEntry }, tp, sl]
    }
    case 'path': {
      const idx = Number(handleId.slice(1))
      if (Number.isInteger(idx) && idx >= 0 && idx < pts.length) {
        pts[idx] = targetAnchor
      }
      return pts
    }
    case 'fibonacci':
    case 'gann_box': {
      if (pts.length < 2) return pts
      const idx = handleId === 'p0' ? 0 : 1
      pts[idx] = targetAnchor
      return pts
    }
  }
}

export function translateDrawing(
  drawing: Drawing,
  deltaBars: number,
  deltaScreenY: number,
  ctx: DrawingContext,
): AnchorPoint[] {
  return drawing.points.map((pt) => {
    const nextBar = timeToBar(ctx.candles, pt.time, ctx.stepMin) + deltaBars
    const nextTime =
      drawing.tool === 'horizontal' ? pt.time : barToTime(ctx.candles, nextBar, ctx.stepMin)
    if (drawing.tool === 'vertical') return { time: nextTime, price: pt.price }
    const currentY = priceToY(
      pt.price,
      ctx.viewport.priceLow,
      ctx.viewport.priceHigh,
      ctx.geom.priceTop,
      ctx.geom.priceBottom,
      ctx.viewport.scaleMode,
    )
    const nextPrice = yToPrice(
      currentY + deltaScreenY,
      ctx.viewport.priceLow,
      ctx.viewport.priceHigh,
      ctx.geom.priceTop,
      ctx.geom.priceBottom,
      ctx.viewport.scaleMode,
    )
    return { time: nextTime, price: nextPrice }
  })
}

function applyLineDash(canvasCtx: CanvasRenderingContext2D, lineStyle: LineStyle): void {
  if (lineStyle === 'dashed') canvasCtx.setLineDash([7, 5])
  else if (lineStyle === 'dotted') canvasCtx.setLineDash([2, 4])
  else canvasCtx.setLineDash([])
}

function drawPill(
  canvasCtx: CanvasRenderingContext2D,
  text: string,
  x: number,
  y: number,
  bg: string,
  fg: string,
  align: 'left' | 'center' | 'right' = 'left',
): void {
  canvasCtx.save()
  canvasCtx.font = '500 11px "Jost Variable", sans-serif'
  const textW = canvasCtx.measureText(text).width
  const padX = 6
  const w = textW + padX * 2
  const h = 18
  const left = align === 'center' ? x - w / 2 : align === 'right' ? x - w : x
  const top = y - h / 2
  canvasCtx.fillStyle = bg
  canvasCtx.beginPath()
  canvasCtx.roundRect(left, top, w, h, 4)
  canvasCtx.fill()
  canvasCtx.fillStyle = fg
  canvasCtx.textAlign = 'left'
  canvasCtx.textBaseline = 'middle'
  canvasCtx.fillText(text, left + padX, y + 0.5)
  canvasCtx.restore()
}

function paintLineShape(
  canvasCtx: CanvasRenderingContext2D,
  pts: readonly AnchorPoint[],
  style: DrawingStyle,
  ctx: DrawingContext,
): void {
  if (pts.length < 2) return
  const s0 = anchorToScreen(pts[0], ctx)
  const s1 = anchorToScreen(pts[1], ctx)
  const clipped = lineEndpoints(s0, s1, style, ctx.geom)
  if (!clipped) return
  const [start, end] = clipped

  canvasCtx.save()
  canvasCtx.strokeStyle = style.strokeColor
  canvasCtx.lineWidth = style.strokeWidth
  applyLineDash(canvasCtx, style.lineStyle)
  canvasCtx.beginPath()
  canvasCtx.moveTo(start.x, start.y)
  canvasCtx.lineTo(end.x, end.y)
  canvasCtx.stroke()
  canvasCtx.restore()

  if (style.label || style.showLabels) {
    const pct = pts[0].price > 0 ? ((pts[1].price - pts[0].price) / pts[0].price) * 100 : 0
    const deltaSign = pct >= 0 ? '+' : ''
    const labelText = style.label || `${deltaSign}${pct.toFixed(2)}%`
    drawPill(
      canvasCtx,
      labelText,
      (s0.x + s1.x) / 2,
      (s0.y + s1.y) / 2 - 14,
      'rgba(10, 42, 51, 0.88)',
      style.strokeColor,
      'center',
    )
  }
}

function paintRectangleShape(
  canvasCtx: CanvasRenderingContext2D,
  pts: readonly AnchorPoint[],
  style: DrawingStyle,
  ctx: DrawingContext,
): void {
  if (pts.length < 2) return
  const s0 = anchorToScreen(pts[0], ctx)
  const s1 = anchorToScreen(pts[1], ctx)
  const left = style.extendLeft ? 0 : Math.min(s0.x, s1.x)
  const right = style.extendRight ? ctx.geom.plotWidth : Math.max(s0.x, s1.x)
  const top = Math.min(s0.y, s1.y)
  const bottom = Math.max(s0.y, s1.y)
  const width = right - left
  const height = bottom - top

  canvasCtx.save()
  canvasCtx.fillStyle = style.fillColor
  canvasCtx.globalAlpha = style.fillOpacity
  canvasCtx.fillRect(left, top, width, height)
  canvasCtx.globalAlpha = 1

  canvasCtx.strokeStyle = style.strokeColor
  canvasCtx.lineWidth = style.strokeWidth
  applyLineDash(canvasCtx, style.lineStyle)
  canvasCtx.strokeRect(left, top, width, height)

  if (style.showMidline) {
    const midY = (top + bottom) / 2
    canvasCtx.setLineDash([4, 4])
    canvasCtx.lineWidth = 1
    canvasCtx.beginPath()
    canvasCtx.moveTo(left, midY)
    canvasCtx.lineTo(right, midY)
    canvasCtx.stroke()
  }
  canvasCtx.restore()

  if (style.label) {
    drawPill(
      canvasCtx,
      style.label,
      left + 8,
      top + 14,
      'rgba(6, 31, 39, 0.82)',
      '#e9f3dc',
      'left',
    )
  }
}

function paintPositionShape(
  canvasCtx: CanvasRenderingContext2D,
  tool: 'long_position' | 'short_position',
  pts: readonly AnchorPoint[],
  style: DrawingStyle,
  ctx: DrawingContext,
): void {
  if (pts.length < 3) return
  const sEntry = anchorToScreen(pts[0], ctx)
  const sTp = anchorToScreen(pts[1], ctx)
  const sSl = anchorToScreen(pts[2], ctx)
  const left = Math.min(sEntry.x, sTp.x)
  const right = Math.max(sEntry.x, sTp.x)
  const width = Math.max(24, right - left)
  const metrics = computePositionMetrics(tool, pts)

  const paintZone = (yA: number, yB: number, color: string, opacity: number) => {
    const top = Math.min(yA, yB)
    const h = Math.abs(yB - yA)
    canvasCtx.save()
    canvasCtx.fillStyle = color
    canvasCtx.globalAlpha = opacity
    canvasCtx.fillRect(left, top, width, h)
    canvasCtx.globalAlpha = 0.85
    canvasCtx.strokeStyle = color
    canvasCtx.lineWidth = 1.2
    canvasCtx.strokeRect(left, top, width, h)
    canvasCtx.restore()
  }

  paintZone(sEntry.y, sTp.y, style.profitColor, style.profitOpacity)
  paintZone(sEntry.y, sSl.y, style.stopColor, style.stopOpacity)

  canvasCtx.save()
  canvasCtx.strokeStyle = style.strokeColor
  canvasCtx.lineWidth = style.strokeWidth
  canvasCtx.beginPath()
  canvasCtx.moveTo(left, sEntry.y)
  canvasCtx.lineTo(left + width, sEntry.y)
  canvasCtx.stroke()
  canvasCtx.restore()

  if (style.showLabels) {
    const centerX = left + width / 2
    const priceSuffix = (p: number) => (style.showPrices ? ` (${formatPrice(p, ctx.decimals)})` : '')
    drawPill(
      canvasCtx,
      `Target +${Math.abs(metrics.rewardPct).toFixed(2)}%${priceSuffix(metrics.tp)}`,
      centerX,
      sTp.y + (sTp.y < sEntry.y ? -12 : 12),
      'rgba(6, 31, 39, 0.9)',
      style.profitColor,
      'center',
    )
    drawPill(
      canvasCtx,
      `Stop -${Math.abs(metrics.riskPct).toFixed(2)}%${priceSuffix(metrics.sl)}`,
      centerX,
      sSl.y + (sSl.y > sEntry.y ? 12 : -12),
      'rgba(6, 31, 39, 0.9)',
      style.stopColor,
      'center',
    )
    drawPill(
      canvasCtx,
      `${tool === 'long_position' ? 'LONG' : 'SHORT'} · R:R ${metrics.rr.toFixed(2)}`,
      centerX,
      sEntry.y,
      'rgba(18, 54, 63, 0.94)',
      '#e9f3dc',
      'center',
    )
  }
}

function paintFibonacciShape(
  canvasCtx: CanvasRenderingContext2D,
  pts: readonly AnchorPoint[],
  style: DrawingStyle,
  ctx: DrawingContext,
): void {
  if (pts.length < 2) return
  const s0 = anchorToScreen(pts[0], ctx)
  const s1 = anchorToScreen(pts[1], ctx)
  const left = style.extendLeft ? 0 : Math.min(s0.x, s1.x)
  const right = style.extendRight ? ctx.geom.plotWidth : Math.max(s0.x, s1.x)
  const levels = computeFibLevels(pts[0], pts[1], style)

  canvasCtx.save()
  canvasCtx.strokeStyle = style.strokeColor
  canvasCtx.lineWidth = 1
  canvasCtx.setLineDash([4, 4])
  canvasCtx.beginPath()
  canvasCtx.moveTo(s0.x, s0.y)
  canvasCtx.lineTo(s1.x, s1.y)
  canvasCtx.stroke()
  canvasCtx.setLineDash([])

  const ys = levels.map((lvl) =>
    priceToY(
      lvl.price,
      ctx.viewport.priceLow,
      ctx.viewport.priceHigh,
      ctx.geom.priceTop,
      ctx.geom.priceBottom,
      ctx.viewport.scaleMode,
    ),
  )

  for (let i = 0; i < levels.length - 1; i++) {
    const top = Math.min(ys[i], ys[i + 1])
    const height = Math.abs(ys[i + 1] - ys[i])
    canvasCtx.fillStyle = levels[i + 1].color
    canvasCtx.globalAlpha = style.fillOpacity
    canvasCtx.fillRect(left, top, right - left, height)
  }
  canvasCtx.globalAlpha = 1

  canvasCtx.font = '500 11px "Jost Variable", sans-serif'
  canvasCtx.textBaseline = 'bottom'
  canvasCtx.textAlign = 'left'
  for (let i = 0; i < levels.length; i++) {
    const lvl = levels[i]
    const y = ys[i]
    canvasCtx.strokeStyle = lvl.color
    canvasCtx.lineWidth = style.strokeWidth
    applyLineDash(canvasCtx, style.lineStyle)
    canvasCtx.beginPath()
    canvasCtx.moveTo(left, y)
    canvasCtx.lineTo(right, y)
    canvasCtx.stroke()

    if (style.showLabels) {
      const priceText = style.showPrices ? ` (${formatPrice(lvl.price, ctx.decimals)})` : ''
      canvasCtx.fillStyle = lvl.color
      canvasCtx.fillText(`${lvl.value}${priceText}`, left + 6, y - 3)
    }
  }
  canvasCtx.restore()
}

function paintGannBoxShape(
  canvasCtx: CanvasRenderingContext2D,
  pts: readonly AnchorPoint[],
  style: DrawingStyle,
  ctx: DrawingContext,
): void {
  if (pts.length < 2) return
  const s0 = anchorToScreen(pts[0], ctx)
  const s1 = anchorToScreen(pts[1], ctx)
  const left = Math.min(s0.x, s1.x)
  const right = Math.max(s0.x, s1.x)
  const top = Math.min(s0.y, s1.y)
  const bottom = Math.max(s0.y, s1.y)
  const grid = computeGannGrid(pts[0], pts[1], style)

  canvasCtx.save()
  canvasCtx.fillStyle = style.fillColor
  canvasCtx.globalAlpha = style.fillOpacity
  canvasCtx.fillRect(left, top, right - left, bottom - top)
  canvasCtx.globalAlpha = 1

  canvasCtx.font = '500 10px "Jost Variable", sans-serif'
  for (const line of grid.priceLines) {
    const y = priceToY(
      line.price,
      ctx.viewport.priceLow,
      ctx.viewport.priceHigh,
      ctx.geom.priceTop,
      ctx.geom.priceBottom,
      ctx.viewport.scaleMode,
    )
    canvasCtx.strokeStyle = line.color
    canvasCtx.lineWidth = line.value === 0 || line.value === 1 ? style.strokeWidth : 1
    applyLineDash(canvasCtx, style.lineStyle)
    canvasCtx.beginPath()
    canvasCtx.moveTo(left, y)
    canvasCtx.lineTo(right, y)
    canvasCtx.stroke()
    if (style.showLabels) {
      const pText = style.showPrices ? ` · ${formatPrice(line.price, ctx.decimals)}` : ''
      canvasCtx.fillStyle = line.color
      canvasCtx.textAlign = 'right'
      canvasCtx.textBaseline = 'bottom'
      canvasCtx.fillText(`${line.value}${pText}`, right - 4, y - 2)
    }
  }

  for (const line of grid.timeLines) {
    const bar = timeToBar(ctx.candles, line.time, ctx.stepMin)
    const x = barToX(bar, ctx.viewport.leftBar, ctx.viewport.rightBar, ctx.geom.plotWidth)
    canvasCtx.strokeStyle = line.color
    canvasCtx.lineWidth = line.value === 0 || line.value === 1 ? style.strokeWidth : 1
    applyLineDash(canvasCtx, style.lineStyle)
    canvasCtx.beginPath()
    canvasCtx.moveTo(x, top)
    canvasCtx.lineTo(x, bottom)
    canvasCtx.stroke()
    if (style.showLabels) {
      canvasCtx.fillStyle = line.color
      canvasCtx.textAlign = 'center'
      canvasCtx.textBaseline = 'top'
      canvasCtx.fillText(String(line.value), x, bottom + 3)
    }
  }

  if (style.showDiagonals) {
    canvasCtx.strokeStyle = style.strokeColor
    canvasCtx.lineWidth = 1
    canvasCtx.setLineDash([4, 4])
    canvasCtx.globalAlpha = 0.75
    const midX = (left + right) / 2
    const midY = (top + bottom) / 2
    const pairs: [ScreenPoint, ScreenPoint][] = [
      [{ x: left, y: top }, { x: right, y: bottom }],
      [{ x: left, y: bottom }, { x: right, y: top }],
      [{ x: left, y: bottom }, { x: midX, y: top }],
      [{ x: left, y: bottom }, { x: right, y: midY }],
      [{ x: left, y: top }, { x: midX, y: bottom }],
      [{ x: left, y: top }, { x: right, y: midY }],
    ]
    for (const [a, b] of pairs) {
      canvasCtx.beginPath()
      canvasCtx.moveTo(a.x, a.y)
      canvasCtx.lineTo(b.x, b.y)
      canvasCtx.stroke()
    }
  }
  canvasCtx.restore()
}

function paintPathShape(
  canvasCtx: CanvasRenderingContext2D,
  pts: readonly AnchorPoint[],
  style: DrawingStyle,
  ctx: DrawingContext,
): void {
  if (pts.length < 2) return
  const screenPts = pts.map((pt) => anchorToScreen(pt, ctx))

  canvasCtx.save()
  canvasCtx.strokeStyle = style.strokeColor
  canvasCtx.lineWidth = style.strokeWidth
  canvasCtx.lineJoin = 'round'
  canvasCtx.lineCap = 'round'
  applyLineDash(canvasCtx, style.lineStyle)
  canvasCtx.beginPath()
  canvasCtx.moveTo(screenPts[0].x, screenPts[0].y)
  for (let i = 1; i < screenPts.length; i++) {
    canvasCtx.lineTo(screenPts[i].x, screenPts[i].y)
  }
  canvasCtx.stroke()

  if (style.endArrow) {
    const from = screenPts[screenPts.length - 2]
    const to = screenPts[screenPts.length - 1]
    const [wingA, wingB] = computeArrowhead(from, to, 11 + style.strokeWidth)
    canvasCtx.setLineDash([])
    canvasCtx.fillStyle = style.strokeColor
    canvasCtx.beginPath()
    canvasCtx.moveTo(to.x, to.y)
    canvasCtx.lineTo(wingA.x, wingA.y)
    canvasCtx.lineTo(wingB.x, wingB.y)
    canvasCtx.closePath()
    canvasCtx.fill()
  }
  canvasCtx.restore()
}

function paintSingleDrawing(
  canvasCtx: CanvasRenderingContext2D,
  tool: DrawableTool,
  pts: readonly AnchorPoint[],
  style: DrawingStyle,
  ctx: DrawingContext,
): void {
  if (pts.length === 0) return
  switch (tool) {
    case 'horizontal': {
      const s0 = anchorToScreen(pts[0], ctx)
      canvasCtx.save()
      canvasCtx.strokeStyle = style.strokeColor
      canvasCtx.lineWidth = style.strokeWidth
      applyLineDash(canvasCtx, style.lineStyle)
      canvasCtx.beginPath()
      canvasCtx.moveTo(0, s0.y)
      canvasCtx.lineTo(ctx.geom.plotWidth, s0.y)
      canvasCtx.stroke()
      canvasCtx.restore()
      if (style.label) {
        drawPill(canvasCtx, style.label, 12, s0.y - 12, 'rgba(6, 31, 39, 0.85)', style.strokeColor)
      }
      return
    }
    case 'vertical': {
      const s0 = anchorToScreen(pts[0], ctx)
      canvasCtx.save()
      canvasCtx.strokeStyle = style.strokeColor
      canvasCtx.lineWidth = style.strokeWidth
      applyLineDash(canvasCtx, style.lineStyle)
      canvasCtx.beginPath()
      canvasCtx.moveTo(s0.x, ctx.geom.plotTop)
      canvasCtx.lineTo(s0.x, ctx.geom.plotBottom)
      canvasCtx.stroke()
      canvasCtx.restore()
      if (style.label) {
        drawPill(
          canvasCtx,
          style.label,
          s0.x + 8,
          ctx.geom.plotTop + 16,
          'rgba(6, 31, 39, 0.85)',
          style.strokeColor,
        )
      }
      return
    }
    case 'trend':
    case 'ray':
    case 'extended':
      paintLineShape(canvasCtx, pts, style, ctx)
      return
    case 'rectangle':
      paintRectangleShape(canvasCtx, pts, style, ctx)
      return
    case 'long_position':
    case 'short_position':
      paintPositionShape(canvasCtx, tool, pts, style, ctx)
      return
    case 'fibonacci':
      paintFibonacciShape(canvasCtx, pts, style, ctx)
      return
    case 'gann_box':
      paintGannBoxShape(canvasCtx, pts, style, ctx)
      return
    case 'path':
      paintPathShape(canvasCtx, pts, style, ctx)
      return
  }
}

function paintHandles(
  canvasCtx: CanvasRenderingContext2D,
  handles: readonly DrawingHandle[],
  color: string,
  locked: boolean,
): void {
  canvasCtx.save()
  for (const h of handles) {
    canvasCtx.beginPath()
    canvasCtx.arc(h.x, h.y, HANDLE_DRAW_RADIUS, 0, Math.PI * 2)
    canvasCtx.fillStyle = locked ? '#7b9ea5' : '#061f27'
    canvasCtx.fill()
    canvasCtx.lineWidth = 2
    canvasCtx.strokeStyle = locked ? '#a9c3c5' : color
    canvasCtx.stroke()
  }
  canvasCtx.restore()
}

export function renderDrawings(
  canvasCtx: CanvasRenderingContext2D,
  drawings: readonly Drawing[],
  ctx: DrawingContext,
  selectedId: string | null,
  draft?: DraftDrawing | null,
): void {
  for (const drawing of drawings) {
    if (drawing.style.hidden) continue
    paintSingleDrawing(canvasCtx, drawing.tool, drawing.points, drawing.style, ctx)
    if (drawing.id === selectedId) {
      paintHandles(
        canvasCtx,
        getDrawingHandles(drawing, ctx),
        drawing.style.strokeColor,
        Boolean(drawing.style.locked),
      )
    }
  }

  if (draft && draft.points.length > 0) {
    paintSingleDrawing(canvasCtx, draft.tool, draft.points, draft.style, ctx)
    const draftHandles = draft.points.map((pt, i) => {
      const s = anchorToScreen(pt, ctx)
      return { id: `d${i}`, x: s.x, y: s.y }
    })
    paintHandles(canvasCtx, draftHandles, draft.style.strokeColor, false)
  }
}

export function renderDrawingAxisBadges(
  canvasCtx: CanvasRenderingContext2D,
  drawings: readonly Drawing[],
  ctx: DrawingContext,
): void {
  const isAbsoluteUtc = ctx.mode === 'replay' || ctx.startEpochMin !== undefined
  const epochOffset = ctx.startEpochMin ?? 0
  const tf =
    ctx.stepMin >= 1440 ? '1d' : ctx.stepMin >= 60 ? '1h' : ctx.stepMin >= 30 ? '30m' : '5m'

  for (const drawing of drawings) {
    if (drawing.style.hidden || drawing.points.length === 0) continue
    if (drawing.tool === 'horizontal' && drawing.style.showPrices) {
      const s0 = anchorToScreen(drawing.points[0], ctx)
      if (s0.y < ctx.geom.plotTop || s0.y > ctx.geom.plotBottom) continue
      const label = formatPrice(drawing.points[0].price, ctx.decimals)
      drawPill(
        canvasCtx,
        label,
        ctx.geom.plotWidth + 4,
        s0.y,
        drawing.style.strokeColor,
        '#061f27',
        'left',
      )
    } else if (drawing.tool === 'vertical' && drawing.style.showLabels) {
      const s0 = anchorToScreen(drawing.points[0], ctx)
      if (s0.x < 0 || s0.x > ctx.geom.plotWidth) continue
      const t = drawing.points[0].time + (isAbsoluteUtc ? epochOffset : 0)
      const label = formatMomentLabel(t, tf, isAbsoluteUtc)
      canvasCtx.save()
      canvasCtx.font = '500 11px "Jost Variable", sans-serif'
      const halfW = (canvasCtx.measureText(label).width + 12) / 2
      canvasCtx.restore()
      const clampedX = Math.max(halfW, Math.min(ctx.geom.plotWidth - halfW, s0.x))
      drawPill(
        canvasCtx,
        label,
        clampedX,
        ctx.geom.plotBottom + ctx.geom.axisHeight / 2,
        drawing.style.strokeColor,
        '#061f27',
        'center',
      )
    }
  }
}

const cloneDrawings = (items: readonly Drawing[]): Drawing[] =>
  items.map((d) => ({
    ...d,
    points: d.points.map((pt) => ({ ...pt })),
    style: {
      ...d.style,
      levels: d.style.levels?.map((lvl) => ({ ...lvl })),
      priceLevels: d.style.priceLevels?.map((lvl) => ({ ...lvl })),
      timeLevels: d.style.timeLevels?.map((lvl) => ({ ...lvl })),
    },
  }))

export class DrawingHistory {
  private readonly maxSize: number
  private stack: Drawing[][] = []
  private index = -1

  constructor(initial?: readonly Drawing[], maxSize = 100) {
    this.maxSize = Math.max(2, maxSize)
    if (initial) this.push(initial)
  }

  get canUndo(): boolean {
    return this.index > 0
  }

  get canRedo(): boolean {
    return this.index >= 0 && this.index < this.stack.length - 1
  }

  get current(): Drawing[] | null {
    if (this.index < 0 || this.index >= this.stack.length) return null
    return cloneDrawings(this.stack[this.index])
  }

  push(snapshot: readonly Drawing[]): void {
    if (this.index < this.stack.length - 1) {
      this.stack = this.stack.slice(0, this.index + 1)
    }
    this.stack.push(cloneDrawings(snapshot))
    if (this.stack.length > this.maxSize) {
      this.stack.shift()
    }
    this.index = this.stack.length - 1
  }

  undo(): Drawing[] | null {
    if (!this.canUndo) return null
    this.index -= 1
    return cloneDrawings(this.stack[this.index])
  }

  redo(): Drawing[] | null {
    if (!this.canRedo) return null
    this.index += 1
    return cloneDrawings(this.stack[this.index])
  }

  clear(): void {
    this.stack = []
    this.index = -1
  }

  remapIds(idMap: ReadonlyMap<string, string>): void {
    if (idMap.size === 0) return
    this.stack = this.stack.map((snap) =>
      snap.map((item) => {
        const nextId = idMap.get(item.id)
        return nextId ? { ...item, id: nextId } : item
      }),
    )
  }

  prependBaseline(items: readonly Drawing[]): void {
    if (items.length === 0) return
    if (this.stack.length === 0) {
      this.push(items)
      return
    }
    this.stack = this.stack.map((snap) => {
      const existingIds = new Set(snap.map((d) => d.id))
      const toPrepend = cloneDrawings(items.filter((d) => !existingIds.has(d.id)))
      return toPrepend.length > 0 ? [...toPrepend, ...snap] : snap
    })
  }
}
