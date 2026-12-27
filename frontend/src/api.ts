import type { AnchorPoint, Candle, DrawableTool, DrawingStyle, SymbolId, Timeframe } from './chart/types'

export type SessionMode = 'practice' | 'replay'
export type Side = 'long' | 'short'
export type OrderType = 'market' | 'limit'
export type OrderStatus = 'pending' | 'filled' | 'cancelled'
export type PositionStatus = 'open' | 'closed'
export type CloseReason = 'manual' | 'tp' | 'sl' | 'liquidation'
export type EventKind = 'fill' | 'tp' | 'sl' | 'liquidation'
export type SyncState = 'ready' | 'missing' | 'queued' | 'downloading' | 'error'

export interface MarketSyncStatus {
  symbol: SymbolId
  name: string
  short: string
  source: 'binance' | 'histdata'
  decimals: number
  is24_7: boolean
  ready: boolean
  state: SyncState
  progress: number
  done: number
  total: number
  error: string | null
}

export interface DataStatus {
  syncing: boolean
  ready: boolean
  readySymbols: SymbolId[]
  markets: Record<SymbolId, MarketSyncStatus>
}

export interface MarketInfo {
  symbol: SymbolId
  name: string
  short: string
  source: 'binance' | 'histdata'
  decimals: number
  is24_7: boolean
  ready: boolean
  firstTs: number | null
  lastTs: number | null
  lastClose: number | null
}

export interface MarketPreview {
  symbol: SymbolId
  tf: Timeframe
  candles: Candle[]
  hasMoreBefore: boolean
  firstTs: number | null
  lastTs: number | null
}

export interface AssetHistory {
  symbol: SymbolId
  name: string
  short: string
  asset: string
  start: string
  closes: number[]
}

export interface SessionCosts {
  makerFee: number
  takerFee: number
  slippage: number
  taxRate: number
}

export interface AccountSummary {
  startingEquity: number
  freeCash: number
  openMargin: number
  reservedMargin: number
  unrealizedPnl: number
  preTaxEquity: number
  netRealizedPnl: number
  taxOwed: number
  afterTaxEquity: number
  grossPnl: number
  totalFees: number
  totalSlippage: number
}

export interface SessionMarket {
  symbol: SymbolId
  name: string
  short: string
  decimals: number
  is24_7: boolean
  isOpen: boolean
  mark: number | null
}

export interface OrderDto {
  id: string
  symbol: SymbolId
  side: Side
  orderType: OrderType
  status: OrderStatus
  margin: number
  leverage: number
  limitPrice: number | null
  tpPrice: number | null
  slPrice: number | null
  createdMin: number
  filledMin: number | null
  note: string
}

export interface PositionDto {
  id: string
  orderId: string | null
  symbol: SymbolId
  side: Side
  status: PositionStatus
  margin: number
  leverage: number
  notional: number
  qty: number
  entryPrice: number
  entryFee: number
  entrySlippage: number
  liqPrice: number
  tpPrice: number | null
  slPrice: number | null
  openedMin: number
  closedMin: number | null
  exitPrice: number | null
  exitFee: number | null
  exitSlippage: number | null
  grossPnl: number | null
  realizedPnl: number | null
  closeReason: CloseReason | null
  note: string
  again: boolean | null
  markPrice: number | null
  unrealizedPnl: number | null
  roe: number | null
  estCloseFee: number | null
}

export interface SimEventDto {
  kind: EventKind
  symbol: SymbolId
  atMin: number
  price: number
  positionId: string | null
  orderId: string | null
  realizedPnl: number | null
}

export interface SessionState {
  id: string
  mode: SessionMode
  ended: boolean
  cursorMin: number
  startTs: number | null
  nowTs: number | null
  activeSymbol: SymbolId
  activeTf: Timeframe
  hasMore: boolean
  minOffsetMin: number | null
  costs: SessionCosts
  account: AccountSummary
  markets: Partial<Record<SymbolId, SessionMarket>>
  orders: OrderDto[]
  positions: PositionDto[]
  events?: SimEventDto[]
  skippedClosed?: boolean
  order?: OrderDto
  position?: PositionDto
}

