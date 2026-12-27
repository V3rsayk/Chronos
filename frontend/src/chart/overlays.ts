import { formatPrice, priceToY } from './projection'
import type {
  Candle,
  ChartOrder,
  ChartPosition,
  ChartViewport,
  PlotGeometry,
} from './types'

export type OverlayHitKind =
  | 'position_entry'
  | 'position_tp'
  | 'position_sl'
  | 'position_close'
  | 'order_entry'
  | 'order_tp'
  | 'order_sl'
  | 'order_cancel'

export type OverlayDragKind =
  | 'position_tp'
  | 'position_sl'
  | 'order_entry'
  | 'order_tp'
  | 'order_sl'

export interface OverlayHit {
  kind: OverlayHitKind
  id: string
  price: number
}

export interface OverlayDragPreview {
  kind: OverlayDragKind
  id: string
  price: number
}

export interface Rect {
  x: number
  y: number
  w: number
  h: number
}

export interface ProjectedPnl {
  pnl: number
  roePct: number
}

export interface OverlayLineItem {
  id: string
  kind: 'entry' | 'liq' | OverlayDragKind
  price: number
  y: number
  color: string
  dashed: boolean
  dotted?: boolean
  label: string
  draggable: boolean
  isDragging: boolean
  pillRect: Rect
  closeKind?: 'position_close' | 'order_cancel'
  closeRect?: Rect
}

export interface OverlayClampContext {
  positions: readonly ChartPosition[]
  orders: readonly ChartOrder[]
  decimals: number
  candles: readonly Candle[]
}

export function positionExitPreview(
  id: string, price: number, scene: OverlayClampContext,
): OverlayDragPreview | null {
  const position = scene.positions.find((item) => item.id === id)
  if (!position || !Number.isFinite(price)) return null
  const mark = scene.candles.at(-1)?.[4] ?? position.entryPrice
  if (price === mark) return null
  const kind = (price > mark) === (position.side === 'long') ? 'position_tp' : 'position_sl'
  const validPrice = clampOverlayDragPrice({ id, kind }, price, scene)
  return validPrice === null ? null : { id, kind, price: validPrice }
}

const LINE_HIT_PX = 7
const PILL_HEIGHT = 20
const PILL_GAP_X = 6
const CLOSE_WIDTH = 22
const RIGHT_PAD = 10
const CHAR_WIDTH = 6.7
const MIN_PRICE = 1e-8

const COLOR_LONG = '#36c79a'
const COLOR_SHORT = '#e2805a'
const COLOR_TP = '#36c79a'
const COLOR_SL = '#e2805a'
const COLOR_LIMIT = '#f0be52'
const COLOR_LIQ = '#d89b48'

export function projectPositionPnl(
  side: 'long' | 'short',
  entryPrice: number,
  targetPrice: number,
  qty: number,
  margin: number,
): ProjectedPnl {
  const sign = side === 'long' ? 1 : -1
  const rawPnl = sign * qty * (targetPrice - entryPrice)
  const pnl = Math.max(-margin, rawPnl)
  const roePct = margin > 0 ? (pnl / margin) * 100 : 0
  return { pnl, roePct }
}

export function projectOrderPnl(
  side: 'long' | 'short',
  limitPrice: number,
  targetPrice: number,
  margin: number,
  leverage: number,
): ProjectedPnl {
  const qty = limitPrice > 0 ? (margin * leverage) / limitPrice : 0
  return projectPositionPnl(side, limitPrice, targetPrice, qty, margin)
}

export function computeRiskReward(
  side: 'long' | 'short',
  entryPrice: number,
  tpPrice: number | null,
  slPrice: number | null,
): number | null {
  if (tpPrice === null || slPrice === null) return null
  const sign = side === 'long' ? 1 : -1
  const reward = sign * (tpPrice - entryPrice)
  const risk = sign * (entryPrice - slPrice)
  if (reward <= 0 || risk <= 0) return null
  return reward / risk
}

export function formatSignedUsd(value: number): string {
  const sign = value >= 0 ? '+' : '-'
  const abs = Math.abs(value)
  const digits = abs >= 1000 ? 0 : 2
  return `${sign}$${abs.toLocaleString('en-US', {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  })}`
}

