import type { DrawingDto, OrderType, SessionCosts, Side } from './api'
import { createDefaultStyle, type Candle, type Drawing, type SymbolId, type Timeframe } from './chart/types'

export const MARKET_ORDER: readonly SymbolId[] = ['BTCUSDT', 'ETHUSDT', 'XAUUSD', 'SPXUSD', 'NSXUSD']

export const MARKET_META: Record<
  SymbolId,
  { name: string; short: string; decimals: number; is24_7: boolean }
> = {
  BTCUSDT: { name: 'Bitcoin', short: 'BTC', decimals: 2, is24_7: true },
  ETHUSDT: { name: 'Ethereum', short: 'ETH', decimals: 2, is24_7: true },
  XAUUSD: { name: 'Gold', short: 'XAU', decimals: 2, is24_7: false },
  SPXUSD: { name: 'S&P 500', short: 'SPX', decimals: 2, is24_7: false },
  NSXUSD: { name: 'Nasdaq', short: 'NDX', decimals: 2, is24_7: false },
}

export const TIMEFRAMES: readonly Timeframe[] = ['5m', '30m', '1h', '1d']

export const DEFAULT_COSTS: SessionCosts = {
  makerFee: 0.0002,
  takerFee: 0.0005,
  slippage: 0.0005,
  taxRate: 0.25,
}

export const SMALLEST_ORDER = 5
export const MIN_LEVERAGE = 1
export const MAX_LEVERAGE = 50
export const MAINTENANCE_RATE = 0.005

const COST_STORAGE_KEY = 'chronos.costDefaults.v2'
const MINUTE_MS = 60_000
const DAY_MIN = 1440
const MONTHS_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'] as const

const pad2 = (value: number): string => String(Math.trunc(value)).padStart(2, '0')
const clamp = (value: number, low: number, high: number): number => Math.min(high, Math.max(low, value))

export function parseOptionalPrice(raw: string): number | null {
  const trimmed = raw.trim()
  if (trimmed === '') return null
  return Number(trimmed)
}

export function mergeCandles(existing: readonly Candle[], incoming: readonly Candle[]): Candle[] {
  if (existing.length === 0 && incoming.length === 0) return []
  const byTime = new Map<number, Candle>()
  for (const candle of existing) {
    byTime.set(candle[0], candle)
  }
  for (const candle of incoming) {
    byTime.set(candle[0], candle)
  }
  return [...byTime.values()].sort((a, b) => a[0] - b[0])
}

export interface TicketEstimateInput {
  side: Side
  orderType: OrderType
  markPrice: number | null
  limitPrice: number | null
  margin: number
  leverage: number
  tpPrice: number | null
  slPrice: number | null
  costs: SessionCosts
  freeCash?: number
}

export interface TicketEstimates {
  entryPrice: number | null
  notional: number
  qty: number
  estEntryFee: number
  liqPrice: number | null
  tpGross: number | null
  tpFee: number | null
  tpNetPreTax: number | null
  tpNetAfterTax: number | null
  tpRoePct: number | null
  slGross: number | null
  slFee: number | null
  slNet: number | null
  slRoePct: number | null
  rrRatio: number | null
  validation: string | null
}

function resolveValidation(
  input: TicketEstimateInput,
  refPrice: number | null,
  entryPrice: number | null,
  estEntryFee: number,
): string | null {
  const { side, orderType, margin, leverage, limitPrice, tpPrice, slPrice, freeCash } = input
  if (orderType === 'limit') {
    if (limitPrice === null || !Number.isFinite(limitPrice) || limitPrice <= 0) {
      return 'Enter or pick a valid limit price.'
    }
  } else if (refPrice === null || !Number.isFinite(refPrice) || refPrice <= 0) {
    return 'No revealed market price available yet.'
  }

  if (!Number.isFinite(margin) || margin < SMALLEST_ORDER) {
    return `Margin must be at least $${SMALLEST_ORDER}.`
  }
  if (!Number.isFinite(leverage) || leverage < MIN_LEVERAGE || leverage > MAX_LEVERAGE) {
    return `Leverage must be between ${MIN_LEVERAGE}× and ${MAX_LEVERAGE}×.`
  }

  if (freeCash !== undefined && Number.isFinite(freeCash)) {
    const required = orderType === 'market' ? margin + estEntryFee : margin
    if (required > freeCash + 1e-6) {
      return orderType === 'market'
        ? `Insufficient free cash (need $${required.toFixed(2)} incl. fee).`
        : `Insufficient free cash ($${freeCash.toFixed(2)} available).`
    }
  }

  if (refPrice !== null && refPrice > 0 && entryPrice !== null && entryPrice > 0) {
    const upperBound = Math.max(refPrice, entryPrice)
    const lowerBound = Math.min(refPrice, entryPrice)
    if (tpPrice !== null) {
      if (!Number.isFinite(tpPrice) || tpPrice <= 0) return 'Take profit must be positive.'
      if (side === 'long' && tpPrice <= upperBound) return 'Long take profit must be above entry.'
      if (side === 'short' && tpPrice >= lowerBound) return 'Short take profit must be below entry.'
    }
    if (slPrice !== null) {
      if (!Number.isFinite(slPrice) || slPrice <= 0) return 'Stop loss must be positive.'
      if (side === 'long' && slPrice >= lowerBound) return 'Long stop loss must be below entry.'
      if (side === 'short' && slPrice <= upperBound) return 'Short stop loss must be above entry.'
    }
  }

  return null
}