export interface SessionSummary {
  id: string
  mode: SessionMode
  ended: boolean
  cursorMin: number
  activeSymbol: SymbolId
  activeTf: Timeframe
  created: string
  preTaxEquity: number
  afterTaxEquity: number
  preTaxReturn: number
  afterTaxReturn: number
  totalTrades: number
  startTs?: number
  nowTs?: number
  startDate?: string
  endDate?: string
}

export interface CandlesResponse {
  symbol: SymbolId
  tf: Timeframe
  candles: Candle[]
  hasMoreBefore: boolean
  isOpen: boolean
  mark: number | null
}

export interface EquityPoint {
  atMin: number
  equity: number
}

export interface BenchmarkResult {
  symbol: SymbolId
  name: string
  preTaxEquity: number
  afterTaxEquity: number
  preTaxReturn: number
  afterTaxReturn: number
  maxDrawdown: number
  costs: number
  taxOwed: number
  equityCurve: EquityPoint[]
}

export interface RevealMarketHistory {
  symbol: SymbolId
  name: string
  short: string
  start: string
  candles: Candle[]
}

export interface RevealSummary {
  startingEquity: number
  preTaxEquity: number
  afterTaxEquity: number
  preTaxReturn: number
  afterTaxReturn: number
  maxDrawdown: number
  openPositions: number
  unrealizedPnl: number
  totalTrades: number
  wins: number
  losses: number
  winRate: number
  profitFactor: number | null
  grossPnl: number
  totalFees: number
  totalSlippage: number
  netRealizedPnl: number
  realizedTaxOwed: number
  taxOwed: number
}

export interface Reveal {
  id: string
  mode: SessionMode
  startTs: number
  endTs: number
  cursorMin: number
  startDate: string
  endDate: string
  primarySymbol: SymbolId
  priceScales: Record<string, number>
  costs: SessionCosts
  summary: RevealSummary
  benchmarks: {
    hold: BenchmarkResult | null
  }
  equityCurve: EquityPoint[]
  history: Partial<Record<SymbolId, RevealMarketHistory>>
  positions: PositionDto[]
  orders: OrderDto[]
}

export interface DrawingDto {
  id: string
  symbol: SymbolId
  tool: DrawableTool
  points: AnchorPoint[]
  style: Partial<DrawingStyle>
  createdAt: string
  updatedAt: string
}

export interface CreateSessionRequest {
  mode?: SessionMode
  symbol?: SymbolId
  startTs?: number
  tf?: Timeframe
  makerFee?: number
  takerFee?: number
  slippage?: number
  taxRate?: number
}

export interface UpdateViewRequest {
  activeSymbol?: SymbolId
  activeTf?: Timeframe
  makerFee?: number
  takerFee?: number
  slippage?: number
  taxRate?: number
}

export interface AdvanceRequest {
  stepCandles?: number
  tf?: Timeframe
  toMin?: number
  skipClosed?: boolean
}

export interface PlaceOrderRequest {
  symbol: SymbolId
  side: Side
  orderType: OrderType
  margin: number
  leverage: number
  limitPrice?: number
  tpPrice?: number
  slPrice?: number
  note?: string
}

export interface UpdateOrderRequest {
  limitPrice?: number
  tpPrice?: number
  slPrice?: number
  clearTp?: boolean
  clearSl?: boolean
  note?: string
}

export interface UpdatePositionRequest {
  tpPrice?: number
  slPrice?: number
  clearTp?: boolean
  clearSl?: boolean
  note?: string
}

export interface CreateDrawingRequest {
  symbol: SymbolId
  tool: DrawableTool
  points: AnchorPoint[]
  style: DrawingStyle
}

export interface UpdateDrawingRequest {
  tool?: DrawableTool
  points?: AnchorPoint[]
  style?: DrawingStyle
}

export class ApiError extends Error {
  readonly status: number

  constructor(status: number, message: string) {
    super(message)
    this.name = 'ApiError'
    this.status = status
  }
}

function buildQuery(params: Record<string, string | number | undefined>): string {
  const search = new URLSearchParams()
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) search.set(key, String(value))
  }
  const encoded = search.toString()
  return encoded ? `?${encoded}` : ''
}

function extractErrorDetail(payload: unknown, status: number): string {
  if (payload && typeof payload === 'object' && 'detail' in payload) {
    const detail = (payload as { detail: unknown }).detail
    if (typeof detail === 'string' && detail.trim()) return detail
    if (Array.isArray(detail) && detail.length > 0) {
      const first = detail[0]
      if (first && typeof first === 'object' && 'msg' in first && typeof first.msg === 'string') {
        return first.msg
      }
    }
  }
  return `Server responded with error ${status}.`
}

