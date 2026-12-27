import type { Candle, ChartViewport, ScaleMode } from './types'

export type { ChartViewport }

export type AxisZone = 'plot' | 'price_axis' | 'time_axis' | 'corner'

export const MIN_VISIBLE_BARS = 8
export const MAX_VISIBLE_BARS = 1200
const DEFAULT_BAR_PX = 9
const FUTURE_MARGIN_RATIO = 0.14
const AUTO_Y_PADDING = 0.1
const LOG_MIN_PRICE = 1e-9

const clamp = (value: number, low: number, high: number): number =>
  Math.min(high, Math.max(low, value))

export function hitAxisZone(
  x: number,
  y: number,
  width: number,
  height: number,
  axisWidth: number,
  axisHeight: number,
): AxisZone {
  const inRight = x >= width - axisWidth
  const inBottom = y >= height - axisHeight
  if (inRight && inBottom) return 'corner'
  if (inRight) return 'price_axis'
  if (inBottom) return 'time_axis'
  return 'plot'
}

export function fitAutoPriceRange(
  candles: readonly Candle[],
  leftBar: number,
  rightBar: number,
  scaleMode: ScaleMode,
): { priceLow: number; priceHigh: number } {
  if (candles.length === 0) return { priceLow: 90, priceHigh: 110 }

  const lastIdx = candles.length - 1
  let first = Math.max(0, Math.floor(leftBar))
  let last = Math.min(lastIdx, Math.ceil(rightBar))

  if (first > last) {
    if (rightBar < 0) {
      first = 0
      last = Math.min(lastIdx, 19)
    } else {
      first = Math.max(0, lastIdx - 19)
      last = lastIdx
    }
  }

  let low = Infinity
  let high = -Infinity
  for (let i = first; i <= last; i++) {
    const candle = candles[i]
    if (candle[2] > high) high = candle[2]
    if (candle[3] < low) low = candle[3]
  }

  if (!Number.isFinite(low) || !Number.isFinite(high)) {
    return { priceLow: 90, priceHigh: 110 }
  }

  if (high <= low) {
    const pad = Math.max(Math.abs(high) * 0.01, 0.5)
    const priceLow = scaleMode === 'log' ? Math.max(LOG_MIN_PRICE, low - pad) : low - pad
    return { priceLow, priceHigh: Math.max(priceLow + 1e-6, high + pad) }
  }

  if (scaleMode === 'log') {
    const safeLow = Math.max(LOG_MIN_PRICE, low)
    const safeHigh = Math.max(safeLow * 1.0001, high)
    const logLow = Math.log(safeLow)
    const logHigh = Math.log(safeHigh)
    const pad = Math.max(0.005, (logHigh - logLow) * AUTO_Y_PADDING)
    return { priceLow: Math.exp(logLow - pad), priceHigh: Math.exp(logHigh + pad) }
  }

  const pad = (high - low) * AUTO_Y_PADDING
  return { priceLow: low - pad, priceHigh: high + pad }
}

export function scalePriceAxis(
  viewport: ChartViewport,
  deltaY: number,
  plotHeight: number,
): ChartViewport {
  const height = Math.max(80, plotHeight)
  const factor = Math.exp(clamp(deltaY / height, -1.5, 1.5) * 2.4)

  if (viewport.scaleMode === 'log') {
    const safeLow = Math.max(LOG_MIN_PRICE, viewport.priceLow)
    const safeHigh = Math.max(safeLow * 1.0001, viewport.priceHigh)
    const logLow = Math.log(safeLow)
    const logHigh = Math.log(safeHigh)
    const mid = (logLow + logHigh) / 2
    const half = clamp(((logHigh - logLow) / 2) * factor, 1e-4, 12)
    return {
      ...viewport,
      priceLow: Math.exp(mid - half),
      priceHigh: Math.exp(mid + half),
      yMode: 'manual',
    }
  }

  const mid = (viewport.priceLow + viewport.priceHigh) / 2
  const currentHalf = Math.max(1e-9, (viewport.priceHigh - viewport.priceLow) / 2)
  const minHalf = Math.max(Math.abs(mid) * 1e-5, 1e-6)
  const maxHalf = Math.max(Math.abs(mid) * 1e4, 1e9)
  const nextHalf = clamp(currentHalf * factor, minHalf, maxHalf)

  return {
    ...viewport,
    priceLow: mid - nextHalf,
    priceHigh: mid + nextHalf,
    yMode: 'manual',
  }
}

export function scaleTimeAxis(
  viewport: ChartViewport,
  deltaX: number,
  plotWidth: number,
): ChartViewport {
  const width = Math.max(100, plotWidth)
  const factor = Math.exp(clamp(-deltaX / width, -1.5, 1.5) * 2.5)
  const currentSpan = Math.max(1e-3, viewport.rightBar - viewport.leftBar)
  const nextSpan = clamp(currentSpan * factor, MIN_VISIBLE_BARS, MAX_VISIBLE_BARS)
  return {
    ...viewport,
    leftBar: viewport.rightBar - nextSpan,
  }
}

