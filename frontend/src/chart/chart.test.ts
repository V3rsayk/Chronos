import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  fitAutoPriceRange,
  hitAxisZone,
  MAX_VISIBLE_BARS,
  MIN_VISIBLE_BARS,
  panPlot,
  resetAutoY,
  resetTimeViewport,
  sanitizeLogViewport,
  scalePriceAxis,
  scaleTimeAxis,
  shiftViewportOnPrepend,
  zoomAtX,
} from './axes'
import { TradingChartEngine } from './canvasEngine'
import {
  anchorToScreen,
  applyHandleDrag,
  canDragDrawing,
  computeArrowhead,
  computeFibLevels,
  computeGannGrid,
  computePositionMetrics,
  createPositionAnchors,
  DrawingHistory,
  getDrawingHandles,
  hitTestDrawings,
  lineEndpoints,
  snapAngle45,
  translateDrawing,
  type DrawingContext,
} from './drawings'
import { snapToCandleWick } from './magnet'
import {
  clampOverlayDragPrice,
  computeOverlayItems,
  computeRiskReward,
  hitTestOverlays,
  projectOrderPnl,
  projectPositionPnl,
  renderOverlayAxisBadges,
} from './overlays'
import {
  barToTime,
  barToX,
  computePriceTicks,
  computeTimeTicks,
  formatMomentLabel,
  formatPrice,
  priceToY,
  timeToBar,
  yToPrice,
} from './projection'
import {
  createDefaultStyle,
  DEFAULT_FIB_LEVELS,
  DEFAULT_GANN_PRICE_LEVELS,
  type Candle,
  type ChartOrder,
  type ChartPosition,
  type ChartScene,
  type ChartViewport,
  type Drawing,
  type PlotGeometry,
} from './types'

function makeCandles(
  count: number,
  startMin: number,
  stepMin: number,
  basePrice = 100,
): Candle[] {
  return Array.from({ length: count }, (_, i) => {
    const open = basePrice + i * 0.5
    const close = open + (i % 2 === 0 ? 1 : -0.4)
    const high = Math.max(open, close) + 2
    const low = Math.min(open, close) - 2
    return [startMin + i * stepMin, open, high, low, close, 100 + i * 5]
  })
}

const GEOM: PlotGeometry = {
  width: 1000,
  height: 600,
  plotWidth: 926,
  plotHeight: 544,
  plotTop: 28,
  plotBottom: 572,
  priceTop: 38,
  priceBottom: 496,
  axisWidth: 74,
  axisHeight: 28,
}

function makeViewport(overrides: Partial<ChartViewport> = {}): ChartViewport {
  return {
    leftBar: 0,
    rightBar: 100,
    priceLow: 90,
    priceHigh: 150,
    yMode: 'auto',
    scaleMode: 'linear',
    followNow: true,
    ...overrides,
  }
}

describe('projection', () => {
  it('maps timestamps to bar indices and back across 5m, 1h, and 1d timeframes', () => {
    const candles5m = makeCandles(60, 0, 5)
    const candles1h = makeCandles(24, 0, 60)
    const candles1d = makeCandles(10, 0, 1440)

    expect(timeToBar(candles1h, 180, 60)).toBe(3)
    expect(barToTime(candles1h, 3, 60)).toBe(180)

    // Drawing placed on 1h bar #2 (t = 120) lands cleanly on 5m bar #24 and fractional 1d bar
    expect(timeToBar(candles5m, 120, 5)).toBe(24)
    expect(timeToBar(candles1d, 120, 1440)).toBeCloseTo(120 / 1440, 8)
    expect(barToTime(candles1d, timeToBar(candles1d, 120, 1440), 1440)).toBeCloseTo(120, 6)

    // Past & future extrapolation beyond loaded candles
    expect(timeToBar(candles5m, -25, 5)).toBe(-5)
    expect(barToTime(candles5m, -5, 5)).toBe(-25)
    expect(timeToBar(candles5m, 295 + 50, 5)).toBe(59 + 10)
    expect(barToTime(candles5m, 69, 5)).toBe(295 + 50)
  })

  it('handles gapless TradFi weekend jumps without collapsing', () => {
    const tradfi: Candle[] = [
      [0, 2000, 2005, 1995, 2002, 10], // Friday 20:00
      [60, 2002, 2008, 1999, 2004, 10], // Friday 21:00
      [2940, 2010, 2015, 2006, 2012, 10], // Sunday 21:00 (48h gap)
      [3000, 2012, 2018, 2010, 2016, 10],
    ]
    expect(timeToBar(tradfi, 60, 60)).toBe(1)
    expect(timeToBar(tradfi, 2940, 60)).toBe(2)
    expect(timeToBar(tradfi, 1500, 60)).toBeCloseTo(1.5, 6)
    expect(barToTime(tradfi, 1.5, 60)).toBeCloseTo(1500, 6)
  })

  it('round-trips linear and log prices safely including non-positive values', () => {
    for (const scaleMode of ['linear', 'log'] as const) {
      for (const p of [100, 115.5, 149.9]) {
        const y = priceToY(p, 90, 150, 40, 480, scaleMode)
        const back = yToPrice(y, 90, 150, 40, 480, scaleMode)
        expect(back).toBeCloseTo(p, 5)
      }
    }

    // Non-positive values in log mode must never produce NaN or Infinity
    const yZero = priceToY(0, -10, 100, 40, 480, 'log')
    const yNeg = priceToY(-50, 0, 100, 40, 480, 'log')
    const pBack = yToPrice(5000, 0, 100, 40, 480, 'log')
    expect(Number.isFinite(yZero)).toBe(true)
    expect(Number.isFinite(yNeg)).toBe(true)
    expect(Number.isFinite(pBack)).toBe(true)
    expect(pBack).toBeGreaterThan(0)
  })

  it('formats prices and produces clean price ticks in linear and wide log scales', () => {
    expect(formatPrice(64250.5, 2)).toBe('64,250.50')
    expect(formatPrice(Number.NaN, 2)).toBe('—')

    const linearTicks = computePriceTicks(100, 200, 40, 480, 'linear', 2)
    expect(linearTicks.length).toBeGreaterThanOrEqual(3)
    expect(linearTicks.every((t) => t.price >= 100 && t.price <= 200)).toBe(true)

    const logTicks = computePriceTicks(10, 1000, 40, 480, 'log', 2)
    expect(logTicks.length).toBeGreaterThanOrEqual(3)
    expect(logTicks.every((t) => Number.isFinite(t.y))).toBe(true)

    // Negative/zero low in log mode must never emit non-positive ticks or pile up
    const safeLogTicks = computePriceTicks(-50, 200, 40, 480, 'log', 2)
    expect(safeLogTicks.every((t) => t.price > 0 && Number.isFinite(t.y))).toBe(true)
    expect(computePriceTicks(-100, -10, 40, 480, 'log', 2)).toEqual([])
  })

  it('emits anti-leak relative time ticks in Practice mode and real UTC ticks in Replay mode', () => {
    const practice1h = makeCandles(240, -48 * 60, 60) // 10 days of 1h candles
    const practiceTicks = computeTimeTicks(practice1h, 0, 239, 900, 60, 'practice')
    expect(practiceTicks.length).toBeGreaterThan(0)
    for (const tick of practiceTicks) {
      expect(tick.label).not.toMatch(/20\d\d/)
      expect(tick.label).not.toMatch(/Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec/)
    }
    expect(formatMomentLabel(1440 + 360, '1h', false)).toBe('Day 2, 06:00')
    expect(formatMomentLabel(-5, '5m', false)).toBe('1 day before, 23:55')
    expect(formatMomentLabel(0, '1d', false)).toBe('Day 1')

    // Replay mode: 2024-03-01 00:00 UTC in epoch minutes
    const march2024Min = Date.UTC(2024, 2, 1, 0, 0) / 60_000
    const replay1d = makeCandles(400, 0, 1440)
    const replayTicks = computeTimeTicks(replay1d, 0, 399, 900, 1440, 'replay', march2024Min)
    expect(replayTicks.some((t) => t.label === '2025')).toBe(true)
    expect(replayTicks.some((t) => /Apr|May|Jun|Jul|Aug/.test(t.label))).toBe(true)
    expect(formatMomentLabel(march2024Min + 13 * 1440 + 930, '30m', true)).toBe(
      '14 Mar 2024, 15:30',
    )
    expect(formatMomentLabel(march2024Min + 13 * 1440, '1d', true)).toBe('14 Mar 2024')

    // Intraday 5m ticks in Practice (zero date leaks) and Replay (UTC HH:MM)
    const intraday5m = makeCandles(180, -360, 5) // 15 hours of 5m candles
    const practice5mTicks = computeTimeTicks(intraday5m, 0, 179, 900, 5, 'practice')
    expect(practice5mTicks.length).toBeGreaterThan(2)
    expect(practice5mTicks.some((t) => t.label === 'Day 1')).toBe(true)
    expect(practice5mTicks.some((t) => /^\d{2}:\d{2}$/.test(t.label))).toBe(true)
    for (const tick of practice5mTicks) {
      expect(tick.label).not.toMatch(/20\d\d/)
    }

    const replay5mTicks = computeTimeTicks(intraday5m, 0, 179, 900, 5, 'replay', march2024Min)
    expect(replay5mTicks.some((t) => /^\d{2}:\d{2}$/.test(t.label))).toBe(true)
    expect(replay5mTicks.some((t) => t.label.includes('Mar'))).toBe(true)
  })
})