export function clampOverlayDragPrice(
  hit: Pick<OverlayHit, 'kind' | 'id'>,
  rawPrice: number,
  scene: OverlayClampContext,
): number | null {
  if (!Number.isFinite(rawPrice)) return null
  const minTick = Math.max(1e-6, 10 ** -Math.max(0, Math.min(8, scene.decimals)))

  if (hit.kind === 'position_tp' || hit.kind === 'position_sl') {
    const pos = scene.positions.find((p) => p.id === hit.id)
    if (!pos) return null
    const latestClose = scene.candles.length > 0 ? scene.candles[scene.candles.length - 1][4] : undefined
    const refPrice =
      latestClose !== undefined && Number.isFinite(latestClose) && latestClose > 0
        ? latestClose
        : pos.entryPrice
    if (!Number.isFinite(refPrice) || refPrice <= 0) return null

    const wantsAbove =
      (pos.side === 'long' && hit.kind === 'position_tp') ||
      (pos.side === 'short' && hit.kind === 'position_sl')
    if (wantsAbove) {
      return Math.max(refPrice + minTick, rawPrice)
    }
    const maxBelow = refPrice - minTick
    if (maxBelow < MIN_PRICE) return null
    return Math.max(MIN_PRICE, Math.min(maxBelow, rawPrice))
  }

  if (hit.kind === 'order_entry' || hit.kind === 'order_tp' || hit.kind === 'order_sl') {
    const ord = scene.orders.find((o) => o.id === hit.id)
    if (!ord) return null

    if (hit.kind === 'order_entry') {
      const lowerAnchor = ord.side === 'long' ? ord.slPrice : ord.tpPrice
      const upperAnchor = ord.side === 'long' ? ord.tpPrice : ord.slPrice
      const lo = lowerAnchor !== null ? Math.max(MIN_PRICE, lowerAnchor + minTick) : MIN_PRICE
      const hi = upperAnchor !== null ? upperAnchor - minTick : Infinity
      if (lo > hi) return null
      return Math.min(hi, Math.max(lo, rawPrice))
    }

    const wantsAbove =
      (ord.side === 'long' && hit.kind === 'order_tp') ||
      (ord.side === 'short' && hit.kind === 'order_sl')
    if (wantsAbove) {
      return Math.max(ord.limitPrice + minTick, rawPrice)
    }
    const maxBelow = ord.limitPrice - minTick
    if (maxBelow < MIN_PRICE) return null
    return Math.max(MIN_PRICE, Math.min(maxBelow, rawPrice))
  }

  return null
}

function formatLeverage(leverage: number): string {
  return Number.isInteger(leverage) ? `${leverage}×` : `${leverage.toFixed(1)}×`
}

interface PlacedBand {
  y: number
  left: number
  right: number
}

function placePillGeometry(
  label: string,
  y: number,
  plotWidth: number,
  hasClose: boolean,
  placed: PlacedBand[],
): { pillRect: Rect; closeRect?: Rect } {
  const textWidth = Math.max(66, Math.ceil(label.length * CHAR_WIDTH) + 18)
  const totalWidth = textWidth + (hasClose ? CLOSE_WIDTH : 0)
  const rightEdge = plotWidth - RIGHT_PAD
  let alignRightOffset = 0

  for (let pass = 0; pass <= placed.length; pass++) {
    const candidateLeft = rightEdge - alignRightOffset - totalWidth
    const candidateRight = candidateLeft + totalWidth
    if (candidateLeft <= 8) break

    const blocker = placed.find(
      (band) =>
        Math.abs(band.y - y) < PILL_HEIGHT + 2 &&
        candidateLeft < band.right + PILL_GAP_X &&
        candidateRight > band.left - PILL_GAP_X,
    )
    if (!blocker) break
    alignRightOffset = Math.max(alignRightOffset, rightEdge - (blocker.left - PILL_GAP_X))
  }

  const x = Math.max(8, rightEdge - alignRightOffset - totalWidth)
  const top = y - PILL_HEIGHT / 2
  placed.push({ y, left: x, right: x + totalWidth })

  if (!hasClose) {
    return { pillRect: { x, y: top, w: textWidth, h: PILL_HEIGHT } }
  }

  return {
    pillRect: { x, y: top, w: textWidth, h: PILL_HEIGHT },
    closeRect: { x: x + textWidth, y: top, w: CLOSE_WIDTH, h: PILL_HEIGHT },
  }
}

function pointInRect(x: number, y: number, rect: Rect): boolean {
  return x >= rect.x && x <= rect.x + rect.w && y >= rect.y && y <= rect.y + rect.h
}

