import { barToTime, barToX, priceToY, xToBar, yToPrice } from './projection'
import type { Candle, ChartViewport, PlotGeometry } from './types'

export type MagnetTarget = 'high' | 'low' | 'open' | 'close'

export interface MagnetResult {
  time: number
  price: number
  barIndex: number
  x: number
  y: number
  snapped: boolean
  target?: MagnetTarget
}

const BODY_SNAP_THRESHOLD_PX = 6

function candleFieldPrice(candle: Candle, target: MagnetTarget): number {
  switch (target) {
    case 'open':
      return candle[1]
    case 'high':
      return candle[2]
    case 'low':
      return candle[3]
    case 'close':
      return candle[4]
  }
}

export function snapToCandleWick(
  x: number,
  y: number,
  candles: readonly Candle[],
  viewport: ChartViewport,
  geom: PlotGeometry,
  enabled: boolean,
  stepMin = 5,
): MagnetResult {
  const rawBar = xToBar(x, viewport.leftBar, viewport.rightBar, geom.plotWidth)
  const rawPrice = yToPrice(
    y,
    viewport.priceLow,
    viewport.priceHigh,
    geom.priceTop,
    geom.priceBottom,
    viewport.scaleMode,
  )
  const rawTime = barToTime(candles, rawBar, stepMin)

  if (!enabled || candles.length === 0) {
    return { time: rawTime, price: rawPrice, barIndex: rawBar, x, y, snapped: false }
  }

  const nearest = Math.round(rawBar)
  if (nearest < 0 || nearest >= candles.length) {
    return { time: rawTime, price: rawPrice, barIndex: rawBar, x, y, snapped: false }
  }

  const candle = candles[nearest]
  const toY = (price: number) =>
    priceToY(
      price,
      viewport.priceLow,
      viewport.priceHigh,
      geom.priceTop,
      geom.priceBottom,
      viewport.scaleMode,
    )

  const distHigh = Math.abs(y - toY(candle[2]))
  const distLow = Math.abs(y - toY(candle[3]))
  const wickTarget: MagnetTarget = distHigh <= distLow ? 'high' : 'low'
  const wickDist = Math.min(distHigh, distLow)

  const distOpen = Math.abs(y - toY(candle[1]))
  const distClose = Math.abs(y - toY(candle[4]))
  const bodyTarget: MagnetTarget = distOpen <= distClose ? 'open' : 'close'
  const bodyDist = Math.min(distOpen, distClose)

  const useBody = bodyDist <= BODY_SNAP_THRESHOLD_PX && bodyDist < wickDist
  const target: MagnetTarget = useBody ? bodyTarget : wickTarget
  const snappedPrice = candleFieldPrice(candle, target)

  return {
    time: candle[0],
    price: snappedPrice,
    barIndex: nearest,
    x: barToX(nearest, viewport.leftBar, viewport.rightBar, geom.plotWidth),
    y: toY(snappedPrice),
    snapped: true,
    target,
  }
}