describe('axes', () => {
  it('classifies plot, right price axis, bottom time axis, and corner zones', () => {
    expect(hitAxisZone(400, 300, 1000, 600, 74, 28)).toBe('plot')
    expect(hitAxisZone(950, 300, 1000, 600, 74, 28)).toBe('price_axis')
    expect(hitAxisZone(400, 585, 1000, 600, 74, 28)).toBe('time_axis')
    expect(hitAxisZone(950, 585, 1000, 600, 74, 28)).toBe('corner')
  })

  it('scales lateral price axis and switches yMode to manual in linear and log modes', () => {
    const linear = makeViewport({ priceLow: 100, priceHigh: 200, yMode: 'auto' })
    const zoomedOut = scalePriceAxis(linear, 120, 500)
    expect(zoomedOut.yMode).toBe('manual')
    expect(zoomedOut.priceHigh - zoomedOut.priceLow).toBeGreaterThan(100)
    expect((zoomedOut.priceHigh + zoomedOut.priceLow) / 2).toBeCloseTo(150, 5)

    const zoomedIn = scalePriceAxis(linear, -120, 500)
    expect(zoomedIn.priceHigh - zoomedIn.priceLow).toBeLessThan(100)
    expect(zoomedIn.priceHigh).toBeGreaterThan(zoomedIn.priceLow)

    const logVp = makeViewport({ priceLow: 50, priceHigh: 200, scaleMode: 'log' })
    const logScaled = scalePriceAxis(logVp, 100, 500)
    expect(logScaled.priceLow).toBeGreaterThan(0)
    expect(logScaled.priceHigh).toBeGreaterThan(logScaled.priceLow)
    expect(Math.sqrt(logScaled.priceLow * logScaled.priceHigh)).toBeCloseTo(100, 4)
  })

  it('scales lower time axis around right edge and clamps within [8, 1200]', () => {
    const vp = makeViewport({ leftBar: 20, rightBar: 120 })
    const narrower = scaleTimeAxis(vp, 200, 900)
    expect(narrower.rightBar).toBeCloseTo(120, 6)
    expect(narrower.rightBar - narrower.leftBar).toBeLessThan(100)

    const wider = scaleTimeAxis(vp, -200, 900)
    expect(wider.rightBar).toBeCloseTo(120, 6)
    expect(wider.rightBar - wider.leftBar).toBeGreaterThan(100)

    const clampedMin = scaleTimeAxis(vp, 5000, 900)
    expect(clampedMin.rightBar - clampedMin.leftBar).toBeGreaterThanOrEqual(MIN_VISIBLE_BARS)

    const clampedMax = scaleTimeAxis(vp, -5000, 900)
    expect(clampedMax.rightBar - clampedMax.leftBar).toBeLessThanOrEqual(MAX_VISIBLE_BARS)
  })

  it('pans plot horizontally and vertically with 1:1 pixel accuracy when Y is unlocked', () => {
    const vp = makeViewport({ leftBar: 10, rightBar: 110, priceLow: 100, priceHigh: 200 })
    const horizOnly = panPlot(vp, 90, 50, 900, 400, false)
    expect(horizOnly.leftBar).toBeCloseTo(0, 6)
    expect(horizOnly.rightBar).toBeCloseTo(100, 6)
    expect(horizOnly.yMode).toBe('auto')
    expect(horizOnly.priceLow).toBe(100)
    expect(horizOnly.followNow).toBe(false)

    const freePan = panPlot(vp, 0, 80, 900, 400, true)
    expect(freePan.yMode).toBe('manual')
    // Price 150 moved down by exactly +80px on a 400px height
    const yBefore = priceToY(150, vp.priceLow, vp.priceHigh, 0, 400, 'linear')
    const yAfter = priceToY(150, freePan.priceLow, freePan.priceHigh, 0, 400, 'linear')
    expect(yAfter - yBefore).toBeCloseTo(80, 5)

    const logVp = makeViewport({ priceLow: 50, priceHigh: 200, scaleMode: 'log' })
    const logPan = panPlot(logVp, 0, 60, 900, 400, true)
    const yLogBefore = priceToY(100, logVp.priceLow, logVp.priceHigh, 0, 400, 'log')
    const yLogAfter = priceToY(100, logPan.priceLow, logPan.priceHigh, 0, 400, 'log')
    expect(yLogAfter - yLogBefore).toBeCloseTo(60, 4)
  })

  it('preserves cursor bar anchor during wheel zoom and screen X on history prepend', () => {
    const vp = makeViewport({ leftBar: 10, rightBar: 110 })
    const cursorX = 270
    const plotWidth = 900
    const anchorBefore = vp.leftBar + (cursorX / plotWidth) * (vp.rightBar - vp.leftBar)

    const zoomedIn = zoomAtX(vp, 0.5, cursorX, plotWidth)
    const anchorAfterIn =
      zoomedIn.leftBar + (cursorX / plotWidth) * (zoomedIn.rightBar - zoomedIn.leftBar)
    expect(anchorAfterIn).toBeCloseTo(anchorBefore, 6)

    const zoomedOut = zoomAtX(vp, 1.8, cursorX, plotWidth)
    const anchorAfterOut =
      zoomedOut.leftBar + (cursorX / plotWidth) * (zoomedOut.rightBar - zoomedOut.leftBar)
    expect(anchorAfterOut).toBeCloseTo(anchorBefore, 6)

    // Prepending 250 older candles keeps old bar #42 at the exact same screen X
    const xBefore = barToX(42, vp.leftBar, vp.rightBar, plotWidth)
    const shifted = shiftViewportOnPrepend(vp, 250)
    const xAfter = barToX(42 + 250, shifted.leftBar, shifted.rightBar, plotWidth)
    expect(xAfter).toBeCloseTo(xBefore, 6)
  })

  it('auto-fits normal, flat, and empty candles cleanly', () => {
    const candles = makeCandles(50, 0, 5, 100)
    const fitted = fitAutoPriceRange(candles, 0, 49, 'linear')
    expect(fitted.priceLow).toBeLessThan(candles[0][3])
    expect(fitted.priceHigh).toBeGreaterThan(candles[49][2])

    const flat: Candle[] = [[0, 100, 100, 100, 100, 10]]
    const flatFit = fitAutoPriceRange(flat, 0, 5, 'log')
    expect(flatFit.priceLow).toBeGreaterThan(0)
    expect(flatFit.priceHigh).toBeGreaterThan(flatFit.priceLow)

    const emptyFit = fitAutoPriceRange([], 0, 10, 'linear')
    expect(emptyFit.priceHigh).toBeGreaterThan(emptyFit.priceLow)

    const reset = resetAutoY(makeViewport({ yMode: 'manual' }), candles)
    expect(reset.yMode).toBe('auto')
    const timeReset = resetTimeViewport(200, 900)
    expect(timeReset.followNow).toBe(true)
    expect(timeReset.rightBar).toBeGreaterThan(199)

    // Sanitizing linear -> log switch with manual non-positive bounds
    const negLow = sanitizeLogViewport(
      makeViewport({ priceLow: -50, priceHigh: 200, yMode: 'manual', scaleMode: 'log' }),
      candles,
    )
    expect(negLow.priceLow).toBeGreaterThan(0)
    expect(negLow.priceHigh).toBeGreaterThan(negLow.priceLow)

    const bothNeg = sanitizeLogViewport(
      makeViewport({ priceLow: -100, priceHigh: -10, yMode: 'manual', scaleMode: 'log' }),
      candles,
    )
    expect(bothNeg.priceLow).toBeGreaterThan(0)
    expect(bothNeg.priceHigh).toBeGreaterThan(bothNeg.priceLow)
  })
})

describe('magnet', () => {
  const candles: Candle[] = [
    [0, 110, 130, 90, 120, 50], // bar 0: high 130, close 120, open 110, low 90
    [5, 120, 140, 100, 115, 60],
  ]
  const vp = makeViewport({ leftBar: -1, rightBar: 5, priceLow: 80, priceHigh: 150 })
  const xBar0 = barToX(0, vp.leftBar, vp.rightBar, GEOM.plotWidth)
  const yOf = (price: number) =>
    priceToY(price, vp.priceLow, vp.priceHigh, GEOM.priceTop, GEOM.priceBottom, 'linear')

  it('snaps to top wick (high) and bottom wick (low) when magnet is enabled', () => {
    const nearHigh = snapToCandleWick(xBar0 + 2, yOf(128), candles, vp, GEOM, true)
    expect(nearHigh.snapped).toBe(true)
    expect(nearHigh.target).toBe('high')
    expect(nearHigh.price).toBe(130)
    expect(nearHigh.time).toBe(0)

    const nearLow = snapToCandleWick(xBar0 - 1, yOf(93), candles, vp, GEOM, true)
    expect(nearLow.snapped).toBe(true)
    expect(nearLow.target).toBe('low')
    expect(nearLow.price).toBe(90)
  })

  it('snaps to body edge only when within 6px and strictly closer than either wick', () => {
    const yClose = yOf(120)
    const onClose = snapToCandleWick(xBar0, yClose + 2, candles, vp, GEOM, true)
    expect(onClose.snapped).toBe(true)
    expect(onClose.target).toBe('close')
    expect(onClose.price).toBe(120)

    // 10px away from close (> 6px threshold) falls back to nearest wick (high = 130)
    const farFromClose = snapToCandleWick(xBar0, yClose - 10, candles, vp, GEOM, true)
    expect(farFromClose.snapped).toBe(true)
    expect(farFromClose.target).toBe('high')
    expect(farFromClose.price).toBe(130)
  })

  it('returns raw unsnapped pointer when disabled or outside candle bounds', () => {
    const disabled = snapToCandleWick(xBar0, yOf(128), candles, vp, GEOM, false)
    expect(disabled.snapped).toBe(false)
    expect(disabled.price).toBeCloseTo(128, 3)

    const xFuture = barToX(4, vp.leftBar, vp.rightBar, GEOM.plotWidth)
    const outOfBounds = snapToCandleWick(xFuture, yOf(120), candles, vp, GEOM, true)
    expect(outOfBounds.snapped).toBe(false)
  })
})

