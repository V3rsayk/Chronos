export type Timeframe = '5m' | '30m' | '1h' | '1d'

export const TF_MINUTES: Record<Timeframe, number> = {
  '5m': 5,
  '30m': 30,
  '1h': 60,
  '1d': 1440,
}

export type SymbolId = 'BTCUSDT' | 'ETHUSDT' | 'XAUUSD' | 'SPXUSD' | 'NSXUSD'

export type Candle = [
  time: number,
  open: number,
  high: number,
  low: number,
  close: number,
  volume: number,
]

export interface AnchorPoint {
  time: number
  price: number
}

export type DrawingTool =
  | 'cursor'
  | 'trend'
  | 'ray'
  | 'extended'
  | 'horizontal'
  | 'vertical'
  | 'rectangle'
  | 'fibonacci'
  | 'path'
  | 'gann_box'
  | 'long_position'
  | 'short_position'

export type DrawableTool = Exclude<DrawingTool, 'cursor'>

export type LineStyle = 'solid' | 'dashed' | 'dotted'

export interface RatioLevel {
  value: number
  color: string
  enabled: boolean
}

export interface DrawingStyle {
  strokeColor: string
  strokeWidth: number
  lineStyle: LineStyle
  fillColor: string
  fillOpacity: number
  extendLeft: boolean
  extendRight: boolean
  showMidline: boolean
  showLabels: boolean
  showPrices: boolean
  reverse: boolean
  showDiagonals: boolean
  endArrow: boolean
  label: string
  profitColor: string
  profitOpacity: number
  stopColor: string
  stopOpacity: number
  levels?: RatioLevel[]
  priceLevels?: RatioLevel[]
  timeLevels?: RatioLevel[]
  locked?: boolean
  hidden?: boolean
}

export interface Drawing {
  id: string
  symbol: SymbolId
  tool: DrawableTool
  points: AnchorPoint[]
  style: DrawingStyle
}

export const DEFAULT_FIB_LEVELS: readonly RatioLevel[] = [
  { value: 0, color: '#7b9ea5', enabled: true },
  { value: 0.236, color: '#e2805a', enabled: true },
  { value: 0.382, color: '#d89b48', enabled: true },
  { value: 0.5, color: '#36c79a', enabled: true },
  { value: 0.618, color: '#26a69a', enabled: true },
  { value: 0.786, color: '#3d93cc', enabled: true },
  { value: 1, color: '#7b9ea5', enabled: true },
  { value: 1.618, color: '#9c7cd6', enabled: true },
  { value: 2.618, color: '#e06c9f', enabled: true },
]

export const DEFAULT_GANN_PRICE_LEVELS: readonly RatioLevel[] = [
  { value: 0, color: '#7b9ea5', enabled: true },
  { value: 0.25, color: '#e2805a', enabled: true },
  { value: 0.382, color: '#d89b48', enabled: true },
  { value: 0.5, color: '#36c79a', enabled: true },
  { value: 0.618, color: '#3d93cc', enabled: true },
  { value: 0.75, color: '#9c7cd6', enabled: true },
  { value: 1, color: '#7b9ea5', enabled: true },
]

export const DEFAULT_GANN_TIME_LEVELS: readonly RatioLevel[] = [
  { value: 0, color: '#7b9ea5', enabled: true },
  { value: 0.25, color: '#e2805a', enabled: true },
  { value: 0.382, color: '#d89b48', enabled: true },
  { value: 0.5, color: '#36c79a', enabled: true },
  { value: 0.618, color: '#3d93cc', enabled: true },
  { value: 0.75, color: '#9c7cd6', enabled: true },
  { value: 1, color: '#7b9ea5', enabled: true },
]

const cloneLevels = (levels: readonly RatioLevel[]): RatioLevel[] =>
  levels.map((level) => ({ ...level }))