export function panPlot(
  viewport: ChartViewport,
  deltaX: number,
  deltaY: number,
  plotWidth: number,
  plotHeight: number,
  unlockY: boolean,
): ChartViewport {
  const barSpan = Math.max(1e-3, viewport.rightBar - viewport.leftBar)
  const barShift = (-deltaX / Math.max(1, plotWidth)) * barSpan
  const leftBar = viewport.leftBar + barShift
  const rightBar = viewport.rightBar + barShift

  const shouldPanY = unlockY || viewport.yMode === 'manual'
  if (!shouldPanY || deltaY === 0) {
    return {
      ...viewport,
      leftBar,
      rightBar,
      yMode: unlockY ? 'manual' : viewport.yMode,
      followNow: false,
    }
  }

  const height = Math.max(1, plotHeight)
  if (viewport.scaleMode === 'log') {
    const safeLow = Math.max(LOG_MIN_PRICE, viewport.priceLow)
    const safeHigh = Math.max(safeLow * 1.0001, viewport.priceHigh)
    const logLow = Math.log(safeLow)
    const logHigh = Math.log(safeHigh)
    const logShift = (deltaY / height) * (logHigh - logLow)
    const clampedShift = clamp(logShift, -20, 20)
    return {
      ...viewport,
      leftBar,
      rightBar,
      priceLow: Math.exp(clamp(logLow + clampedShift, -25, 25)),
      priceHigh: Math.exp(clamp(logHigh + clampedShift, -24.99, 25.01)),
      yMode: 'manual',
      followNow: false,
    }
  }

  const priceShift = (deltaY / height) * (viewport.priceHigh - viewport.priceLow)
  return {
    ...viewport,
    leftBar,
    rightBar,
    priceLow: viewport.priceLow + priceShift,
    priceHigh: viewport.priceHigh + priceShift,
    yMode: 'manual',
    followNow: false,
  }
}

export function zoomAtX(
  viewport: ChartViewport,
  factor: number,
  x: number,
  plotWidth: number,
): ChartViewport {
  const ratio = clamp(x / Math.max(1, plotWidth), 0, 1)
  const currentSpan = Math.max(1e-3, viewport.rightBar - viewport.leftBar)
  const anchorBar = viewport.leftBar + ratio * currentSpan
  const nextSpan = clamp(currentSpan * factor, MIN_VISIBLE_BARS, MAX_VISIBLE_BARS)
  const leftBar = anchorBar - ratio * nextSpan
  return {
    ...viewport,
    leftBar,
    rightBar: leftBar + nextSpan,
    followNow: false,
  }
}

export function shiftViewportOnPrepend(
  viewport: ChartViewport,
  prependedCount: number,
): ChartViewport {
  if (prependedCount <= 0) return viewport
  return {
    ...viewport,
    leftBar: viewport.leftBar + prependedCount,
    rightBar: viewport.rightBar + prependedCount,
  }
}

export function resetTimeViewport(
  candleCount: number,
  plotWidth: number,
): Pick<ChartViewport, 'leftBar' | 'rightBar' | 'followNow'> {
  const span = clamp(Math.round(Math.max(1, plotWidth) / DEFAULT_BAR_PX), 36, 150)
  const lastBar = Math.max(0, candleCount - 1)
  const rightBar = lastBar + span * FUTURE_MARGIN_RATIO
  return {
    leftBar: rightBar - span,
    rightBar,
    followNow: true,
  }
}

export function resetAutoY(viewport: ChartViewport, candles: readonly Candle[]): ChartViewport {
  const fitted = fitAutoPriceRange(candles, viewport.leftBar, viewport.rightBar, viewport.scaleMode)
  return {
    ...viewport,
    ...fitted,
    yMode: 'auto',
  }
}

export function sanitizeLogViewport(
  viewport: ChartViewport,
  candles: readonly Candle[],
): ChartViewport {
  if (viewport.scaleMode !== 'log') return viewport
  if (
    Number.isFinite(viewport.priceLow) &&
    Number.isFinite(viewport.priceHigh) &&
    viewport.priceLow > 0 &&
    viewport.priceHigh > viewport.priceLow
  ) {
    return viewport
  }

  const fitted = fitAutoPriceRange(candles, viewport.leftBar, viewport.rightBar, 'log')
  if (!Number.isFinite(viewport.priceHigh) || viewport.priceHigh <= 0) {
    return {
      ...viewport,
      priceLow: fitted.priceLow,
      priceHigh: fitted.priceHigh,
    }
  }

  const positiveCandleFloor =
    candles.length > 0 ? Math.min(fitted.priceLow, viewport.priceHigh * 0.5) : viewport.priceHigh * 0.1
  const safeLow = Math.max(LOG_MIN_PRICE, Math.min(positiveCandleFloor, viewport.priceHigh * 0.1))
  const safeHigh = Math.max(safeLow * 1.01, viewport.priceHigh)
  return {
    ...viewport,
    priceLow: safeLow,
    priceHigh: safeHigh,
  }
}