describe('drawings', () => {
  const candles = makeCandles(100, 0, 5, 100)
  const ctx: DrawingContext = {
    candles,
    viewport: makeViewport({ leftBar: 0, rightBar: 80, priceLow: 90, priceHigh: 150 }),
    geom: GEOM,
    stepMin: 5,
    decimals: 2,
    mode: 'practice',
  }

  it('creates isolated default styles with complete Fib and Gann level sets', () => {
    const fibA = createDefaultStyle('fibonacci')
    const fibB = createDefaultStyle('fibonacci')
    expect(fibA.levels?.length).toBe(DEFAULT_FIB_LEVELS.length)
    fibA.levels![0].enabled = false
    expect(fibB.levels![0].enabled).toBe(true)

    const gann = createDefaultStyle('gann_box')
    expect(gann.priceLevels?.length).toBe(DEFAULT_GANN_PRICE_LEVELS.length)
    expect(gann.timeLevels?.length).toBe(DEFAULT_GANN_PRICE_LEVELS.length)
  })

  it('prioritizes handles over bodies, skips hidden drawings, and blocks dragging locked ones', () => {
    const rect: Drawing = {
      id: 'r1',
      symbol: 'BTCUSDT',
      tool: 'rectangle',
      points: [
        { time: 50, price: 130 },
        { time: 150, price: 110 },
      ],
      style: createDefaultStyle('rectangle'),
    }
    const handles = getDrawingHandles(rect, ctx)
    expect(handles.map((h) => h.id)).toEqual(['tl', 't', 'tr', 'r', 'br', 'b', 'bl', 'l'])

    const tl = handles[0]
    const handleHit = hitTestDrawings([rect], tl.x + 1, tl.y + 1, ctx, rect.id)
    expect(handleHit).toEqual({ drawingId: 'r1', part: 'handle', handleId: 'tl' })

    const center = {
      x: (handles[0].x + handles[4].x) / 2,
      y: (handles[0].y + handles[4].y) / 2,
    }
    const bodyHit = hitTestDrawings([rect], center.x, center.y, ctx, null)
    expect(bodyHit).toEqual({ drawingId: 'r1', part: 'body' })

    const hiddenRect: Drawing = { ...rect, style: { ...rect.style, hidden: true } }
    expect(hitTestDrawings([hiddenRect], center.x, center.y, ctx, null)).toBeNull()

    const lockedRect: Drawing = { ...rect, style: { ...rect.style, locked: true } }
    expect(canDragDrawing(lockedRect)).toBe(false)
    // Locked drawing can still be clicked to select & unlock, but does not return a drag handle
    expect(hitTestDrawings([lockedRect], tl.x, tl.y, ctx, lockedRect.id)).toEqual({
      drawingId: 'r1',
      part: 'body',
    })
  })

  it('supports Shift 45-degree angle lock on trendlines and whole-shape translation', () => {
    const origin = { x: 100, y: 100 }
    const snappedHorizontal = snapAngle45(origin, { x: 200, y: 112 })
    expect(snappedHorizontal.y).toBeCloseTo(100, 5)
    const snapped45 = snapAngle45(origin, { x: 200, y: 190 })
    expect(Math.abs(snapped45.x - origin.x)).toBeCloseTo(Math.abs(snapped45.y - origin.y), 5)

    const trend: Drawing = {
      id: 't1',
      symbol: 'BTCUSDT',
      tool: 'trend',
      points: [
        { time: 50, price: 110 },
        { time: 150, price: 120 },
      ],
      style: createDefaultStyle('trend'),
    }
    const lockedPts = applyHandleDrag(trend, 'p1', { time: 200, price: 111 }, ctx, true)
    const s0 = anchorToScreen(lockedPts[0], ctx)
    const s1 = anchorToScreen(lockedPts[1], ctx)
    expect(Math.abs(s1.y - s0.y)).toBeLessThan(1)

    const moved = translateDrawing(trend, 10, 0, ctx)
    expect(moved[0].time).toBe(100)
    expect(moved[1].time).toBe(200)
    expect(moved[0].price).toBeCloseTo(110, 5)
  })

  it('hit-tests ray, extended, horizontal, vertical, and extended rectangle edges accurately', () => {
    const ray: Drawing = {
      id: 'ray1',
      symbol: 'BTCUSDT',
      tool: 'ray',
      points: [
        { time: 100, price: 120 },
        { time: 150, price: 120 },
      ],
      style: createDefaultStyle('ray'),
    }
    const y120 = anchorToScreen({ time: 100, price: 120 }, ctx).y
    const xRightOfRay = anchorToScreen({ time: 300, price: 120 }, ctx).x
    const xLeftOfRay = anchorToScreen({ time: 20, price: 120 }, ctx).x
    expect(hitTestDrawings([ray], xRightOfRay, y120, ctx, null)?.drawingId).toBe('ray1')
    expect(hitTestDrawings([ray], xLeftOfRay, y120, ctx, null)).toBeNull()

    // Toggling extendRight off on a ray stops extending past p1
    const unextendedRay: Drawing = { ...ray, style: { ...ray.style, extendRight: false } }
    expect(hitTestDrawings([unextendedRay], xRightOfRay, y120, ctx, null)).toBeNull()

    // True infinite parametric clipping: ray & extended anchored 590 bars left still render and hit-test
    const longCandles = makeCandles(700, 0, 5, 100)
    const farCtx: DrawingContext = {
      candles: longCandles,
      viewport: makeViewport({ leftBar: 600, rightBar: 680, priceLow: 90, priceHigh: 150 }),
      geom: GEOM,
      stepMin: 5,
      decimals: 2,
      mode: 'practice',
    }
    const farRay: Drawing = {
      id: 'far-ray',
      symbol: 'BTCUSDT',
      tool: 'ray',
      points: [
        { time: 10 * 5, price: 120 },
        { time: 20 * 5, price: 120 },
      ],
      style: createDefaultStyle('ray'),
    }
    const farExtended: Drawing = {
      ...farRay,
      id: 'far-ext',
      tool: 'extended',
      style: createDefaultStyle('extended'),
    }
    const farRayClipped = lineEndpoints(
      anchorToScreen(farRay.points[0], farCtx),
      anchorToScreen(farRay.points[1], farCtx),
      farRay.style,
      GEOM,
    )
    expect(farRayClipped).not.toBeNull()
    expect(farRayClipped![0].x).toBeLessThanOrEqual(0)
    expect(farRayClipped![1].x).toBeGreaterThanOrEqual(GEOM.plotWidth)
    expect(hitTestDrawings([farRay], 400, y120, farCtx, null)?.drawingId).toBe('far-ray')
    expect(hitTestDrawings([farExtended], 400, y120, farCtx, null)?.drawingId).toBe('far-ext')

    // Ray pointing away (leftwards) from visible viewport must clip to null and never false-hit
    const awayRay: Drawing = {
      ...farRay,
      id: 'away-ray',
      points: [
        { time: 20 * 5, price: 120 },
        { time: 10 * 5, price: 120 },
      ],
    }
    expect(
      lineEndpoints(
        anchorToScreen(awayRay.points[0], farCtx),
        anchorToScreen(awayRay.points[1], farCtx),
        awayRay.style,
        GEOM,
      ),
    ).toBeNull()
    expect(hitTestDrawings([awayRay], 400, y120, farCtx, null)).toBeNull()

    // Vertical (dx === 0) inside & outside plot, off-screen diagonal, and coincident anchors
    const extStyle = createDefaultStyle('extended')
    const vertInside = lineEndpoints({ x: 300, y: 100 }, { x: 300, y: 200 }, extStyle, GEOM)
    expect(vertInside).not.toBeNull()
    expect(vertInside![0].x).toBe(300)
    expect(vertInside![1].x).toBe(300)
    expect(vertInside![0].y).toBeCloseTo(GEOM.plotTop - 32, 6)
    expect(vertInside![1].y).toBeCloseTo(GEOM.plotBottom + 32, 6)

    expect(lineEndpoints({ x: -100, y: 100 }, { x: -100, y: 200 }, extStyle, GEOM)).toBeNull()
    expect(
      lineEndpoints({ x: GEOM.plotWidth + 100, y: 100 }, { x: GEOM.plotWidth + 100, y: 200 }, extStyle, GEOM),
    ).toBeNull()

    // Diagonal anchored 500+ bars left (slope -0.1 passes right through plot at x=0, y=500)
    const diagRayStyle = createDefaultStyle('ray')
    const diagClipped = lineEndpoints(
      { x: -5000, y: 1000 },
      { x: -4900, y: 990 },
      diagRayStyle,
      GEOM,
    )
    expect(diagClipped).not.toBeNull()
    expect(diagClipped![0].x).toBeCloseTo(-32, 6)
    expect(diagClipped![0].y).toBeCloseTo(503.2, 5)
    expect(diagClipped![1].x).toBeCloseTo(GEOM.plotWidth + 32, 6)
    expect(diagClipped![1].y).toBeCloseTo(500 - 0.1 * (GEOM.plotWidth + 32), 5)

    // Coincident endpoints return safely without NaN
    const coincident = lineEndpoints({ x: 250, y: 250 }, { x: 250, y: 250 }, extStyle, GEOM)
    expect(coincident).toEqual([
      { x: 250, y: 250 },
      { x: 250, y: 250 },
    ])

    const extended: Drawing = {
      ...ray,
      id: 'ext1',
      tool: 'extended',
      style: createDefaultStyle('extended'),
    }
    expect(hitTestDrawings([extended], xLeftOfRay, y120, ctx, null)?.drawingId).toBe('ext1')
    expect(hitTestDrawings([extended], xRightOfRay, y120, ctx, null)?.drawingId).toBe('ext1')

    const hLine: Drawing = {
      id: 'h1',
      symbol: 'BTCUSDT',
      tool: 'horizontal',
      points: [{ time: 50, price: 135 }],
      style: createDefaultStyle('horizontal'),
    }
    const y135 = anchorToScreen({ time: 50, price: 135 }, ctx).y
    expect(hitTestDrawings([hLine], 40, y135, ctx, null)).toEqual({
      drawingId: 'h1',
      part: 'body',
    })
    const hDragged = applyHandleDrag(hLine, 'p0', { time: 200, price: 142 }, ctx)
    expect(hDragged[0].price).toBe(142)

    const vLine: Drawing = {
      id: 'v1',
      symbol: 'BTCUSDT',
      tool: 'vertical',
      points: [{ time: 100, price: 110 }],
      style: createDefaultStyle('vertical'),
    }
    const x100 = anchorToScreen({ time: 100, price: 110 }, ctx).x
    expect(hitTestDrawings([vLine], x100, 120, ctx, null)).toEqual({
      drawingId: 'v1',
      part: 'body',
    })
    const vDragged = applyHandleDrag(vLine, 'p0', { time: 175, price: 140 }, ctx)
    expect(vDragged[0].time).toBe(175)
    expect(vDragged[0].price).toBe(110)

    const rect: Drawing = {
      id: 'rect-ext',
      symbol: 'BTCUSDT',
      tool: 'rectangle',
      points: [
        { time: 100, price: 130 },
        { time: 150, price: 110 },
      ],
      style: { ...createDefaultStyle('rectangle'), extendRight: true },
    }
    const rectTopDragged = applyHandleDrag(rect, 't', { time: 200, price: 145 }, ctx)
    expect(rectTopDragged[0].price).toBe(145)
    expect(rectTopDragged[1].price).toBe(110)
    expect(rectTopDragged[1].time).toBe(150)

    const xFarRight = anchorToScreen({ time: 350, price: 120 }, ctx).x
    expect(hitTestDrawings([rect], xFarRight, y120, ctx, null)?.drawingId).toBe('rect-ext')

    // Dragging rectangle top-left corner across bottom-right inverts cleanly and stays hit-testable
    const invertedPts = applyHandleDrag(rect, 'tl', { time: 200, price: 95 }, ctx)
    const invertedRect: Drawing = {
      ...rect,
      points: invertedPts,
      style: { ...rect.style, extendRight: false },
    }
    const invertedHandles = getDrawingHandles(invertedRect, ctx)
    expect(invertedHandles).toHaveLength(8)
    const midInv = {
      x: (invertedHandles[0].x + invertedHandles[4].x) / 2,
      y: (invertedHandles[0].y + invertedHandles[4].y) / 2,
    }
    expect(hitTestDrawings([invertedRect], midInv.x, midInv.y, ctx, null)?.drawingId).toBe(
      'rect-ext',
    )
  })

  it('computes Fibonacci and Gann levels in normal and reversed modes', () => {
    const p0 = { time: 50, price: 100 }
    const p1 = { time: 150, price: 200 }
    const fibStyle = createDefaultStyle('fibonacci')
    const normalFib = computeFibLevels(p0, p1, fibStyle)
    const level0 = normalFib.find((l) => l.value === 0)
    const level50 = normalFib.find((l) => l.value === 0.5)
    const level1 = normalFib.find((l) => l.value === 1)
    expect(level0?.price).toBeCloseTo(200, 6)
    expect(level50?.price).toBeCloseTo(150, 6)
    expect(level1?.price).toBeCloseTo(100, 6)

    const reversedFib = computeFibLevels(p0, p1, { ...fibStyle, reverse: true })
    expect(reversedFib.find((l) => l.value === 0)?.price).toBeCloseTo(100, 6)
    expect(reversedFib.find((l) => l.value === 1)?.price).toBeCloseTo(200, 6)

    const gannStyle = createDefaultStyle('gann_box')
    gannStyle.priceLevels![1].enabled = false // disable 0.25
    const gann = computeGannGrid(p0, p1, gannStyle)
    expect(gann.priceLines.some((l) => l.value === 0.25)).toBe(false)
    expect(gann.priceLines.find((l) => l.value === 0.5)?.price).toBeCloseTo(150, 6)
    expect(gann.timeLines.find((l) => l.value === 0.5)?.time).toBeCloseTo(100, 6)

    const gannRev = computeGannGrid(p0, p1, { ...gannStyle, reverse: true })
    expect(gannRev.priceLines.find((l) => l.value === 0)?.price).toBeCloseTo(200, 6)
    expect(gannRev.priceLines.find((l) => l.value === 1)?.price).toBeCloseTo(100, 6)
  })

  it('handles Path multi-vertex editing and arrowhead geometry', () => {
    const path: Drawing = {
      id: 'p1',
      symbol: 'BTCUSDT',
      tool: 'path',
      points: [
        { time: 20, price: 105 },
        { time: 60, price: 125 },
        { time: 110, price: 115 },
      ],
      style: createDefaultStyle('path'),
    }
    const handles = getDrawingHandles(path, ctx)
    expect(handles.map((h) => h.id)).toEqual(['v0', 'v1', 'v2'])

    const updated = applyHandleDrag(path, 'v1', { time: 70, price: 135 }, ctx)
    expect(updated[1]).toEqual({ time: 70, price: 135 })
    expect(updated[0]).toEqual(path.points[0])

    const [wingA, wingB] = computeArrowhead({ x: 0, y: 0 }, { x: 100, y: 0 }, 12)
    expect(wingA.x).toBeCloseTo(wingB.x, 6)
    expect(wingA.y).toBeCloseTo(-wingB.y, 6)
    expect(Math.hypot(100 - wingA.x, wingA.y)).toBeCloseTo(12, 6)
  })

  it('computes Long & Short Position R:R and enforces TP/SL side constraints on handle drag', () => {
    const longPts = createPositionAnchors('long_position', { time: 50, price: 110 }, ctx)
    expect(longPts.length).toBe(3)
    const metrics = computePositionMetrics('long_position', longPts)
    expect(metrics.rr).toBeCloseTo(2, 4)
    expect(metrics.tp).toBeGreaterThan(metrics.entry)
    expect(metrics.sl).toBeLessThan(metrics.entry)

    const longDrawing: Drawing = {
      id: 'lp1',
      symbol: 'BTCUSDT',
      tool: 'long_position',
      points: [
        { time: 50, price: 100 },
        { time: 120, price: 120 },
        { time: 120, price: 90 },
      ],
      style: createDefaultStyle('long_position'),
    }
    // Attempting to drag long TP below entry clamps to entry
    const clampedTp = applyHandleDrag(longDrawing, 'tp', { time: 120, price: 80 }, ctx)
    expect(clampedTp[1].price).toBe(100)

    // Dragging width handle updates both TP and SL right times
    const widened = applyHandleDrag(longDrawing, 'width', { time: 200, price: 105 }, ctx)
    expect(widened[1].time).toBe(200)
    expect(widened[2].time).toBe(200)

    const shortMetrics = computePositionMetrics('short_position', [
      { time: 50, price: 100 },
      { time: 120, price: 80 },
      { time: 120, price: 110 },
    ])
    expect(shortMetrics.reward).toBe(20)
    expect(shortMetrics.risk).toBe(10)
    expect(shortMetrics.rr).toBeCloseTo(2, 6)

    // Positive price floor prevents negative TP/SL during manual linear drags
    const shortDrawing: Drawing = {
      id: 'sp1',
      symbol: 'BTCUSDT',
      tool: 'short_position',
      points: [
        { time: 50, price: 100 },
        { time: 120, price: 80 },
        { time: 120, price: 110 },
      ],
      style: createDefaultStyle('short_position'),
    }
    expect(applyHandleDrag(shortDrawing, 'tp', { time: 120, price: -50 }, ctx)[1].price).toBeGreaterThan(
      0,
    )
    expect(applyHandleDrag(longDrawing, 'sl', { time: 120, price: -50 }, ctx)[2].price).toBeGreaterThan(
      0,
    )

    // Log-scale default anchors remain strictly positive and balanced in pixel space
    const logCtx: DrawingContext = {
      ...ctx,
      viewport: makeViewport({ priceLow: 10, priceHigh: 1000, scaleMode: 'log' }),
    }
    const logShortPts = createPositionAnchors('short_position', { time: 50, price: 20 }, logCtx)
    expect(logShortPts[1].price).toBeGreaterThan(0)
    expect(logShortPts[1].price).toBeLessThan(20)
    expect(logShortPts[2].price).toBeGreaterThan(20)
    const entryY = anchorToScreen(logShortPts[0], logCtx).y
    const tpY = anchorToScreen(logShortPts[1], logCtx).y
    const slY = anchorToScreen(logShortPts[2], logCtx).y
    expect(Math.abs(tpY - entryY) / Math.abs(entryY - slY)).toBeCloseTo(2, 3)
  })

  it('tracks immutable snapshots in DrawingHistory undo/redo stack', () => {
    const d1: Drawing = {
      id: 'd1',
      symbol: 'BTCUSDT',
      tool: 'horizontal',
      points: [{ time: 0, price: 100 }],
      style: createDefaultStyle('horizontal'),
    }
    const d2: Drawing = { ...d1, id: 'd2', points: [{ time: 0, price: 110 }] }

    const history = new DrawingHistory([], 5)
    expect(history.canUndo).toBe(false)
    history.push([d1])
    history.push([d1, d2])
    expect(history.canUndo).toBe(true)
    expect(history.canRedo).toBe(false)

    const back = history.undo()
    expect(back?.map((d) => d.id)).toEqual(['d1'])
    expect(history.canRedo).toBe(true)

    // Mutating returned snapshot must not corrupt stored history
    back![0].points[0].price = 999
    expect(history.current?.[0].points[0].price).toBe(100)

    const fwd = history.redo()
    expect(fwd?.map((d) => d.id)).toEqual(['d1', 'd2'])

    // Pushing after undo discards forward branch
    history.undo()
    history.push([d2])
    expect(history.canRedo).toBe(false)
    expect(history.current?.map((d) => d.id)).toEqual(['d2'])

    // Respects max capacity eviction and clear()
    const capped = new DrawingHistory([], 2)
    capped.push([d1])
    capped.push([d2])
    expect(capped.undo()?.map((d) => d.id)).toEqual(['d1'])
    expect(capped.canUndo).toBe(false)
    capped.clear()
    expect(capped.current).toBeNull()
  })
})