async function request<T>(path: string, method = 'GET', body?: unknown): Promise<T> {
  let response: Response
  try {
    response = await fetch(`/api${path}`, {
      method,
      headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
  } catch {
    throw new ApiError(0, 'Chronos cannot reach its local server. Check that the backend is running and retry.')
  }
  if (response.ok) return (await response.json()) as T
  const payload = await response.json().catch(() => null)
  throw new ApiError(response.status, extractErrorDetail(payload, response.status))
}

export const api = {
  dataStatus: () => request<DataStatus>('/data/status'),
  syncData: (symbols?: SymbolId[]) =>
    request<DataStatus>('/data/sync', 'POST', symbols ? { symbols } : {}),
  markets: () => request<MarketInfo[]>('/markets'),
  marketPreview: (symbol: SymbolId, tf: Timeframe = '1d', before?: number, limit = 600) =>
    request<MarketPreview>(`/markets/${symbol}/preview${buildQuery({ tf, before, limit })}`),
  history: () => request<AssetHistory[]>('/history'),

  sessions: () => request<SessionSummary[]>('/sessions'),
  createSession: (req: CreateSessionRequest = {}) => request<SessionState>('/sessions', 'POST', req),
  session: (id: string) => request<SessionState>(`/sessions/${id}`),
  candles: (id: string, symbol: SymbolId, tf: Timeframe = '5m', before?: number, limit = 600) =>
    request<CandlesResponse>(`/sessions/${id}/candles${buildQuery({ symbol, tf, before, limit })}`),
  updateView: (id: string, patch: UpdateViewRequest) =>
    request<SessionState>(`/sessions/${id}/view`, 'PATCH', patch),

  advance: (id: string, req: AdvanceRequest = {}) =>
    request<SessionState>(`/sessions/${id}/advance`, 'POST', req),
  cut: (id: string, startTs: number) =>
    request<SessionState>(`/sessions/${id}/cut`, 'POST', { startTs }),
  end: (id: string) => request<Reveal>(`/sessions/${id}/end`, 'POST'),
  reveal: (id: string) => request<Reveal>(`/sessions/${id}/reveal`),

  placeOrder: (id: string, req: PlaceOrderRequest) =>
    request<SessionState>(`/sessions/${id}/orders`, 'POST', req),
  updateOrder: (id: string, orderId: string, patch: UpdateOrderRequest) =>
    request<SessionState>(`/sessions/${id}/orders/${orderId}`, 'PATCH', patch),
  cancelOrder: (id: string, orderId: string) =>
    request<SessionState>(`/sessions/${id}/orders/${orderId}`, 'DELETE'),

  updatePosition: (id: string, posId: string, patch: UpdatePositionRequest) =>
    request<SessionState>(`/sessions/${id}/positions/${posId}`, 'PATCH', patch),
  closePosition: (id: string, posId: string) =>
    request<SessionState>(`/sessions/${id}/positions/${posId}/close`, 'POST'),
  reviewPosition: (id: string, posId: string, again: boolean) =>
    request<{ id: string; again: boolean }>(`/sessions/${id}/positions/${posId}/review`, 'PUT', {
      again,
    }),

  drawings: (id: string, symbol?: SymbolId) =>
    request<DrawingDto[]>(`/sessions/${id}/drawings${buildQuery({ symbol })}`),
  createDrawing: (id: string, req: CreateDrawingRequest) =>
    request<DrawingDto>(`/sessions/${id}/drawings`, 'POST', req),
  updateDrawing: (id: string, drawingId: string, patch: UpdateDrawingRequest) =>
    request<DrawingDto>(`/sessions/${id}/drawings/${drawingId}`, 'PATCH', patch),
  deleteDrawing: (id: string, drawingId: string) =>
    request<{ deleted: string }>(`/sessions/${id}/drawings/${drawingId}`, 'DELETE'),
  clearDrawings: (id: string, symbol: SymbolId) =>
    request<{ deleted: number; symbol: string }>(`/sessions/${id}/drawings${buildQuery({ symbol })}`, 'DELETE'),
}