export function computeTicketEstimates(input: TicketEstimateInput): TicketEstimates {
  const { side, orderType, markPrice, limitPrice, margin, leverage, tpPrice, slPrice, costs } = input
  const safeMargin = Number.isFinite(margin) && margin > 0 ? margin : 0
  const safeLev = Number.isFinite(leverage) ? clamp(leverage, MIN_LEVERAGE, MAX_LEVERAGE) : 1
  const sign = side === 'long' ? 1 : -1

  const refPrice =
    orderType === 'limit'
      ? limitPrice !== null && Number.isFinite(limitPrice) && limitPrice > 0
        ? limitPrice
        : null
      : markPrice !== null && Number.isFinite(markPrice) && markPrice > 0
        ? markPrice
        : null

  const entryPrice =
    refPrice === null
      ? null
      : orderType === 'market'
        ? refPrice * (side === 'long' ? 1 + costs.slippage : 1 - costs.slippage)
        : refPrice

  const notional = safeMargin * safeLev
  const qty = entryPrice && entryPrice > 0 ? notional / entryPrice : 0
  const entryFeeRate = orderType === 'market' ? costs.takerFee : costs.makerFee
  const estEntryFee = notional * entryFeeRate
  const liqPrice =
    entryPrice && entryPrice > 0
      ? side === 'long'
        ? Math.max(0, entryPrice * (1 - 1 / safeLev + MAINTENANCE_RATE))
        : entryPrice * (1 + 1 / safeLev - MAINTENANCE_RATE)
      : null

  const upperRef = refPrice !== null && entryPrice !== null ? Math.max(refPrice, entryPrice) : null
  const lowerRef = refPrice !== null && entryPrice !== null ? Math.min(refPrice, entryPrice) : null

  let tpGross: number | null = null
  let tpFee: number | null = null
  let tpNetPreTax: number | null = null
  let tpNetAfterTax: number | null = null
  let tpRoePct: number | null = null

  const tpDirectionValid =
    entryPrice !== null &&
    upperRef !== null &&
    lowerRef !== null &&
    tpPrice !== null &&
    Number.isFinite(tpPrice) &&
    tpPrice > 0 &&
    (side === 'long' ? tpPrice > upperRef : tpPrice < lowerRef)

  if (tpDirectionValid && entryPrice !== null && tpPrice !== null && qty > 0 && safeMargin > 0) {
    tpGross = sign * qty * (tpPrice - entryPrice)
    const tpExitFee = qty * tpPrice * costs.makerFee
    tpFee = estEntryFee + tpExitFee
    tpNetPreTax = tpGross - tpFee
    tpNetAfterTax = tpNetPreTax > 0 ? tpNetPreTax * (1 - costs.taxRate) : tpNetPreTax
    tpRoePct = (tpNetPreTax / safeMargin) * 100
  }

  let slGross: number | null = null
  let slFee: number | null = null
  let slNet: number | null = null
  let slRoePct: number | null = null

  const slDirectionValid =
    entryPrice !== null &&
    upperRef !== null &&
    lowerRef !== null &&
    slPrice !== null &&
    Number.isFinite(slPrice) &&
    slPrice > 0 &&
    (side === 'long' ? slPrice < lowerRef : slPrice > upperRef)

  if (slDirectionValid && entryPrice !== null && slPrice !== null && qty > 0 && safeMargin > 0) {
    const slExec = slPrice * (side === 'long' ? 1 - costs.slippage : 1 + costs.slippage)
    slGross = sign * qty * (slExec - entryPrice)
    const slExitFee = qty * slExec * costs.takerFee
    slFee = estEntryFee + slExitFee
    const returnedCash = Math.max(0, safeMargin + slGross - slExitFee)
    slNet = returnedCash - safeMargin - estEntryFee
    slRoePct = (slNet / safeMargin) * 100
  }

  let rrRatio: number | null = null
  if (tpDirectionValid && slDirectionValid && entryPrice !== null && tpPrice !== null && slPrice !== null) {
    const reward = Math.abs(tpPrice - entryPrice)
    const risk = Math.abs(entryPrice - slPrice)
    if (risk > 1e-12 && reward > 0) rrRatio = reward / risk
  }

  return {
    entryPrice,
    notional,
    qty,
    estEntryFee,
    liqPrice,
    tpGross,
    tpFee,
    tpNetPreTax,
    tpNetAfterTax,
    tpRoePct,
    slGross,
    slFee,
    slNet,
    slRoePct,
    rrRatio,
    validation: resolveValidation(input, refPrice, entryPrice, estEntryFee),
  }
}