export function createDefaultStyle(tool: DrawableTool): DrawingStyle {
  const base: DrawingStyle = {
    strokeColor: '#f0be52',
    strokeWidth: 2,
    lineStyle: 'solid',
    fillColor: '#3d93cc',
    fillOpacity: 0.14,
    extendLeft: false,
    extendRight: false,
    showMidline: false,
    showLabels: true,
    showPrices: true,
    reverse: false,
    showDiagonals: true,
    endArrow: true,
    label: '',
    profitColor: '#36c79a',
    profitOpacity: 0.22,
    stopColor: '#e2805a',
    stopOpacity: 0.22,
    locked: false,
    hidden: false,
  }

  switch (tool) {
    case 'trend':
      return base
    case 'ray':
      return { ...base, extendRight: true }
    case 'extended':
      return { ...base, extendLeft: true, extendRight: true }
    case 'horizontal':
    case 'vertical':
      return { ...base, strokeColor: '#3d93cc', strokeWidth: 1.5, lineStyle: 'dashed' }
    case 'rectangle':
      return { ...base, strokeColor: '#3d93cc', fillColor: '#3d93cc', fillOpacity: 0.16 }
    case 'fibonacci':
      return {
        ...base,
        strokeColor: '#a9c3c5',
        strokeWidth: 1.5,
        fillOpacity: 0.08,
        levels: cloneLevels(DEFAULT_FIB_LEVELS),
      }
    case 'path':
      return { ...base, strokeColor: '#f0be52', endArrow: true }
    case 'gann_box':
      return {
        ...base,
        strokeColor: '#3d93cc',
        strokeWidth: 1.5,
        fillColor: '#3d93cc',
        fillOpacity: 0.08,
        showDiagonals: true,
        priceLevels: cloneLevels(DEFAULT_GANN_PRICE_LEVELS),
        timeLevels: cloneLevels(DEFAULT_GANN_TIME_LEVELS),
      }
    case 'long_position':
    case 'short_position':
      return {
        ...base,
        strokeColor: '#a9c3c5',
        strokeWidth: 1.5,
        profitColor: '#36c79a',
        profitOpacity: 0.22,
        stopColor: '#e2805a',
        stopOpacity: 0.22,
      }
  }
}

export type ScaleMode = 'linear' | 'log'
export type YAxisMode = 'auto' | 'manual'
export type ChartMode = 'practice' | 'replay'

export interface ChartViewport {
  leftBar: number
  rightBar: number
  priceLow: number
  priceHigh: number
  yMode: YAxisMode
  scaleMode: ScaleMode
  followNow: boolean
}

export interface PlotGeometry {
  width: number
  height: number
  plotWidth: number
  plotHeight: number
  plotTop: number
  plotBottom: number
  priceTop: number
  priceBottom: number
  axisWidth: number
  axisHeight: number
}

export interface ChartPosition {
  id: string
  symbol: SymbolId
  side: 'long' | 'short'
  margin: number
  leverage: number
  qty: number
  entryPrice: number
  liqPrice: number
  tpPrice: number | null
  slPrice: number | null
  unrealizedPnl: number
  roePct: number
}

export interface ChartOrder {
  id: string
  symbol: SymbolId
  side: 'long' | 'short'
  margin: number
  leverage: number
  limitPrice: number
  tpPrice: number | null
  slPrice: number | null
}

export type PickMode =
  | null
  | {
      kind: 'limit' | 'tp' | 'sl' | 'replay_cut'
      side?: 'long' | 'short'
      entryPrice?: number
      tpPrice?: number | null
      slPrice?: number | null
      margin?: number
      leverage?: number
      positionId?: string
      orderId?: string
    }

export interface HighlightRange {
  fromTime: number
  toTime: number
}

export interface ChartMarker {
  time: number
  price: number
  kind: 'long' | 'short' | 'close' | 'note'
  label?: string
}

export interface ChartScene {
  symbol: SymbolId
  symbolLabel: string
  timeframe: Timeframe
  mode: ChartMode
  candles: Candle[]
  indicatorSeries?: readonly (readonly (number | null)[])[]
  decimals: number
  nowTime: number
  startEpochMin?: number
  hasMoreBefore?: boolean
  positions: ChartPosition[]
  orders: ChartOrder[]
  drawings: Drawing[]
  selectedDrawingId: string | null
  activeTool: DrawingTool
  magnetEnabled: boolean
  hideDrawings?: boolean
  readOnlyOverlays?: boolean
  pickMode: PickMode
  highlight?: HighlightRange
  markers?: ChartMarker[]
}

export interface ChartCallbacks {
  onSelectDrawing?: (id: string | null) => void
  onCreateDrawing?: (draft: Omit<Drawing, 'id'>) => void
  onUpdateDrawing?: (id: string, points: AnchorPoint[]) => void
  onDeleteDrawing?: (id: string) => void
  onUndo?: () => void
  onRedo?: () => void
  onToolComplete?: () => void
  onUpdatePositionTpSl?: (
    positionId: string,
    patch: { tpPrice?: number; slPrice?: number },
  ) => void
  onClosePosition?: (positionId: string) => void
  onUpdateOrderPrices?: (
    orderId: string,
    patch: { limitPrice?: number; tpPrice?: number; slPrice?: number },
  ) => void
  onCancelOrder?: (orderId: string) => void
  onPickPrice?: (price: number) => void
  onPickReplayCut?: (time: number) => void
  onCancelPickMode?: () => void
  onNeedMoreHistory?: (oldestTime: number) => void
  onViewportChange?: (viewport: ChartViewport) => void
}
