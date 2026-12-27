import type { Candle, ChartMode, ScaleMode, Timeframe } from './types'

export interface PriceTick {
  price: number
  y: number
  label: string
}

export interface TimeTick {
  barIndex: number
  x: number
  time: number
  label: string
  isMajor: boolean
}

const LOG_FLOOR = 1e-9
const MAX_EXP = 35
const MIN_TICK_GAP_Y = 38
const UTC_MIN_TICK_SPACING = 86
const PRACTICE_MIN_TICK_SPACING = 112
const MINUTE_MS = 60_000
const DAY_MIN = 1440

const MONTHS_SHORT = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
] as const

const pad2 = (n: number): string => String(Math.trunc(n)).padStart(2, '0')

export function timeToBar(candles: readonly Candle[], time: number, stepMin: number): number {
  const safeStep = Math.max(1, stepMin)
  const count = candles.length
  if (count === 0) return time / safeStep

  const firstTime = candles[0][0]
  if (time <= firstTime) return (time - firstTime) / safeStep

  const lastIdx = count - 1
  const lastTime = candles[lastIdx][0]
  if (time >= lastTime) return lastIdx + (time - lastTime) / safeStep

  let lo = 0
  let hi = lastIdx
  while (lo + 1 < hi) {
    const mid = (lo + hi) >>> 1
    if (candles[mid][0] <= time) lo = mid
    else hi = mid
  }

  const t0 = candles[lo][0]
  if (t0 === time) return lo
  const t1 = candles[lo + 1][0]
  if (t1 <= t0) return lo
  return lo + (time - t0) / (t1 - t0)
}

export function barToTime(candles: readonly Candle[], barIndex: number, stepMin: number): number {
  const safeStep = Math.max(1, stepMin)
  const count = candles.length
  if (count === 0) return barIndex * safeStep

  if (barIndex <= 0) return candles[0][0] + barIndex * safeStep

  const lastIdx = count - 1
  if (barIndex >= lastIdx) return candles[lastIdx][0] + (barIndex - lastIdx) * safeStep

  const lo = Math.floor(barIndex)
  const frac = barIndex - lo
  if (frac === 0) return candles[lo][0]
  return candles[lo][0] + frac * (candles[lo + 1][0] - candles[lo][0])
}

export function barToX(
  barIndex: number,
  leftBar: number,
  rightBar: number,
  plotWidth: number,
): number {
  const span = Math.max(1e-6, rightBar - leftBar)
  return ((barIndex - leftBar) / span) * plotWidth
}

export function xToBar(
  x: number,
  leftBar: number,
  rightBar: number,
  plotWidth: number,
): number {
  const width = Math.max(1, plotWidth)
  return leftBar + (x / width) * (rightBar - leftBar)
}

function safeLogBounds(low: number, high: number): [logLow: number, logHigh: number] {
  const safeLow = Math.max(LOG_FLOOR, Number.isFinite(low) ? low : LOG_FLOOR)
  const safeHigh = Math.max(safeLow * (1 + 1e-9), Number.isFinite(high) ? high : safeLow * 2)
  return [Math.log(safeLow), Math.log(safeHigh)]
}

export function priceToY(
  price: number,
  low: number,
  high: number,
  top: number,
  bottom: number,
  scaleMode: ScaleMode,
): number {
  const height = bottom - top
  if (height <= 0 || !Number.isFinite(price)) return top

  if (scaleMode === 'log') {
    const [logLow, logHigh] = safeLogBounds(low, high)
    const safePrice = Math.max(LOG_FLOOR, price)
    return top + ((logHigh - Math.log(safePrice)) / (logHigh - logLow)) * height
  }

  const span = Math.max(1e-12, high - low)
  return top + ((high - price) / span) * height
}