function sanitizeRate(value: unknown, fallback: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return clamp(value, 0, max)
}

export function loadCostDefaults(): SessionCosts {
  try {
    if (typeof localStorage === 'undefined') return { ...DEFAULT_COSTS }
    const raw = localStorage.getItem(COST_STORAGE_KEY)
    if (!raw) return { ...DEFAULT_COSTS }
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object') return { ...DEFAULT_COSTS }
    const record = parsed as Record<string, unknown>
    return {
      makerFee: sanitizeRate(record.makerFee, DEFAULT_COSTS.makerFee, 0.1),
      takerFee: sanitizeRate(record.takerFee, DEFAULT_COSTS.takerFee, 0.1),
      slippage: sanitizeRate(record.slippage, DEFAULT_COSTS.slippage, 0.1),
      taxRate: sanitizeRate(record.taxRate, DEFAULT_COSTS.taxRate, 0.5),
    }
  } catch {
    return { ...DEFAULT_COSTS }
  }
}

export function saveCostDefaults(costs: SessionCosts): void {
  try {
    if (typeof localStorage === 'undefined') return
    const sanitized: SessionCosts = {
      makerFee: sanitizeRate(costs.makerFee, DEFAULT_COSTS.makerFee, 0.1),
      takerFee: sanitizeRate(costs.takerFee, DEFAULT_COSTS.takerFee, 0.1),
      slippage: sanitizeRate(costs.slippage, DEFAULT_COSTS.slippage, 0.1),
      taxRate: sanitizeRate(costs.taxRate, DEFAULT_COSTS.taxRate, 0.5),
    }
    localStorage.setItem(COST_STORAGE_KEY, JSON.stringify(sanitized))
  } catch {
    // Ignore storage quota or restricted context errors.
  }
}

export function formatElapsed(offsetMin: number): string {
  if (!Number.isFinite(offsetMin)) return 'Day 1 · 00:00'
  const rounded = Math.round(offsetMin)
  const dayIndex = Math.floor(rounded / DAY_MIN)
  const minOfDay = ((rounded % DAY_MIN) + DAY_MIN) % DAY_MIN
  const clock = `${pad2(Math.floor(minOfDay / 60))}:${pad2(minOfDay % 60)}`
  if (dayIndex >= 0) return `Day ${dayIndex + 1} · ${clock}`
  const before = -dayIndex
  return `${before} ${before === 1 ? 'day' : 'days'} before · ${clock}`
}

export function formatUtcMoment(epochMin: number): string {
  if (!Number.isFinite(epochMin)) return '—'
  const d = new Date(Math.round(epochMin) * MINUTE_MS)
  return `${d.getUTCDate()} ${MONTHS_SHORT[d.getUTCMonth()]} ${d.getUTCFullYear()} · ${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())} UTC`
}

export function replayCutNotice(requested: number, actual: number): string {
  const aligned = Math.floor(requested / 5) * 5
  const moment = formatUtcMoment(actual)
  if (actual === aligned) return `Replay cut placed at ${moment}`
  const boundary = actual < aligned ? 'latest' : 'earliest'
  return `Replay moved to ${moment}, the ${boundary} start available across all loaded markets.`
}

export function formatUtcDate(input: string | number): string {
  const date = typeof input === 'number' ? new Date(Math.round(input) * MINUTE_MS) : new Date(input)
  if (!Number.isFinite(date.getTime())) return '—'
  return `${date.getUTCDate()} ${MONTHS_SHORT[date.getUTCMonth()]} ${date.getUTCFullYear()}`
}

export function formatTaxRatePct(taxRate: number): string {
  if (!Number.isFinite(taxRate)) return '0%'
  return `${Number((taxRate * 100).toFixed(1))}%`
}

export function normalizeDrawing(dto: DrawingDto): Drawing {
  const base = createDefaultStyle(dto.tool)
  const incoming = dto.style ?? {}
  return {
    id: dto.id,
    symbol: dto.symbol,
    tool: dto.tool,
    points: dto.points.map((pt) => ({ time: pt.time, price: pt.price })),
    style: {
      ...base,
      ...incoming,
      levels: incoming.levels ? incoming.levels.map((lvl) => ({ ...lvl })) : base.levels,
      priceLevels: incoming.priceLevels ? incoming.priceLevels.map((lvl) => ({ ...lvl })) : base.priceLevels,
      timeLevels: incoming.timeLevels ? incoming.timeLevels.map((lvl) => ({ ...lvl })) : base.timeLevels,
    },
  }
}