describe('overlays', () => {
  const vp = makeViewport({ priceLow: 80, priceHigh: 140 })
  const yOf = (price: number) =>
    priceToY(price, vp.priceLow, vp.priceHigh, GEOM.priceTop, GEOM.priceBottom, 'linear')

  const position: ChartPosition = {
    id: 'pos-1',
    symbol: 'BTCUSDT',
    side: 'long',
    margin: 500,
    leverage: 10,
    qty: 50,
    entryPrice: 100,
    liqPrice: 90.5,
    tpPrice: 120,
    slPrice: 95,
    unrealizedPnl: 250,
    roePct: 50,
  }

  const order: ChartOrder = {
    id: 'ord-1',
    symbol: 'BTCUSDT',
    side: 'short',
    margin: 400,
    leverage: 5,
    limitPrice: 130,
    tpPrice: 112,
    slPrice: 136,
  }

  it('hit-tests position TP, SL, close button, and limit order entry/TP/SL/cancel', () => {
    const tpHit = hitTestOverlays(200, yOf(120), [position], [], vp, GEOM)
    expect(tpHit).toEqual({ kind: 'position_tp', id: 'pos-1', price: 120 })

    const slHit = hitTestOverlays(200, yOf(95), [position], [], vp, GEOM)
    expect(slHit).toEqual({ kind: 'position_sl', id: 'pos-1', price: 95 })

    // Right end of entry pill holds the [×] close button (right edge is plotWidth - 10)
    const closeHit = hitTestOverlays(GEOM.plotWidth - 18, yOf(100), [position], [], vp, GEOM)
    expect(closeHit).toEqual({ kind: 'position_close', id: 'pos-1', price: 100 })

    const limitHit = hitTestOverlays(200, yOf(130), [], [order], vp, GEOM)
    expect(limitHit).toEqual({ kind: 'order_entry', id: 'ord-1', price: 130 })

    const cancelHit = hitTestOverlays(GEOM.plotWidth - 18, yOf(130), [], [order], vp, GEOM)
    expect(cancelHit).toEqual({ kind: 'order_cancel', id: 'ord-1', price: 130 })

    const orderTpHit = hitTestOverlays(200, yOf(112), [], [order], vp, GEOM)
    expect(orderTpHit).toEqual({ kind: 'order_tp', id: 'ord-1', price: 112 })

    const orderSlHit = hitTestOverlays(200, yOf(136), [], [order], vp, GEOM)
    expect(orderSlHit).toEqual({ kind: 'order_sl', id: 'ord-1', price: 136 })
  })

  it('computes projected PnL, liquidation floor, and Risk/Reward accurately', () => {
    const tpProj = projectPositionPnl('long', 100, 120, 50, 500)
    expect(tpProj.pnl).toBeCloseTo(1000, 6)
    expect(tpProj.roePct).toBeCloseTo(200, 6)

    // Loss cannot exceed isolated margin
    const liqFloor = projectPositionPnl('long', 100, 50, 50, 500)
    expect(liqFloor.pnl).toBe(-500)
    expect(liqFloor.roePct).toBe(-100)

    const shortOrderTp = projectOrderPnl('short', 200, 180, 400, 5)
    expect(shortOrderTp.pnl).toBeCloseTo(200, 6)
    expect(shortOrderTp.roePct).toBeCloseTo(50, 6)

    expect(computeRiskReward('long', 100, 120, 95)).toBeCloseTo(4, 6)
    expect(computeRiskReward('short', 100, 80, 110)).toBeCloseTo(2, 6)
    expect(computeRiskReward('long', 100, 90, 95)).toBeNull()
    expect(computeRiskReward('long', 100, 120, null)).toBeNull()
  })

  it('clamps dragged position TP/SL and pending limit order legs to valid backend bounds', () => {
    const candles: Candle[] = [[0, 102, 106, 100, 105, 50]]
    const shortPos: ChartPosition = {
      ...position,
      id: 'pos-short',
      side: 'short',
      entryPrice: 110,
      tpPrice: 95,
      slPrice: 115,
    }
    const longOrd: ChartOrder = {
      id: 'ord-long',
      symbol: 'BTCUSDT',
      side: 'long',
      margin: 300,
      leverage: 5,
      limitPrice: 100,
      tpPrice: 115,
      slPrice: 90,
    }
    const clampCtx = {
      positions: [position, shortPos],
      orders: [order, longOrd],
      decimals: 2,
      candles,
    }

    // Open Long validated against latest close (105) with minTick 0.01
    expect(clampOverlayDragPrice({ kind: 'position_tp', id: 'pos-1' }, 99, clampCtx)).toBeCloseTo(
      105.01,
      6,
    )
    expect(clampOverlayDragPrice({ kind: 'position_sl', id: 'pos-1' }, 110, clampCtx)).toBeCloseTo(
      104.99,
      6,
    )
    expect(clampOverlayDragPrice({ kind: 'position_sl', id: 'pos-1' }, -20, clampCtx)).toBeGreaterThan(
      0,
    )

    // Open Short validated against latest close (105)
    expect(
      clampOverlayDragPrice({ kind: 'position_tp', id: 'pos-short' }, 120, clampCtx),
    ).toBeCloseTo(104.99, 6)
    expect(
      clampOverlayDragPrice({ kind: 'position_sl', id: 'pos-short' }, 90, clampCtx),
    ).toBeCloseTo(105.01, 6)

    // Pending Long limit order enforces sl < limit < tp
    expect(
      clampOverlayDragPrice({ kind: 'order_entry', id: 'ord-long' }, 130, clampCtx),
    ).toBeCloseTo(114.99, 6)
    expect(
      clampOverlayDragPrice({ kind: 'order_entry', id: 'ord-long' }, 80, clampCtx),
    ).toBeCloseTo(90.01, 6)
    expect(clampOverlayDragPrice({ kind: 'order_tp', id: 'ord-long' }, 95, clampCtx)).toBeCloseTo(
      100.01,
      6,
    )
    expect(clampOverlayDragPrice({ kind: 'order_sl', id: 'ord-long' }, 105, clampCtx)).toBeCloseTo(
      99.99,
      6,
    )

    // Pending Short limit order enforces tp < limit < sl (tp=112, limit=130, sl=136)
    expect(clampOverlayDragPrice({ kind: 'order_entry', id: 'ord-1' }, 100, clampCtx)).toBeCloseTo(
      112.01,
      6,
    )
    expect(clampOverlayDragPrice({ kind: 'order_entry', id: 'ord-1' }, 150, clampCtx)).toBeCloseTo(
      135.99,
      6,
    )
    expect(clampOverlayDragPrice({ kind: 'order_tp', id: 'ord-1' }, 140, clampCtx)).toBeCloseTo(
      129.99,
      6,
    )
    expect(clampOverlayDragPrice({ kind: 'order_sl', id: 'ord-1' }, 120, clampCtx)).toBeCloseTo(
      130.01,
      6,
    )
  })

  it('staggers overlapping pills and close buttons cleanly for multiple simultaneous positions', () => {
    const stacked: ChartPosition[] = [
      { ...position, id: 'p1', entryPrice: 100, tpPrice: 120, slPrice: 92 },
      { ...position, id: 'p2', entryPrice: 100, tpPrice: 120, slPrice: 92 },
      { ...position, id: 'p3', entryPrice: 100, tpPrice: 120, slPrice: 92 },
    ]
    const items = computeOverlayItems(stacked, [], vp, GEOM)
    const entries = items.filter((item) => item.kind === 'entry')
    const tps = items.filter((item) => item.kind === 'position_tp')
    expect(entries).toHaveLength(3)
    expect(tps).toHaveLength(3)

    // Every pair of staggered entry pills + close rects must be strictly non-overlapping
    for (let i = 0; i < entries.length; i++) {
      const aLeft = entries[i].pillRect.x
      const aRight = entries[i].closeRect!.x + entries[i].closeRect!.w
      for (let j = i + 1; j < entries.length; j++) {
        const bLeft = entries[j].pillRect.x
        const bRight = entries[j].closeRect!.x + entries[j].closeRect!.w
        expect(aRight <= bLeft || bRight <= aLeft).toBe(true)
      }
      const closeCenterX = entries[i].closeRect!.x + entries[i].closeRect!.w / 2
      const closeCenterY = entries[i].closeRect!.y + entries[i].closeRect!.h / 2
      expect(hitTestOverlays(closeCenterX, closeCenterY, stacked, [], vp, GEOM)).toEqual({
        kind: 'position_close',
        id: entries[i].id,
        price: 100,
      })
    }

    // Clicking each staggered TP pill hits its exact position ID
    for (const tp of tps) {
      const hit = hitTestOverlays(
        tp.pillRect.x + tp.pillRect.w / 2,
        tp.pillRect.y + tp.pillRect.h / 2,
        stacked,
        [],
        vp,
        GEOM,
      )
      expect(hit).toEqual({ kind: 'position_tp', id: tp.id, price: 120 })
    }
  })

  it('paints actively dragged overlay axis badge last so it stays on top of sibling badges', () => {
    const paintedLabels: string[] = []
    const noop = () => {}
    const spyCtx = {
      save: noop,
      restore: noop,
      beginPath: noop,
      roundRect: noop,
      fill: noop,
      stroke: noop,
      fillText: (text: string) => {
        paintedLabels.push(text)
      },
    } as unknown as CanvasRenderingContext2D

    // Position has entry=100, tp=120, sl=95; dragging tp to 122 must paint '122.00' LAST (after '95.00')
    renderOverlayAxisBadges(spyCtx, [position], [], vp, GEOM, 2, {
      kind: 'position_tp',
      id: 'pos-1',
      price: 122,
    })
    expect(paintedLabels).toEqual(['100.00', '95.00', '122.00'])
  })
})