export function yToPrice(
  y: number,
  low: number,
  high: number,
  top: number,
  bottom: number,
  scaleMode: ScaleMode,
): number {
  const height = Math.max(1e-12, bottom - top)
  const share = (y - top) / height

  if (scaleMode === 'log') {
    const [logLow, logHigh] = safeLogBounds(low, high)
    const expArg = Math.min(MAX_EXP, Math.max(-MAX_EXP, logHigh - share * (logHigh - logLow)))
    return Math.exp(expArg)
  }

  return high - share * (high - low)
}

export function formatPrice(value: number, decimals: number): string {
  if (!Number.isFinite(value)) return '—'
  const abs = Math.abs(value)
  const digits = abs > 0 && abs < 0.01 && decimals < 4 ? 4 : Math.max(0, Math.min(8, decimals))
  return value.toLocaleString('en-US', {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  })
}

function formatClock(totalMinutes: number): string {
  const minuteOfDay = ((Math.round(totalMinutes) % DAY_MIN) + DAY_MIN) % DAY_MIN
  return `${pad2(Math.floor(minuteOfDay / 60))}:${pad2(minuteOfDay % 60)}`
}

function formatPracticeDay(offsetMin: number): string {
  const day = Math.floor(offsetMin / DAY_MIN)
  if (day >= 0) return `Day ${day + 1}`
  return `${-day} ${day === -1 ? 'day' : 'days'} before`
}

export function formatMomentLabel(
  time: number,
  tf: Timeframe,
  isAbsoluteUtc: boolean,
): string {
  if (!Number.isFinite(time)) return '—'

  if (!isAbsoluteUtc) {
    const dayText = formatPracticeDay(time)
    return tf === '1d' ? dayText : `${dayText}, ${formatClock(time)}`
  }

  const date = new Date(Math.round(time) * MINUTE_MS)
  const datePart = `${date.getUTCDate()} ${MONTHS_SHORT[date.getUTCMonth()]} ${date.getUTCFullYear()}`
  if (tf === '1d') return datePart
  return `${datePart}, ${pad2(date.getUTCHours())}:${pad2(date.getUTCMinutes())}`
}

export function computePriceTicks(
  low: number,
  high: number,
  top: number,
  bottom: number,
  scaleMode: ScaleMode,
  decimals: number,
): PriceTick[] {
  const height = bottom - top
  if (height <= 0 || !Number.isFinite(low) || !Number.isFinite(high) || high <= low) return []

  const effectiveLow = scaleMode === 'log' ? Math.max(LOG_FLOOR, low) : low
  if (scaleMode === 'log' && high <= effectiveLow) return []

  const targetCount = Math.max(2, Math.floor(height / 54))
  const candidates: number[] = []

  if (scaleMode === 'log' && high / effectiveLow > 2.5) {
    const startDecade = Math.floor(Math.log10(effectiveLow))
    const endDecade = Math.ceil(Math.log10(high))
    const factors = high / effectiveLow > 12 ? [1, 2, 5] : [1, 1.5, 2, 3, 5, 7]
    for (let exp = startDecade; exp <= endDecade; exp++) {
      const base = 10 ** exp
      for (const factor of factors) {
        const value = factor * base
        if (value >= effectiveLow && value <= high) candidates.push(value)
      }
    }
  } else {
    const rough = (high - effectiveLow) / targetCount
    const power = 10 ** Math.floor(Math.log10(Math.max(1e-12, rough)))
    const mult = [1, 2, 2.5, 5, 10].find((f) => f * power >= rough) ?? 10
    const step = mult * power
    const first = Math.ceil(effectiveLow / step) * step
    for (let i = 0; i < 64; i++) {
      const value = first + i * step
      if (value > high + step * 1e-6) break
      if (value >= effectiveLow - step * 1e-6) candidates.push(value)
    }
  }

  const ticks: PriceTick[] = []
  let lastY = Infinity
  for (const price of candidates) {
    if (scaleMode === 'log' && price <= 0) continue
    const y = priceToY(price, effectiveLow, high, top, bottom, scaleMode)
    if (y < top - 4 || y > bottom + 4) continue
    if (Math.abs(lastY - y) < MIN_TICK_GAP_Y) continue
    ticks.push({ price, y, label: formatPrice(price, decimals) })
    lastY = y
  }
  return ticks
}