export function computeOverlayItems(
  positions: readonly ChartPosition[],
  orders: readonly ChartOrder[],
  viewport: ChartViewport,
  geom: PlotGeometry,
  dragPreview?: OverlayDragPreview | null,
  readOnly = false,
): OverlayLineItem[] {
  const items: OverlayLineItem[] = []
  const placed: PlacedBand[] = []
  const toY = (price: number) =>
    priceToY(
      price,
      viewport.priceLow,
      viewport.priceHigh,
      geom.priceTop,
      geom.priceBottom,
      viewport.scaleMode,
    )
  const isVisibleY = (y: number) => y >= geom.plotTop - 16 && y <= geom.plotBottom + 16

  for (const pos of positions) {
    const activeTp =
      dragPreview?.kind === 'position_tp' && dragPreview.id === pos.id
        ? dragPreview.price
        : pos.tpPrice
    const activeSl =
      dragPreview?.kind === 'position_sl' && dragPreview.id === pos.id
        ? dragPreview.price
        : pos.slPrice

    const entryY = toY(pos.entryPrice)
    if (isVisibleY(entryY)) {
      const sideLabel = pos.side === 'long' ? 'LONG' : 'SHORT'
      const roeSign = pos.roePct >= 0 ? '+' : ''
      const label = `${readOnly ? '' : '↕ '}${sideLabel} ${formatLeverage(pos.leverage)} · ${formatSignedUsd(pos.unrealizedPnl)} (${roeSign}${pos.roePct.toFixed(1)}%)`
      const { pillRect, closeRect } = placePillGeometry(
        label,
        entryY,
        geom.plotWidth,
        !readOnly,
        placed,
      )
      items.push({
        id: pos.id,
        kind: 'entry',
        price: pos.entryPrice,
        y: entryY,
        color: pos.side === 'long' ? COLOR_LONG : COLOR_SHORT,
        dashed: false,
        label,
        draggable: !readOnly,
        isDragging: false,
        pillRect,
        closeKind: readOnly ? undefined : 'position_close',
        closeRect,
      })
    }

    if (pos.liqPrice > 0) {
      const liqY = toY(pos.liqPrice)
      if (isVisibleY(liqY)) {
        const label = 'LIQ'
        const { pillRect } = placePillGeometry(label, liqY, geom.plotWidth, false, placed)
        items.push({
          id: pos.id,
          kind: 'liq',
          price: pos.liqPrice,
          y: liqY,
          color: COLOR_LIQ,
          dashed: false,
          dotted: true,
          label,
          draggable: false,
          isDragging: false,
          pillRect,
        })
      }
    }

    const rr = computeRiskReward(pos.side, pos.entryPrice, activeTp, activeSl)

    if (activeTp !== null) {
      const tpY = toY(activeTp)
      if (isVisibleY(tpY)) {
        const proj = projectPositionPnl(pos.side, pos.entryPrice, activeTp, pos.qty, pos.margin)
        const rrPart = rr !== null ? ` · ${rr.toFixed(2)}R` : ''
        const label = `TP ${formatSignedUsd(proj.pnl)}${rrPart}`
        const isDragging = dragPreview?.kind === 'position_tp' && dragPreview.id === pos.id
        const { pillRect } = placePillGeometry(label, tpY, geom.plotWidth, false, placed)
        items.push({
          id: pos.id,
          kind: 'position_tp',
          price: activeTp,
          y: tpY,
          color: COLOR_TP,
          dashed: true,
          label,
          draggable: !readOnly,
          isDragging,
          pillRect,
        })
      }
    }

    if (activeSl !== null) {
      const slY = toY(activeSl)
      if (isVisibleY(slY)) {
        const proj = projectPositionPnl(pos.side, pos.entryPrice, activeSl, pos.qty, pos.margin)
        const label = `SL ${formatSignedUsd(proj.pnl)}`
        const isDragging = dragPreview?.kind === 'position_sl' && dragPreview.id === pos.id
        const { pillRect } = placePillGeometry(label, slY, geom.plotWidth, false, placed)
        items.push({
          id: pos.id,
          kind: 'position_sl',
          price: activeSl,
          y: slY,
          color: COLOR_SL,
          dashed: true,
          label,
          draggable: !readOnly,
          isDragging,
          pillRect,
        })
      }
    }
  }

  for (const order of orders) {
    const activeLimit =
      dragPreview?.kind === 'order_entry' && dragPreview.id === order.id
        ? dragPreview.price
        : order.limitPrice
    const activeTp =
      dragPreview?.kind === 'order_tp' && dragPreview.id === order.id
        ? dragPreview.price
        : order.tpPrice
    const activeSl =
      dragPreview?.kind === 'order_sl' && dragPreview.id === order.id
        ? dragPreview.price
        : order.slPrice

    const limitY = toY(activeLimit)
    if (isVisibleY(limitY)) {
      const sideLabel = order.side === 'long' ? 'LONG' : 'SHORT'
      const label = `LIMIT ${sideLabel} ${formatLeverage(order.leverage)}`
      const isDragging = dragPreview?.kind === 'order_entry' && dragPreview.id === order.id
      const { pillRect, closeRect } = placePillGeometry(
        label,
        limitY,
        geom.plotWidth,
        !readOnly,
        placed,
      )
      items.push({
        id: order.id,
        kind: 'order_entry',
        price: activeLimit,
        y: limitY,
        color: COLOR_LIMIT,
        dashed: true,
        label,
        draggable: !readOnly,
        isDragging,
        pillRect,
        closeKind: readOnly ? undefined : 'order_cancel',
        closeRect,
      })
    }

    const rr = computeRiskReward(order.side, activeLimit, activeTp, activeSl)

    if (activeTp !== null) {
      const tpY = toY(activeTp)
      if (isVisibleY(tpY)) {
        const proj = projectOrderPnl(
          order.side,
          activeLimit,
          activeTp,
          order.margin,
          order.leverage,
        )
        const rrPart = rr !== null ? ` · ${rr.toFixed(2)}R` : ''
        const label = `TP ${formatSignedUsd(proj.pnl)}${rrPart}`
        const isDragging = dragPreview?.kind === 'order_tp' && dragPreview.id === order.id
        const { pillRect } = placePillGeometry(label, tpY, geom.plotWidth, false, placed)
        items.push({
          id: order.id,
          kind: 'order_tp',
          price: activeTp,
          y: tpY,
          color: COLOR_TP,
          dashed: true,
          label,
          draggable: !readOnly,
          isDragging,
          pillRect,
        })
      }
    }

    if (activeSl !== null) {
      const slY = toY(activeSl)
      if (isVisibleY(slY)) {
        const proj = projectOrderPnl(
          order.side,
          activeLimit,
          activeSl,
          order.margin,
          order.leverage,
        )
        const label = `SL ${formatSignedUsd(proj.pnl)}`
        const isDragging = dragPreview?.kind === 'order_sl' && dragPreview.id === order.id
        const { pillRect } = placePillGeometry(label, slY, geom.plotWidth, false, placed)
        items.push({
          id: order.id,
          kind: 'order_sl',
          price: activeSl,
          y: slY,
          color: COLOR_SL,
          dashed: true,
          label,
          draggable: !readOnly,
          isDragging,
          pillRect,
        })
      }
    }
  }

  return items
}