interface Harness {
  engine: TradingChartEngine
  emitCanvas: (type: string, event: Record<string, unknown>) => void
  emitWindow: (type: string, event: Record<string, unknown>) => void
  flushRaf: () => void
  resolveFonts: () => Promise<void>
  rejectFonts: (err: Error) => Promise<void>
  paintCount: () => number
  axisLabels: () => string[]
  headerLabels: () => string[]
  lowestBarY: () => number
  arcCount: () => number
  cursor: () => string
  resetDraws: () => void
  restore: () => void
}

function createEngineHarness(callbacks: ConstructorParameters<typeof TradingChartEngine>[1]): Harness {
  const canvasListeners = new Map<string, Set<(e: unknown) => void>>()
  const windowListeners = new Map<string, Set<(e: unknown) => void>>()
  let rafCallbacks: Array<() => void> = []
  let nextRafId = 1
  let paints = 0
  let drawnAxisLabels: string[] = []
  let drawnHeaderLabels: string[] = []
  let lowestBarY = 0
  let drawnArcs = 0
  let resolveFontsFn: (() => void) | null = null
  let rejectFontsFn: ((err: Error) => void) | null = null

  const fontsPromise = new Promise<void>((resolve, reject) => {
    resolveFontsFn = resolve
    rejectFontsFn = reject
  })

  const noop = () => {}
  const fakeCtx = {
    setTransform: noop,
    clearRect: () => {
      paints += 1
      drawnAxisLabels = []
      drawnHeaderLabels = []
      lowestBarY = 0
      drawnArcs = 0
    },
    fillRect: noop,
    strokeRect: noop,
    beginPath: noop,
    moveTo: noop,
    lineTo: noop,
    closePath: noop,
    arc: () => {
      drawnArcs += 1
    },
    rect: noop,
    roundRect: noop,
    stroke: noop,
    fill: noop,
    clip: noop,
    save: noop,
    restore: noop,
    setLineDash: noop,
    fillText: (text: string, x: number, y: number) => {
      if (x > GEOM.plotWidth) drawnAxisLabels.push(text)
      else if (y < GEOM.plotTop) drawnHeaderLabels.push(text)
    },
    measureText: (text: string) => ({ width: text.length * 7 }),
  }

  const fakeCanvas = {
    clientWidth: 1000,
    clientHeight: 600,
    width: 1000,
    height: 600,
    style: { cursor: 'default' },
    getContext: () => fakeCtx,
    setPointerCapture: noop,
    addEventListener: (type: string, fn: (e: unknown) => void) => {
      if (!canvasListeners.has(type)) canvasListeners.set(type, new Set())
      canvasListeners.get(type)!.add(fn)
    },
    removeEventListener: (type: string, fn: (e: unknown) => void) => {
      canvasListeners.get(type)?.delete(fn)
    },
  }

  class FakeResizeObserver {
    observe = noop
    disconnect = noop
  }

  class FakePath2D {
    rect = (_x: number, y: number, _w: number, h: number) => {
      lowestBarY = Math.max(lowestBarY, y + h)
    }
  }

  const fakeWindow = {
    devicePixelRatio: 1,
    addEventListener: (type: string, fn: (e: unknown) => void) => {
      if (!windowListeners.has(type)) windowListeners.set(type, new Set())
      windowListeners.get(type)!.add(fn)
    },
    removeEventListener: (type: string, fn: (e: unknown) => void) => {
      windowListeners.get(type)?.delete(fn)
    },
  }

  const fakeDocument = {
    fonts: { load: () => fontsPromise },
  }

  vi.stubGlobal('window', fakeWindow)
  vi.stubGlobal('document', fakeDocument)
  vi.stubGlobal('ResizeObserver', FakeResizeObserver)
  vi.stubGlobal('Path2D', FakePath2D)
  vi.stubGlobal('getComputedStyle', () => ({ getPropertyValue: () => '' }))
  vi.stubGlobal('requestAnimationFrame', (cb: () => void) => {
    rafCallbacks.push(cb)
    return nextRafId++
  })
  vi.stubGlobal('cancelAnimationFrame', () => {
    rafCallbacks = []
  })

  const engine = new TradingChartEngine(fakeCanvas as unknown as HTMLCanvasElement, callbacks)

  return {
    engine,
    emitCanvas: (type, event) => {
      for (const fn of canvasListeners.get(type) ?? []) fn(event)
    },
    emitWindow: (type, event) => {
      for (const fn of windowListeners.get(type) ?? []) fn(event)
    },
    flushRaf: () => {
      const pending = rafCallbacks
      rafCallbacks = []
      for (const cb of pending) cb()
    },
    resolveFonts: async () => {
      resolveFontsFn?.()
      await Promise.resolve()
      await Promise.resolve()
    },
    rejectFonts: async (err: Error) => {
      rejectFontsFn?.(err)
      await Promise.resolve()
      await Promise.resolve()
    },
    paintCount: () => paints,
    axisLabels: () => [...drawnAxisLabels],
    headerLabels: () => [...drawnHeaderLabels],
    lowestBarY: () => lowestBarY,
    arcCount: () => drawnArcs,
    cursor: () => fakeCanvas.style.cursor,
    resetDraws: () => {
      drawnAxisLabels = []
      drawnArcs = 0
    },
    restore: () => {
      engine.destroy()
      vi.unstubAllGlobals()
    },
  }
}