function chooseStep(spanUnits: number, plotWidth: number, minSpacing: number, options: readonly number[]): number {
  const pxPerUnit = plotWidth / Math.max(1e-6, spanUnits)
  return options.find((step) => step * pxPerUnit >= minSpacing) ?? options[options.length - 1]
}

interface CandidateTick extends TimeTick {
  priority: number
}

function selectSpacedTicks(candidates: readonly CandidateTick[], minSpacing: number): TimeTick[] {
  const chosen: CandidateTick[] = []
  for (const tick of candidates) {
    const prev = chosen[chosen.length - 1]
    if (!prev || tick.x - prev.x >= minSpacing) {
      chosen.push(tick)
      continue
    }
    if (tick.priority > prev.priority) {
      chosen[chosen.length - 1] = tick
    }
  }
  return chosen.map(({ barIndex, x, time, label, isMajor }) => ({
    barIndex,
    x,
    time,
    label,
    isMajor,
  }))
}

function computePracticeTimeTicks(
  candles: readonly Candle[],
  leftBar: number,
  rightBar: number,
  plotWidth: number,
  stepMin: number,
): TimeTick[] {
  const spanMin = Math.max(
    stepMin,
    barToTime(candles, rightBar, stepMin) - barToTime(candles, leftBar, stepMin),
  )
  const firstBar = Math.ceil(leftBar)
  const lastBar = Math.floor(rightBar)
  const stride = Math.max(1, Math.floor((lastBar - firstBar) / 1400))
  const candidates: CandidateTick[] = []

  if (spanMin <= 3 * DAY_MIN) {
    const minuteStep = chooseStep(spanMin, plotWidth, PRACTICE_MIN_TICK_SPACING * 0.85, [
      15, 30, 60, 120, 240, 360, 720, 1440,
    ])
    let prevDay: number | null = null
    let prevBucket: number | null = null
    for (let bar = firstBar; bar <= lastBar; bar += stride) {
      const time = barToTime(candles, bar, stepMin)
      const x = barToX(bar, leftBar, rightBar, plotWidth)
      if (x < 0 || x > plotWidth) continue
      const day = Math.floor(time / DAY_MIN)
      const bucket = Math.floor(time / minuteStep)
      const isDayBoundary = prevDay !== null && day !== prevDay
      const isDayZero = ((Math.round(time) % DAY_MIN) + DAY_MIN) % DAY_MIN === 0
      if (isDayBoundary || isDayZero) {
        candidates.push({
          barIndex: bar,
          x,
          time,
          label: formatPracticeDay(time),
          isMajor: true,
          priority: day === 0 ? 3 : 2,
        })
      } else if (prevBucket !== null && bucket !== prevBucket) {
        candidates.push({
          barIndex: bar,
          x,
          time,
          label: formatClock(time),
          isMajor: false,
          priority: 1,
        })
      }
      prevDay = day
      prevBucket = bucket
    }
    return selectSpacedTicks(candidates, PRACTICE_MIN_TICK_SPACING * 0.85)
  }

  const dayStep = chooseStep(spanMin / DAY_MIN, plotWidth, PRACTICE_MIN_TICK_SPACING, [
    1, 2, 5, 10, 15, 30, 60, 90, 180,
  ])
  let prevDay: number | null = null
  for (let bar = firstBar; bar <= lastBar; bar += stride) {
    const time = barToTime(candles, bar, stepMin)
    const x = barToX(bar, leftBar, rightBar, plotWidth)
    if (x < 0 || x > plotWidth) continue
    const day = Math.floor(time / DAY_MIN)
    if (prevDay !== null && day === prevDay) continue
    prevDay = day
    const dayNumber = day >= 0 ? day + 1 : day
    const isZero = day === 0
    const isStepAligned =
      isZero ||
      (day > 0 && (dayStep === 1 || dayNumber % dayStep === 0)) ||
      (day < 0 && Math.abs(day) % dayStep === 0)
    if (!isStepAligned) continue
    candidates.push({
      barIndex: bar,
      x,
      time,
      label: formatPracticeDay(time),
      isMajor: isZero,
      priority: isZero ? 3 : 2,
    })
  }
  return selectSpacedTicks(candidates, PRACTICE_MIN_TICK_SPACING)
}