export function hitTestOverlays(
  x: number,
  y: number,
  positions: readonly ChartPosition[],
  orders: readonly ChartOrder[],
  viewport: ChartViewport,
  geom: PlotGeometry,
  dragPreview?: OverlayDragPreview | null,
  readOnly = false,
): OverlayHit | null {
  if (readOnly) return null
  if (x < 0 || x > geom.plotWidth || y < geom.plotTop || y > geom.plotBottom) return null

  const items = computeOverlayItems(positions, orders, viewport, geom, dragPreview, false)

  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i]
    if (item.closeRect && item.closeKind && pointInRect(x, y, item.closeRect)) {
      return { kind: item.closeKind, id: item.id, price: item.price }
    }
  }

  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i]
    if (item.draggable && pointInRect(x, y, item.pillRect)) {
      return { kind: item.kind === 'entry' ? 'position_entry' : item.kind as OverlayDragKind, id: item.id, price: item.price }
    }
  }

  const hitsNonDraggablePill = items.some((item) => !item.draggable && pointInRect(x, y, item.pillRect))
  if (hitsNonDraggablePill) return null

  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i]
    if (item.draggable && Math.abs(y - item.y) <= LINE_HIT_PX) {
      return { kind: item.kind === 'entry' ? 'position_entry' : item.kind as OverlayDragKind, id: item.id, price: item.price }
    }
  }

  return null
}