function makeScene(overrides: Partial<ChartScene> = {}): ChartScene {
  const candles = overrides.candles ?? makeCandles(80, 0, 5, 100)
  const lastTime = candles.length > 0 ? candles[candles.length - 1][0] : 0
  return {
    symbol: 'BTCUSDT',
    symbolLabel: 'BTCUSDT',
    timeframe: '5m',
    mode: 'practice',
    candles,
    decimals: 2,
    nowTime: lastTime,
    positions: [],
    orders: [],
    drawings: [],
    selectedDrawingId: null,
    activeTool: 'cursor',
    magnetEnabled: false,
    pickMode: null,
    ...overrides,
  }
}

describe('TradingChartEngine', () => {
  const activeHarnesses: Harness[] = []

  afterEach(() => {
    while (activeHarnesses.length > 0) {
      activeHarnesses.pop()!.restore()
    }
  })

  function mount(callbacks: ConstructorParameters<typeof TradingChartEngine>[1] = {}): Harness {
    const h = createEngineHarness(callbacks)
    activeHarnesses.push(h)
    return h
  }

  it('keeps candles pinned on left-edge prepend while followNow is true, and advances on right append', () => {
    const h = mount()
    const initial = makeCandles(80, 1000, 5, 100)
    h.engine.setScene(makeScene({ candles: initial }))
    const vpBefore = h.engine.getViewport()
    expect(vpBefore.followNow).toBe(true)

    // Prepend 100 older candles (same last timestamp)
    const older = makeCandles(100, 500, 5, 80)
    const prepended = [...older, ...initial]
    h.engine.setScene(makeScene({ candles: prepended }))
    const vpAfterPrepend = h.engine.getViewport()
    expect(vpAfterPrepend.leftBar).toBeCloseTo(vpBefore.leftBar + 100, 5)
    expect(vpAfterPrepend.rightBar).toBeCloseTo(vpBefore.rightBar + 100, 5)

    // Append 1 newer candle at the right edge -> followNow advances rightBar
    const last = prepended[prepended.length - 1]
    const appended: Candle[] = [...prepended, [last[0] + 5, 140, 145, 138, 142, 120]]
    h.engine.setScene(makeScene({ candles: appended }))
    const vpAfterAppend = h.engine.getViewport()
    expect(vpAfterAppend.rightBar).toBeGreaterThan(vpAfterPrepend.rightBar)
  })

  it('shows a volume strip and value only for markets that have volume', () => {
    const h = mount()
    const candles = makeCandles(80, 0, 5, 100)
    const paint = (scene: ChartScene) => {
      h.engine.setScene(scene)
      h.flushRaf()
    }

    paint(makeScene({ candles }))
    expect(h.headerLabels()).toContain('V')
    expect(h.lowestBarY()).toBeCloseTo(GEOM.plotBottom, 5)

    // No volume at all: no "V 0.0", and the candles use the room of the empty strip.
    const withoutVolume = candles.map(([t, o, hi, l, c]): Candle => [t, o, hi, l, c, 0])
    paint(makeScene({ symbol: 'XAUUSD', candles: withoutVolume }))
    expect(h.headerLabels()).toContain('C')
    expect(h.headerLabels()).not.toContain('V')
    expect(h.lowestBarY()).toBeGreaterThan(GEOM.priceBottom)
    expect(h.lowestBarY()).toBeLessThan(GEOM.plotBottom)

    paint(makeScene({ candles }))
    expect(h.headerLabels()).toContain('V')

    // One quiet candle in a market with volume still reads as a real zero.
    paint(makeScene({ candles: [...candles.slice(0, -1), withoutVolume[79]] }))
    expect(h.headerLabels()).toContain('V')
  })

  it('sanitizes linear -> log transition when yMode is manual with priceLow <= 0', () => {
    const h = mount()
    h.engine.setScene(makeScene({ candles: makeCandles(60, 0, 5, 100) }))
    // Drag price axis strongly downwards to expand linear range below zero
    h.emitCanvas('pointerdown', { button: 0, offsetX: 960, offsetY: 200, pointerId: 1 })
    h.emitCanvas('pointermove', { offsetX: 960, offsetY: 1600, pointerId: 1 })
    h.emitCanvas('pointerup', { offsetX: 960, offsetY: 1600, pointerId: 1 })
    const manualVp = h.engine.getViewport()
    expect(manualVp.yMode).toBe('manual')
    expect(manualVp.priceLow).toBeLessThanOrEqual(0)

    h.engine.setScaleMode('log')
    const logVp = h.engine.getViewport()
    expect(logVp.scaleMode).toBe('log')
    expect(logVp.priceLow).toBeGreaterThan(0)
    expect(logVp.priceHigh).toBeGreaterThan(logVp.priceLow)
  })

  it('emits absolute UTC startTs when picking a replay_cut inside an active Replay session', () => {
    const onPickReplayCut = vi.fn()
    const h = mount({ onPickReplayCut })
    const startEpochMin = Date.UTC(2024, 5, 1, 0, 0) / 60_000
    const candles = makeCandles(50, 0, 60, 100)
    h.engine.setScene(
      makeScene({
        mode: 'replay',
        timeframe: '1h',
        candles,
        startEpochMin,
        pickMode: { kind: 'replay_cut' },
      }),
    )
    const vp = h.engine.getViewport()
    const targetX = barToX(10, vp.leftBar, vp.rightBar, GEOM.plotWidth)
    h.emitCanvas('pointerdown', { button: 0, offsetX: targetX, offsetY: 250, pointerId: 1 })
    expect(onPickReplayCut).not.toHaveBeenCalled()
    h.emitCanvas('pointerup', { offsetX: targetX, offsetY: 250, pointerId: 1 })
    expect(onPickReplayCut).toHaveBeenCalledWith(startEpochMin + 10 * 60)
  })

  it('pans and loads older candles while picking a Replay cut without starting playback', () => {
    const onPickReplayCut = vi.fn()
    const onNeedMoreHistory = vi.fn()
    const h = mount({ onPickReplayCut, onNeedMoreHistory })
    const candles = makeCandles(150, 1000, 5)
    const scene = makeScene({ mode: 'replay', candles, hasMoreBefore: true })
    h.engine.setScene(scene)
    h.engine.fitBarRange(22, 122)
    const before = h.engine.getViewport()

    h.engine.setScene({ ...scene, pickMode: { kind: 'replay_cut' } })
    expect(h.engine.getViewport()).toEqual(before)
    h.emitCanvas('pointerdown', { button: 0, offsetX: 100, offsetY: 250, pointerId: 1 })
    h.emitCanvas('pointermove', { offsetX: 400, offsetY: 250, pointerId: 1 })
    h.emitCanvas('pointerup', { offsetX: 400, offsetY: 250, pointerId: 1 })
    expect(h.engine.getViewport().leftBar).toBeLessThan(before.leftBar)
    expect(onNeedMoreHistory).toHaveBeenCalledWith(candles[0][0])
    expect(onPickReplayCut).not.toHaveBeenCalled()

    // Click a blank area before the loaded bars while the older page is on its way.
    h.emitCanvas('pointerdown', { button: 0, offsetX: 1, offsetY: 250, pointerId: 1 })
    h.emitCanvas('pointerup', { offsetX: 1, offsetY: 250, pointerId: 1 })
    expect(onPickReplayCut).not.toHaveBeenCalled()
  })

  it.each(['long', 'short'] as const)('creates TP and SL by dragging a %s entry line', (side) => {
    const onUpdatePositionTpSl = vi.fn()
    const h = mount({ onUpdatePositionTpSl })
    const candles = makeCandles(60, 0, 5)
    const mark = candles.at(-1)![4]
    const pos: ChartPosition = {
      id: 'exit-drag', symbol: 'BTCUSDT', side, entryPrice: mark, margin: 500,
      leverage: 2, qty: 10, liqPrice: 0, tpPrice: null, slPrice: null,
      unrealizedPnl: 0, roePct: 0,
    }
    h.engine.setScene(makeScene({ candles, positions: [pos] }))
    const { priceLow, priceHigh } = h.engine.getViewport()
    const y = (price: number) =>
      priceToY(price, priceLow, priceHigh, GEOM.priceTop, GEOM.priceBottom, 'linear')
    const above = (mark + priceHigh) / 2
    const below = (mark + priceLow) / 2
    for (const price of [mark, above, below]) {
      h.emitCanvas('pointerdown', { button: 0, offsetX: 150, offsetY: y(mark), pointerId: 1 })
      h.emitCanvas('pointermove', { offsetX: 150, offsetY: y(price), pointerId: 1 })
      h.emitCanvas('pointerup', { offsetX: 150, offsetY: y(price), pointerId: 1 })
    }
    expect(onUpdatePositionTpSl.mock.calls).toEqual([
      ['exit-drag', { [side === 'long' ? 'tpPrice' : 'slPrice']: expect.closeTo(above, 1) }],
      ['exit-drag', { [side === 'long' ? 'slPrice' : 'tpPrice']: expect.closeTo(below, 1) }],
    ])
  })

  it('suppresses spurious update callbacks on click-without-drag and clamps dragged overlay prices', () => {
    const onSelectDrawing = vi.fn()
    const onUpdateDrawing = vi.fn()
    const onUpdatePositionTpSl = vi.fn()
    const h = mount({ onSelectDrawing, onUpdateDrawing, onUpdatePositionTpSl })

    const candles = makeCandles(60, 0, 5, 100)
    const latestClose = candles[candles.length - 1][4]
    const hLine: Drawing = {
      id: 'h-click',
      symbol: 'BTCUSDT',
      tool: 'horizontal',
      points: [{ time: 20, price: latestClose - 5 }],
      style: createDefaultStyle('horizontal'),
    }
    const pos: ChartPosition = {
      id: 'pos-live',
      symbol: 'BTCUSDT',
      side: 'long',
      margin: 500,
      leverage: 10,
      qty: 50,
      entryPrice: latestClose - 2,
      liqPrice: latestClose - 12,
      tpPrice: latestClose + 3,
      slPrice: latestClose - 8,
      unrealizedPnl: 100,
      roePct: 20,
    }
    h.engine.setScene(makeScene({ candles, drawings: [hLine], positions: [pos] }))
    const vp = h.engine.getViewport()
    const yOf = (price: number) =>
      priceToY(price, vp.priceLow, vp.priceHigh, GEOM.priceTop, GEOM.priceBottom, 'linear')

    // Click horizontal line without dragging -> selects, does NOT call onUpdateDrawing
    const lineY = yOf(latestClose - 5)
    h.emitCanvas('pointerdown', { button: 0, offsetX: 150, offsetY: lineY, pointerId: 1 })
    h.emitCanvas('pointerup', { offsetX: 150, offsetY: lineY, pointerId: 1 })
    expect(onSelectDrawing).toHaveBeenCalledWith('h-click')
    expect(onUpdateDrawing).not.toHaveBeenCalled()

    // Click position TP line without dragging -> does NOT call onUpdatePositionTpSl
    const tpY = yOf(pos.tpPrice!)
    h.emitCanvas('pointerdown', { button: 0, offsetX: 150, offsetY: tpY, pointerId: 2 })
    h.emitCanvas('pointerup', { offsetX: 150, offsetY: tpY, pointerId: 2 })
    expect(onUpdatePositionTpSl).not.toHaveBeenCalled()

    // Drag Long TP below latest close -> clamps cleanly to latestClose + 0.01
    const belowMarkY = yOf(latestClose - 10)
    h.emitCanvas('pointerdown', { button: 0, offsetX: 150, offsetY: tpY, pointerId: 3 })
    h.emitCanvas('pointermove', { offsetX: 150, offsetY: belowMarkY, pointerId: 3 })
    h.emitCanvas('pointerup', { offsetX: 150, offsetY: belowMarkY, pointerId: 3 })
    expect(onUpdatePositionTpSl).toHaveBeenCalledTimes(1)
    expect(onUpdatePositionTpSl.mock.calls[0][1].tpPrice).toBeCloseTo(latestClose + 0.01, 5)
  })

  it('re-applies Shift and Ctrl mid-drag without extra pointer movement', () => {
    const onUpdateDrawing = vi.fn()
    const h = mount({ onUpdateDrawing })
    const candles = makeCandles(60, 0, 5, 100)
    const trend: Drawing = {
      id: 't-mod',
      symbol: 'BTCUSDT',
      tool: 'trend',
      points: [
        { time: 50, price: 110 },
        { time: 150, price: 112 },
      ],
      style: createDefaultStyle('trend'),
    }
    h.engine.setScene(
      makeScene({ candles, drawings: [trend], selectedDrawingId: 't-mod' }),
    )
    const vp = h.engine.getViewport()
    const drawCtx: DrawingContext = {
      candles,
      viewport: vp,
      geom: GEOM,
      stepMin: 5,
      decimals: 2,
      mode: 'practice',
    }
    const p0Screen = anchorToScreen(trend.points[0], drawCtx)
    const p1Screen = anchorToScreen(trend.points[1], drawCtx)

    // Drag p1 slightly off-horizontal without Shift, then press Shift mid-drag and release
    h.emitCanvas('pointerdown', {
      button: 0,
      offsetX: p1Screen.x,
      offsetY: p1Screen.y,
      pointerId: 1,
      ctrlKey: false,
      shiftKey: false,
    })
    h.emitCanvas('pointermove', {
      offsetX: p1Screen.x + 60,
      offsetY: p0Screen.y - 10,
      pointerId: 1,
      ctrlKey: false,
      shiftKey: false,
    })
    h.emitWindow('keydown', { key: 'Shift', preventDefault: vi.fn() })
    h.emitCanvas('pointerup', {
      offsetX: p1Screen.x + 60,
      offsetY: p0Screen.y - 10,
      pointerId: 1,
    })

    expect(onUpdateDrawing).toHaveBeenCalledTimes(1)
    const committedPts = onUpdateDrawing.mock.calls[0][1]
    const committedS1 = anchorToScreen(committedPts[1], drawCtx)
    expect(Math.abs(committedS1.y - p0Screen.y)).toBeLessThan(1)

    // Release Shift and test Ctrl wick-magnet mid-drag on horizontal line
    h.emitWindow('keyup', { key: 'Shift' })
    const targetBar = 25
    const targetCandle = candles[targetBar]
    const hLine: Drawing = {
      id: 'h-mag',
      symbol: 'BTCUSDT',
      tool: 'horizontal',
      points: [{ time: targetCandle[0], price: targetCandle[2] + 6 }],
      style: createDefaultStyle('horizontal'),
    }
    h.engine.setScene(makeScene({ candles, drawings: [hLine], selectedDrawingId: 'h-mag' }))
    const hY = anchorToScreen(hLine.points[0], drawCtx).y
    const barX = barToX(targetBar, vp.leftBar, vp.rightBar, GEOM.plotWidth)
    const nearHighY =
      priceToY(targetCandle[2] - 0.3, vp.priceLow, vp.priceHigh, GEOM.priceTop, GEOM.priceBottom, 'linear')

    h.emitCanvas('pointerdown', { button: 0, offsetX: barX, offsetY: hY, pointerId: 2 })
    h.emitCanvas('pointermove', { offsetX: barX, offsetY: nearHighY, pointerId: 2 })
    h.emitWindow('keydown', { key: 'Control', preventDefault: vi.fn() })
    h.emitCanvas('pointerup', { offsetX: barX, offsetY: nearHighY, pointerId: 2 })

    expect(onUpdateDrawing).toHaveBeenCalledTimes(2)
    expect(onUpdateDrawing.mock.calls[1][1][0].price).toBe(targetCandle[2])
  })

  it('handles Delete, Ctrl+Z, Ctrl+Shift+Z, Ctrl+Y shortcuts while ignoring inputs and locked drawings', () => {
    const onDeleteDrawing = vi.fn()
    const onUndo = vi.fn()
    const onRedo = vi.fn()
    const h = mount({ onDeleteDrawing, onUndo, onRedo })

    const unlocked: Drawing = {
      id: 'd-open',
      symbol: 'BTCUSDT',
      tool: 'horizontal',
      points: [{ time: 0, price: 110 }],
      style: createDefaultStyle('horizontal'),
    }
    const locked: Drawing = {
      ...unlocked,
      id: 'd-lock',
      style: { ...createDefaultStyle('horizontal'), locked: true },
    }
    h.engine.setScene(
      makeScene({ drawings: [unlocked, locked], selectedDrawingId: 'd-open' }),
    )

    const prevent = vi.fn()
    h.emitWindow('keydown', { key: 'Delete', preventDefault: prevent })
    expect(onDeleteDrawing).toHaveBeenCalledWith('d-open')
    expect(prevent).toHaveBeenCalled()

    // Locked drawing must not be deleted
    h.engine.setScene(
      makeScene({ drawings: [unlocked, locked], selectedDrawingId: 'd-lock' }),
    )
    h.emitWindow('keydown', { key: 'Backspace', preventDefault: vi.fn() })
    expect(onDeleteDrawing).toHaveBeenCalledTimes(1)

    // Undo / Redo shortcuts
    h.emitWindow('keydown', { key: 'z', ctrlKey: true, shiftKey: false, preventDefault: vi.fn() })
    h.emitWindow('keydown', { key: 'z', ctrlKey: true, shiftKey: true, preventDefault: vi.fn() })
    h.emitWindow('keydown', { key: 'y', ctrlKey: true, shiftKey: false, preventDefault: vi.fn() })
    expect(onUndo).toHaveBeenCalledTimes(1)
    expect(onRedo).toHaveBeenCalledTimes(2)

    // Ignored inside INPUT and contentEditable elements
    h.engine.setScene(makeScene({ drawings: [unlocked], selectedDrawingId: 'd-open' }))
    h.emitWindow('keydown', {
      key: 'Delete',
      target: { tagName: 'INPUT' },
      preventDefault: vi.fn(),
    })
    h.emitWindow('keydown', {
      key: 'z',
      ctrlKey: true,
      target: { tagName: 'DIV', isContentEditable: true },
      preventDefault: vi.fn(),
    })
    expect(onDeleteDrawing).toHaveBeenCalledTimes(1)
    expect(onUndo).toHaveBeenCalledTimes(1)
  })

  it('guards against painting after destroy() including late font resolution', async () => {
    const h = mount()
    h.engine.setScene(makeScene())
    h.flushRaf()
    const before = h.paintCount()
    h.engine.destroy()
    await h.resolveFonts()
    h.flushRaf()
    expect(h.paintCount()).toBe(before)
  })

  it('resets manual viewport and clears active drafts on symbol switch, Replay cut, and Practice reveal', () => {
    const onCreateDrawing = vi.fn()
    const h = mount({ onCreateDrawing })

    // Practice session at scaled ~100 prices, switch Y to manual via price-axis drag
    h.engine.setScene(
      makeScene({
        symbol: 'BTCUSDT',
        mode: 'practice',
        startEpochMin: undefined,
        candles: makeCandles(60, 0, 5, 100),
      }),
    )
    h.emitCanvas('pointerdown', { button: 0, offsetX: 960, offsetY: 200, pointerId: 1 })
    h.emitCanvas('pointermove', { offsetX: 960, offsetY: 360, pointerId: 1 })
    h.emitCanvas('pointerup', { offsetX: 960, offsetY: 360, pointerId: 1 })
    expect(h.engine.getViewport().yMode).toBe('manual')

    // Reveal Practice session: startEpochMin becomes defined & prices jump to real BTC ~65,000
    const revealStart = Date.UTC(2024, 2, 1, 0, 0) / 60_000
    h.engine.setScene(
      makeScene({
        symbol: 'BTCUSDT',
        mode: 'practice',
        startEpochMin: revealStart,
        candles: makeCandles(60, 0, 5, 65_000),
      }),
    )
    const revealedVp = h.engine.getViewport()
    expect(revealedVp.yMode).toBe('auto')
    expect(revealedVp.priceLow).toBeGreaterThan(60_000)
    expect(revealedVp.priceHigh).toBeGreaterThan(65_000)

    // Replay cut moving startEpochMin also resets manual Y cleanly
    h.engine.setScene(
      makeScene({
        symbol: 'BTCUSDT',
        mode: 'replay',
        startEpochMin: revealStart,
        candles: makeCandles(60, 0, 5, 65_000),
      }),
    )
    h.emitCanvas('pointerdown', { button: 0, offsetX: 960, offsetY: 200, pointerId: 2 })
    h.emitCanvas('pointermove', { offsetX: 960, offsetY: 320, pointerId: 2 })
    h.emitCanvas('pointerup', { offsetX: 960, offsetY: 320, pointerId: 2 })
    expect(h.engine.getViewport().yMode).toBe('manual')

    h.engine.setScene(
      makeScene({
        symbol: 'BTCUSDT',
        mode: 'replay',
        startEpochMin: revealStart + 10_000,
        candles: makeCandles(60, 0, 5, 40_000),
      }),
    )
    const cutVp = h.engine.getViewport()
    expect(cutVp.yMode).toBe('auto')
    expect(cutVp.priceHigh).toBeLessThan(50_000)

    // Start a 2-click trendline draft on BTCUSDT, switch symbol to XAUUSD -> draft must clear
    h.engine.setScene(
      makeScene({
        symbol: 'BTCUSDT',
        mode: 'replay',
        startEpochMin: revealStart + 10_000,
        candles: makeCandles(60, 0, 5, 40_000),
        activeTool: 'trend',
      }),
    )
    h.emitCanvas('pointerdown', { button: 0, offsetX: 200, offsetY: 200, pointerId: 3 })
    h.emitCanvas('pointerup', { offsetX: 200, offsetY: 200, pointerId: 3 })

    h.engine.setScene(
      makeScene({
        symbol: 'XAUUSD',
        symbolLabel: 'XAUUSD',
        mode: 'replay',
        startEpochMin: revealStart + 10_000,
        candles: makeCandles(60, 0, 5, 2_300),
        activeTool: 'trend',
      }),
    )
    // First click on XAUUSD should start a brand-new XAUUSD draft, NOT commit the old BTC draft
    h.emitCanvas('pointerdown', { button: 0, offsetX: 300, offsetY: 250, pointerId: 4 })
    h.emitCanvas('pointerup', { offsetX: 300, offsetY: 250, pointerId: 4 })
    expect(onCreateDrawing).not.toHaveBeenCalled()
  })

  it('guards empty candles in replay_cut mode without emitting or throwing', () => {
    const onPickReplayCut = vi.fn()
    const h = mount({ onPickReplayCut })
    h.engine.setScene(
      makeScene({
        mode: 'replay',
        candles: [],
        pickMode: { kind: 'replay_cut' },
      }),
    )
    h.emitCanvas('pointermove', { offsetX: 300, offsetY: 200, pointerId: 1 })
    h.flushRaf()
    h.emitCanvas('pointerdown', { button: 0, offsetX: 300, offsetY: 200, pointerId: 1 })
    h.emitCanvas('pointerup', { offsetX: 300, offsetY: 200, pointerId: 1 })
    expect(onPickReplayCut).not.toHaveBeenCalled()
  })

  it('clears active draft and initializes viewport when switching symbols from an empty-candle scene', () => {
    const onCreateDrawing = vi.fn()
    const h = mount({ onCreateDrawing })

    h.engine.setScene(
      makeScene({
        symbol: 'BTCUSDT',
        candles: [],
        activeTool: 'trend',
      }),
    )
    // Start a 2-click trendline draft while BTCUSDT candles are still empty
    h.emitCanvas('pointerdown', { button: 0, offsetX: 200, offsetY: 200, pointerId: 1 })
    h.emitCanvas('pointerup', { offsetX: 200, offsetY: 200, pointerId: 1 })

    // Switch symbol to XAUUSD with real candles
    h.engine.setScene(
      makeScene({
        symbol: 'XAUUSD',
        symbolLabel: 'XAUUSD',
        candles: makeCandles(60, 0, 5, 2_300),
        activeTool: 'trend',
      }),
    )
    const vp = h.engine.getViewport()
    expect(vp.yMode).toBe('auto')
    expect(vp.priceLow).toBeGreaterThan(2_200)
    expect(vp.priceHigh).toBeGreaterThan(2_300)

    // First click on XAUUSD starts a fresh XAUUSD draft rather than committing the stale BTC draft
    h.emitCanvas('pointerdown', { button: 0, offsetX: 300, offsetY: 250, pointerId: 2 })
    h.emitCanvas('pointerup', { offsetX: 300, offsetY: 250, pointerId: 2 })
    expect(onCreateDrawing).not.toHaveBeenCalled()
  })

  it('paints last-price axis tag before overlay axis badges during full engine paint', () => {
    const h = mount()
    const candles = makeCandles(60, 0, 5, 100)
    const latestClose = candles[candles.length - 1][4]
    const pos: ChartPosition = {
      id: 'pos-z',
      symbol: 'BTCUSDT',
      side: 'long',
      margin: 500,
      leverage: 10,
      qty: 50,
      entryPrice: latestClose - 3,
      liqPrice: latestClose - 15,
      tpPrice: latestClose + 2.5,
      slPrice: latestClose - 7.5,
      unrealizedPnl: 150,
      roePct: 30,
    }
    h.engine.setScene(makeScene({ candles, positions: [pos] }))
    h.flushRaf()

    const labels = h.axisLabels()
    const lastPriceIdx = labels.lastIndexOf(formatPrice(latestClose, 2))
    const tpIdx = labels.lastIndexOf(formatPrice(pos.tpPrice!, 2))
    const slIdx = labels.lastIndexOf(formatPrice(pos.slPrice!, 2))
    expect(lastPriceIdx).toBeGreaterThanOrEqual(0)
    expect(tpIdx).toBeGreaterThan(lastPriceIdx)
    expect(slIdx).toBeGreaterThan(lastPriceIdx)
  })

  it('suppresses hover magnet outside plot bounds and during price/time axis drags', () => {
    const h = mount()
    const candles = makeCandles(60, 0, 5, 100)
    h.engine.setScene(makeScene({ candles, activeTool: 'trend', magnetEnabled: true }))
    const vp = h.engine.getViewport()
    const barX = barToX(25, vp.leftBar, vp.rightBar, GEOM.plotWidth)
    const barY = priceToY(
      candles[25][2],
      vp.priceLow,
      vp.priceHigh,
      GEOM.priceTop,
      GEOM.priceBottom,
      'linear',
    )

    // Inside plot: magnet reticle paints
    h.emitCanvas('pointermove', { offsetX: barX, offsetY: barY, pointerId: 1 })
    h.flushRaf()
    expect(h.arcCount()).toBeGreaterThan(0)

    // Hovering right price axis: magnet suppressed
    h.emitCanvas('pointermove', { offsetX: 960, offsetY: 220, pointerId: 1 })
    h.flushRaf()
    expect(h.arcCount()).toBe(0)

    // Hovering bottom time axis: magnet suppressed
    h.emitCanvas('pointermove', { offsetX: 300, offsetY: 585, pointerId: 1 })
    h.flushRaf()
    expect(h.arcCount()).toBe(0)

    // During price-axis drag (even if pointer crosses plot with Ctrl held): magnet suppressed
    h.emitCanvas('pointerdown', { button: 0, offsetX: 960, offsetY: 220, pointerId: 2, ctrlKey: true })
    h.emitCanvas('pointermove', { offsetX: barX, offsetY: barY, pointerId: 2, ctrlKey: true })
    h.emitWindow('keydown', { key: 'Control', preventDefault: vi.fn() })
    h.flushRaf()
    expect(h.arcCount()).toBe(0)
    h.emitCanvas('pointerup', { offsetX: barX, offsetY: barY, pointerId: 2 })

    // During time-axis drag: magnet suppressed
    h.emitCanvas('pointerdown', { button: 0, offsetX: 300, offsetY: 585, pointerId: 3, ctrlKey: true })
    h.emitCanvas('pointermove', { offsetX: barX, offsetY: barY, pointerId: 3, ctrlKey: true })
    h.emitWindow('keydown', { key: 'Control', preventDefault: vi.fn() })
    h.flushRaf()
    expect(h.arcCount()).toBe(0)
    h.emitCanvas('pointerup', { offsetX: barX, offsetY: barY, pointerId: 3 })
  })

  it('swallows rejected document.fonts.load promises cleanly without unhandled rejections', async () => {
    interface NodeProcessLike {
      on: (event: string, listener: (reason: unknown) => void) => void
      off: (event: string, listener: (reason: unknown) => void) => void
    }
    const proc = (globalThis as { process?: NodeProcessLike }).process
    const unhandled = vi.fn()
    proc?.on('unhandledRejection', unhandled)
    try {
      const h = mount()
      h.engine.setScene(makeScene())
      h.flushRaf()
      const before = h.paintCount()
      await h.rejectFonts(new Error('font load failed'))
      await new Promise((resolve) => setTimeout(resolve, 0))
      h.flushRaf()
      expect(unhandled).not.toHaveBeenCalled()
      expect(h.paintCount()).toBe(before)
    } finally {
      proc?.off('unhandledRejection', unhandled)
    }
  })

  it('disables overlay close buttons, dragging, and hover cursors when readOnlyOverlays is true', () => {
    const pos: ChartPosition = {
      id: 'pos-ro',
      symbol: 'BTCUSDT',
      side: 'long',
      margin: 1000,
      leverage: 5,
      qty: 50,
      entryPrice: 100,
      liqPrice: 80.5,
      tpPrice: 112,
      slPrice: 94,
      unrealizedPnl: 120,
      roePct: 12,
    }
    const vpBase = makeViewport()
    const items = computeOverlayItems([pos], [], vpBase, GEOM, null, true)
    expect(items.length).toBeGreaterThanOrEqual(3)
    for (const item of items) {
      expect(item.closeRect).toBeUndefined()
      expect(item.draggable).toBe(false)
    }
    const tpItem = items.find((i) => i.kind === 'position_tp')!
    expect(
      hitTestOverlays(tpItem.pillRect.x + 5, tpItem.y, [pos], [], vpBase, GEOM, null, true),
    ).toBeNull()

    const onClosePosition = vi.fn()
    const onUpdatePositionTpSl = vi.fn()
    const h = mount({ onClosePosition, onUpdatePositionTpSl })
    h.engine.setScene(makeScene({ positions: [pos], readOnlyOverlays: true }))
    h.flushRaf()
    const vp = h.engine.getViewport()
    const tpY = priceToY(112, vp.priceLow, vp.priceHigh, GEOM.priceTop, GEOM.priceBottom, 'linear')
    h.emitCanvas('pointermove', { offsetX: 500, offsetY: tpY, pointerId: 1 })
    expect(h.cursor()).toBe('crosshair')
    h.emitCanvas('pointerdown', { button: 0, offsetX: 500, offsetY: tpY, pointerId: 1 })
    h.emitCanvas('pointermove', { offsetX: 500, offsetY: tpY - 25, pointerId: 1 })
    h.emitCanvas('pointerup', { offsetX: 500, offsetY: tpY - 25, pointerId: 1 })
    expect(onUpdatePositionTpSl).not.toHaveBeenCalled()
    expect(onClosePosition).not.toHaveBeenCalled()
  })

  it('ignores keyboard shortcuts when a modal <dialog open> is active', () => {
    const onDeleteDrawing = vi.fn()
    const onUndo = vi.fn()
    const onRedo = vi.fn()
    const onSelectDrawing = vi.fn()
    const h = mount({ onDeleteDrawing, onUndo, onRedo, onSelectDrawing })
    const line: Drawing = {
      id: 'd-modal',
      symbol: 'BTCUSDT',
      tool: 'horizontal',
      points: [{ time: 20, price: 105 }],
      style: createDefaultStyle('horizontal'),
    }
    h.engine.setScene(makeScene({ drawings: [line], selectedDrawingId: line.id }))
    h.flushRaf()

    const doc = document as unknown as { querySelector?: (sel: string) => unknown }
    const origQuerySelector = doc.querySelector
    doc.querySelector = (sel: string) => (sel === 'dialog[open]' ? {} : null)
    try {
      h.emitWindow('keydown', { key: 'Delete', preventDefault: vi.fn() })
      h.emitWindow('keydown', { key: 'z', ctrlKey: true, preventDefault: vi.fn() })
      h.emitWindow('keydown', { key: 'y', ctrlKey: true, preventDefault: vi.fn() })
      h.emitWindow('keydown', { key: 'Escape', preventDefault: vi.fn() })
      expect(onDeleteDrawing).not.toHaveBeenCalled()
      expect(onUndo).not.toHaveBeenCalled()
      expect(onRedo).not.toHaveBeenCalled()
      expect(onSelectDrawing).not.toHaveBeenCalled()
    } finally {
      doc.querySelector = origQuerySelector
    }
  })
})