function computeUtcTimeTicks(
  candles: readonly Candle[],
  leftBar: number,
  rightBar: number,
  plotWidth: number,
  stepMin: number,
  epochOffset: number,
): TimeTick[] {
  const spanMin = Math.max(
    stepMin,
    barToTime(candles, rightBar, stepMin) - barToTime(candles, leftBar, stepMin),
  )
  const firstBar = Math.ceil(leftBar)
  const lastBar = Math.floor(rightBar)
  const stride = Math.max(1, Math.floor((lastBar - firstBar) / 1400))
  const intradayStep = chooseStep(spanMin, plotWidth, UTC_MIN_TICK_SPACING * 0.85, [
    15, 30, 60, 120, 240, 360, 720, 1440,
  ])
  const showIntraday = spanMin <= 4 * DAY_MIN && stepMin < DAY_MIN
  const showDays = spanMin <= 90 * DAY_MIN
  const candidates: CandidateTick[] = []

  let prevYear: number | null = null
  let prevMonth: number | null = null
  let prevDay: number | null = null
  let prevBucket: number | null = null

  for (let bar = firstBar; bar <= lastBar; bar += stride) {
    const time = barToTime(candles, bar, stepMin)
    const x = barToX(bar, leftBar, rightBar, plotWidth)
    if (x < 0 || x > plotWidth) continue

    const epochMin = time + epochOffset
    const date = new Date(Math.round(epochMin) * MINUTE_MS)
    const year = date.getUTCFullYear()
    const month = date.getUTCMonth()
    const day = date.getUTCDate()
    const bucket = Math.floor(epochMin / intradayStep)

    let label: string | null = null
    let priority = 0
    let isMajor = false

    if (prevYear !== null && year !== prevYear) {
      label = String(year)
      priority = 4
      isMajor = true
    } else if (prevMonth !== null && month !== prevMonth) {
      label = spanMin > 180 * DAY_MIN ? `${MONTHS_SHORT[month]} ${year}` : MONTHS_SHORT[month]
      priority = 3
      isMajor = true
    } else if (showDays && prevDay !== null && day !== prevDay) {
      label = `${day} ${MONTHS_SHORT[month]}`
      priority = 2
      isMajor = showIntraday
    } else if (showIntraday && prevBucket !== null && bucket !== prevBucket) {
      label = `${pad2(date.getUTCHours())}:${pad2(date.getUTCMinutes())}`
      priority = 1
      isMajor = false
    }

    if (label !== null) {
      candidates.push({ barIndex: bar, x, time, label, isMajor, priority })
    }

    prevYear = year
    prevMonth = month
    prevDay = day
    prevBucket = bucket
  }

  return selectSpacedTicks(candidates, UTC_MIN_TICK_SPACING)
}

export function computeTimeTicks(
  candles: readonly Candle[],
  leftBar: number,
  rightBar: number,
  plotWidth: number,
  stepMin: number,
  mode: ChartMode,
  startEpochMin?: number,
): TimeTick[] {
  if (plotWidth <= 0 || rightBar <= leftBar) return []
  const isAbsoluteUtc = mode === 'replay' || startEpochMin !== undefined
  if (!isAbsoluteUtc) {
    return computePracticeTimeTicks(candles, leftBar, rightBar, plotWidth, stepMin)
  }
  return computeUtcTimeTicks(
    candles,
    leftBar,
    rightBar,
    plotWidth,
    stepMin,
    startEpochMin ?? 0,
  )
}