export function renderOverlays(
  canvasCtx: CanvasRenderingContext2D,
  positions: readonly ChartPosition[],
  orders: readonly ChartOrder[],
  viewport: ChartViewport,
  geom: PlotGeometry,
  dragPreview?: OverlayDragPreview | null,
  readOnly = false,
): void {
  const items = computeOverlayItems(positions, orders, viewport, geom, dragPreview, readOnly)
  if (items.length === 0) return

  canvasCtx.save()
  canvasCtx.font = '500 11px "Jost Variable", sans-serif'
  canvasCtx.textBaseline = 'middle'

  for (const item of items) {
    canvasCtx.save()
    canvasCtx.strokeStyle = item.color
    canvasCtx.lineWidth = item.isDragging ? 2 : item.kind === 'liq' ? 1 : 1.25
    canvasCtx.globalAlpha = item.kind === 'liq' ? 0.55 : item.isDragging ? 1 : 0.85
    if (item.dotted) canvasCtx.setLineDash([2, 4])
    else if (item.dashed) canvasCtx.setLineDash([6, 4])
    else canvasCtx.setLineDash([])

    canvasCtx.beginPath()
    canvasCtx.moveTo(0, item.y)
    canvasCtx.lineTo(geom.plotWidth, item.y)
    canvasCtx.stroke()
    canvasCtx.restore()

    const { pillRect, closeRect } = item
    const totalW = pillRect.w + (closeRect ? closeRect.w : 0)

    canvasCtx.save()
    canvasCtx.fillStyle = item.isDragging ? item.color : 'rgba(6, 31, 39, 0.92)'
    canvasCtx.strokeStyle = item.color
    canvasCtx.lineWidth = item.isDragging ? 1.5 : 1
    canvasCtx.beginPath()
    canvasCtx.roundRect(pillRect.x, pillRect.y, totalW, pillRect.h, 4)
    canvasCtx.fill()
    canvasCtx.stroke()

    canvasCtx.fillStyle = item.isDragging ? '#061f27' : item.color
    canvasCtx.textAlign = 'left'
    canvasCtx.fillText(item.label, pillRect.x + 8, item.y + 0.5)

    if (closeRect) {
      canvasCtx.strokeStyle = item.color
      canvasCtx.globalAlpha = 0.45
      canvasCtx.beginPath()
      canvasCtx.moveTo(closeRect.x, closeRect.y + 3)
      canvasCtx.lineTo(closeRect.x, closeRect.y + closeRect.h - 3)
      canvasCtx.stroke()
      canvasCtx.globalAlpha = 1

      canvasCtx.fillStyle = item.isDragging ? '#061f27' : '#e9f3dc'
      canvasCtx.textAlign = 'center'
      canvasCtx.fillText('×', closeRect.x + closeRect.w / 2, item.y + 0.5)
    }
    canvasCtx.restore()
  }

  canvasCtx.restore()
}

export function renderOverlayAxisBadges(
  canvasCtx: CanvasRenderingContext2D,
  positions: readonly ChartPosition[],
  orders: readonly ChartOrder[],
  viewport: ChartViewport,
  geom: PlotGeometry,
  decimals: number,
  dragPreview?: OverlayDragPreview | null,
  readOnly = false,
): void {
  const items = computeOverlayItems(positions, orders, viewport, geom, dragPreview, readOnly)
  if (items.length === 0) return

  canvasCtx.save()
  canvasCtx.font = '500 11px "Jost Variable", sans-serif'
  canvasCtx.textBaseline = 'middle'
  canvasCtx.textAlign = 'left'

  const ordered = [
    ...items.filter((item) => !item.isDragging),
    ...items.filter((item) => item.isDragging),
  ]

  for (const item of ordered) {
    if (item.kind === 'liq') continue
    if (item.y < geom.plotTop || item.y > geom.plotBottom) continue
    const text = formatPrice(item.price, decimals)
    const boxX = geom.plotWidth + 3
    const boxY = item.y - 10
    const boxW = geom.axisWidth - 6

    canvasCtx.fillStyle = item.isDragging ? item.color : 'rgba(18, 54, 63, 0.95)'
    canvasCtx.strokeStyle = item.color
    canvasCtx.lineWidth = 1
    canvasCtx.beginPath()
    canvasCtx.roundRect(boxX, boxY, boxW, 20, 4)
    canvasCtx.fill()
    canvasCtx.stroke()

    canvasCtx.fillStyle = item.isDragging ? '#061f27' : item.color
    canvasCtx.fillText(text, boxX + 6, item.y + 0.5)
  }

  canvasCtx.restore()
}
