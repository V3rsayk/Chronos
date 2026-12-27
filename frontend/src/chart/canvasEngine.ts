import {
  fitAutoPriceRange,
  hitAxisZone,
  panPlot,
  resetAutoY,
  resetTimeViewport,
  sanitizeLogViewport,
  scalePriceAxis,
  scaleTimeAxis,
  shiftViewportOnPrepend,
  zoomAtX,
} from './axes'
import {
  anchorToScreen,
  applyHandleDrag,
  canDragDrawing,
  createPositionAnchors,
  hitTestDrawings,
  renderDrawingAxisBadges,
  renderDrawings,
  screenToAnchor,
  snapAngle45,
  translateDrawing,
  type DraftDrawing,
  type DrawingContext,
} from './drawings'
import { snapToCandleWick, type MagnetResult } from './magnet'
import {
  clampOverlayDragPrice,
  computeRiskReward,
  formatSignedUsd,
  hitTestOverlays,
  positionExitPreview,
  projectOrderPnl,
  projectPositionPnl,
  renderOverlayAxisBadges,
  renderOverlays,
  type OverlayDragKind,
  type OverlayDragPreview,
  type OverlayHit,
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
  xToBar,
  yToPrice,
} from './projection'
import {
  createDefaultStyle,
  TF_MINUTES,
  type AnchorPoint,
  type Candle,
  type ChartCallbacks,
  type ChartScene,
  type ChartViewport,
  type DrawableTool,
  type Drawing,
  type PlotGeometry,
  type ScaleMode,
} from './types'

const AXIS_WIDTH = 74
const AXIS_HEIGHT = 28
const HEADER_HEIGHT = 28
const VOLUME_SHARE = 0.14
const UNLOCK_Y_DRAG_PX = 4
const DRAG_COMMIT_PX = 8
const HISTORY_THRESHOLD_BARS = 20

interface ThemeColors {
  dial: string
  deep: string
  raised: string
  line: string
  ink: string
  inkSoft: string
  inkFaint: string
  up: string
  down: string
  you: string
}

type InteractionState =
  | null
  | {
      kind: 'pan_plot'
      startX: number
      startY: number
      lastX: number
      lastY: number
      unlockedY: boolean
      clickToCut: boolean
    }
  | { kind: 'drag_price_axis'; lastY: number }
  | { kind: 'drag_time_axis'; lastX: number }
  | {
      kind: 'drag_drawing_handle'
      drawingId: string
      handleId: string
      originPoints: AnchorPoint[]
      currentPoints: AnchorPoint[]
      moved: boolean
    }
  | {
      kind: 'drag_drawing_body'
      drawingId: string
      startX: number
      startY: number
      originPoints: AnchorPoint[]
      currentPoints: AnchorPoint[]
      moved: boolean
    }
  | {
      kind: 'drag_position_exit'
      id: string
      startY: number
      preview: OverlayDragPreview | null
    }
  | {
      kind: 'drag_overlay'
      hit: OverlayHit & { kind: OverlayDragKind }
      originPrice: number
      currentPrice: number
      moved: boolean
    }
  | {
      kind: 'create_position'
      tool: 'long_position' | 'short_position'
      startX: number
      startY: number
      entryAnchor: AnchorPoint
      draft: DraftDrawing
      dragged: boolean
    }

const clamp = (value: number, low: number, high: number): number =>
  Math.min(high, Math.max(low, value))

const clonePoints = (points: readonly AnchorPoint[]): AnchorPoint[] =>
  points.map((pt) => ({ ...pt }))

function pointsChanged(a: readonly AnchorPoint[], b: readonly AnchorPoint[]): boolean {
  if (a.length !== b.length) return true
  for (let i = 0; i < a.length; i++) {
    if (Math.abs(a[i].time - b[i].time) > 1e-9 || Math.abs(a[i].price - b[i].price) > 1e-9) {
      return true
    }
  }
  return false
}

function readThemeColors(canvas: HTMLCanvasElement): ThemeColors {
  const style = getComputedStyle(canvas)
  const read = (name: string, fallback: string) =>
    style.getPropertyValue(`--${name}`).trim() || fallback
  return {
    dial: read('dial', '#0a2a33'),
    deep: read('deep', '#061f27'),
    raised: read('raised', '#12363f'),
    line: read('line', '#1b434e'),
    ink: read('ink', '#e9f3dc'),
    inkSoft: read('ink-soft', '#a9c3c5'),
    inkFaint: read('ink-faint', '#7b9ea5'),
    up: read('up', '#36c79a'),
    down: read('down', '#e2805a'),
    you: read('you', '#c98f1e'),
  }
}

function buildGeometry(width: number, height: number, hasVolume: boolean): PlotGeometry {
  const plotWidth = Math.max(1, width - AXIS_WIDTH)
  const plotBottom = Math.max(HEADER_HEIGHT + 40, height - AXIS_HEIGHT)
  const plotHeight = Math.max(1, plotBottom - HEADER_HEIGHT)
  const priceTop = HEADER_HEIGHT + 10
  const priceBottom = Math.max(priceTop + 20, plotBottom - (hasVolume ? plotHeight * VOLUME_SHARE : 10))
  return {
    width,
    height,
    plotWidth,
    plotHeight,
    plotTop: HEADER_HEIGHT,
    plotBottom,
    priceTop,
    priceBottom,
    axisWidth: AXIS_WIDTH,
    axisHeight: AXIS_HEIGHT,
  }
}

export class TradingChartEngine {
  private readonly canvas: HTMLCanvasElement
  private readonly context: CanvasRenderingContext2D
  private readonly colors: ThemeColors
  private readonly resizeObserver: ResizeObserver
  private readonly pointers = new Map<number, { x: number; y: number }>()

  private scene: ChartScene | null = null
  private callbacks: ChartCallbacks = {}
  // Gold and the stock indices come without volume, so they get no volume strip or value.
  private hasVolume = true
  private geom: PlotGeometry = buildGeometry(800, 500, true)
  private viewport: ChartViewport = {
    leftBar: 0,
    rightBar: 100,
    priceLow: 90,
    priceHigh: 110,
    yMode: 'auto',
    scaleMode: 'linear',
    followNow: true,
  }

  private hasInitializedViewport = false
  private requestedHistoryForOldest: number | null = null
  private interaction: InteractionState = null
  private draft: DraftDrawing | null = null
  private draftStart: { x: number; y: number; dragged: boolean } | null = null
  private hover: { x: number; y: number } | null = null
  private lastMagnet: MagnetResult | null = null
  private ctrlDown = false
  private shiftDown = false
  private rafId = 0
  private dirty = false
  private destroyed = false

  constructor(canvas: HTMLCanvasElement, callbacks: ChartCallbacks = {}) {
    this.canvas = canvas
    const ctx = canvas.getContext('2d')
    if (!ctx) throw new Error('Could not acquire 2D canvas context.')
    this.context = ctx
    this.callbacks = callbacks
    this.colors = readThemeColors(canvas)

    this.resizeObserver = new ResizeObserver(() => this.measure())
    this.resizeObserver.observe(canvas)
    this.measure()

    canvas.addEventListener('wheel', this.onWheel, { passive: false })
    canvas.addEventListener('pointerdown', this.onPointerDown)
    canvas.addEventListener('pointermove', this.onPointerMove)
    canvas.addEventListener('pointerup', this.onPointerUp)
    canvas.addEventListener('pointercancel', this.onPointerCancel)
    canvas.addEventListener('pointerleave', this.onPointerLeave)
    canvas.addEventListener('dblclick', this.onDoubleClick)
    window.addEventListener('keydown', this.onKeyDown)
    window.addEventListener('keyup', this.onKeyUp)
    window.addEventListener('blur', this.onWindowBlur)

    if (document.fonts?.load) {
      void document.fonts.load('450 12px "Jost Variable"').then(
        () => {
          if (!this.destroyed) this.invalidate()
        },
        () => {},
      )
    }
  }

  destroy(): void {
    this.destroyed = true
    if (this.rafId) cancelAnimationFrame(this.rafId)
    this.rafId = 0
    this.dirty = false
    this.resizeObserver.disconnect()
    this.canvas.removeEventListener('wheel', this.onWheel)
    this.canvas.removeEventListener('pointerdown', this.onPointerDown)
    this.canvas.removeEventListener('pointermove', this.onPointerMove)
    this.canvas.removeEventListener('pointerup', this.onPointerUp)
    this.canvas.removeEventListener('pointercancel', this.onPointerCancel)
    this.canvas.removeEventListener('pointerleave', this.onPointerLeave)
    this.canvas.removeEventListener('dblclick', this.onDoubleClick)
    window.removeEventListener('keydown', this.onKeyDown)
    window.removeEventListener('keyup', this.onKeyUp)
    window.removeEventListener('blur', this.onWindowBlur)
  }

  setCallbacks(callbacks: ChartCallbacks): void {
    this.callbacks = callbacks
  }

  setScene(next: ChartScene): void {
    const prev = this.scene
    this.scene = next

    const hasVolume = next.candles.length === 0 || next.candles.some((candle) => candle[5] > 0)
    if (hasVolume !== this.hasVolume) {
      this.hasVolume = hasVolume
      this.geom = buildGeometry(this.geom.width, this.geom.height, hasVolume)
    }

    if (next.activeTool === 'cursor' || (this.draft && this.draft.tool !== next.activeTool)) {
      this.draft = null
      this.draftStart = null
    }

    const symbolChanged = prev !== null && prev.symbol !== next.symbol
    const sessionChanged =
      prev !== null && (prev.mode !== next.mode || prev.startEpochMin !== next.startEpochMin)
    const tfChanged = prev !== null && prev.timeframe !== next.timeframe

    if (symbolChanged || sessionChanged) {
      this.draft = null
      this.draftStart = null
      this.requestedHistoryForOldest = null
      this.interaction = null
      this.lastMagnet = null
      this.initViewport(next.candles)
    } else if (next.candles.length > 0 && (!this.hasInitializedViewport || prev?.candles.length === 0)) {
      this.initViewport(next.candles)
    } else if (tfChanged && prev) {
      this.requestedHistoryForOldest = null
      this.syncTimeframeViewport(prev, next)
    } else if (prev && next.candles.length > 0) {
      this.syncIncrementalCandles(prev.candles, next.candles)
    }

    this.notifyViewport()
    this.checkHistoryLoad()
    this.invalidate()
  }

  toggleLogScale(): ScaleMode {
    const nextMode: ScaleMode = this.viewport.scaleMode === 'log' ? 'linear' : 'log'
    this.setScaleMode(nextMode)
    return nextMode
  }

  setScaleMode(mode: ScaleMode): void {
    if (this.viewport.scaleMode === mode) return
    this.viewport = { ...this.viewport, scaleMode: mode }
    if (this.scene && this.viewport.yMode === 'auto') {
      this.viewport = resetAutoY(this.viewport, this.scene.candles)
    } else if (mode === 'log') {
      this.viewport = sanitizeLogViewport(this.viewport, this.scene?.candles ?? [])
    }
    this.notifyViewport()
    this.invalidate()
  }

  resetAutoY(): void {
    if (!this.scene) return
    this.viewport = resetAutoY(this.viewport, this.scene.candles)
    this.notifyViewport()
    this.invalidate()
  }

  resetView(): void {
    if (!this.scene) return
    this.initViewport(this.scene.candles)
    this.notifyViewport()
    this.invalidate()
  }

  fitBarRange(leftBar: number, rightBar: number): void {
    if (!this.scene || rightBar <= leftBar) return
    this.viewport = {
      ...this.viewport,
      leftBar,
      rightBar,
      followNow: false,
    }
    this.viewport = resetAutoY(this.viewport, this.scene.candles)
    this.notifyViewport()
    this.invalidate()
  }

  followNow(): void {
    if (!this.scene) return
    const span = this.viewport.rightBar - this.viewport.leftBar
    const lastBar = Math.max(0, this.scene.candles.length - 1)
    const rightBar = lastBar + span * 0.14
    this.viewport = {
      ...this.viewport,
      leftBar: rightBar - span,
      rightBar,
      followNow: true,
    }
    if (this.viewport.yMode === 'auto') {
      this.viewport = resetAutoY(this.viewport, this.scene.candles)
    }
    this.notifyViewport()
    this.invalidate()
  }

  cancelDraft(): void {
    this.draft = null
    this.draftStart = null
    this.invalidate()
  }

  getViewport(): ChartViewport {
    return { ...this.viewport }
  }

  private initViewport(candles: readonly Candle[]): void {
    const timePart = resetTimeViewport(candles.length, this.geom.plotWidth)
    const pricePart = fitAutoPriceRange(
      candles,
      timePart.leftBar,
      timePart.rightBar,
      this.viewport.scaleMode,
    )
    this.viewport = {
      ...this.viewport,
      ...timePart,
      ...pricePart,
      yMode: 'auto',
    }
    this.hasInitializedViewport = candles.length > 0
  }

  private syncTimeframeViewport(prev: ChartScene, next: ChartScene): void {
    if (this.viewport.followNow || prev.candles.length === 0 || next.candles.length === 0) {
      this.initViewport(next.candles)
      return
    }
    const oldSpan = this.viewport.rightBar - this.viewport.leftBar
    const centerTime = barToTime(
      prev.candles,
      (this.viewport.leftBar + this.viewport.rightBar) / 2,
      TF_MINUTES[prev.timeframe],
    )
    const newCenterBar = timeToBar(next.candles, centerTime, TF_MINUTES[next.timeframe])
    this.viewport = {
      ...this.viewport,
      leftBar: newCenterBar - oldSpan / 2,
      rightBar: newCenterBar + oldSpan / 2,
    }
    if (this.viewport.yMode === 'auto') {
      this.viewport = resetAutoY(this.viewport, next.candles)
    }
  }

  private syncIncrementalCandles(prev: readonly Candle[], next: readonly Candle[]): void {
    if (prev.length > 0 && next[next.length - 1][0] < prev[prev.length - 1][0]) {
      this.requestedHistoryForOldest = null
      this.initViewport(next)
      return
    }

    if (prev.length > 0 && next[0][0] < prev[0][0]) {
      const oldFirst = prev[0][0]
      const prepended = next.findIndex((c) => c[0] >= oldFirst)
      if (prepended > 0) {
        this.viewport = shiftViewportOnPrepend(this.viewport, prepended)
        this.requestedHistoryForOldest = null
      }
    }

    const appendedRight =
      prev.length > 0 && next[next.length - 1][0] > prev[prev.length - 1][0]

    if (this.viewport.followNow && appendedRight) {
      const span = this.viewport.rightBar - this.viewport.leftBar
      const rightBar = Math.max(0, next.length - 1) + span * 0.14
      this.viewport = {
        ...this.viewport,
        leftBar: rightBar - span,
        rightBar,
      }
    }

    if (this.viewport.yMode === 'auto') {
      this.viewport = resetAutoY(this.viewport, next)
    }
  }

  private measure(): void {
    const width = this.canvas.clientWidth
    const height = this.canvas.clientHeight
    if (width <= 0 || height <= 0) return
    const dpr = window.devicePixelRatio || 1
    this.canvas.width = Math.round(width * dpr)
    this.canvas.height = Math.round(height * dpr)
    this.context.setTransform(dpr, 0, 0, dpr, 0, 0)
    this.geom = buildGeometry(width, height, this.hasVolume)
    if (this.scene && !this.hasInitializedViewport && this.scene.candles.length > 0) {
      this.initViewport(this.scene.candles)
      this.notifyViewport()
    }
    this.invalidate()
  }

  private invalidate(): void {
    if (this.destroyed) return
    this.dirty = true
    if (this.rafId) return
    this.rafId = requestAnimationFrame(this.flushFrame)
  }

  private readonly flushFrame = (): void => {
    this.rafId = 0
    if (this.destroyed || !this.dirty) return
    this.dirty = false
    this.paint()
  }

  private notifyViewport(): void {
    this.callbacks.onViewportChange?.({ ...this.viewport })
  }

  private checkHistoryLoad(): void {
    if (!this.scene || !this.scene.hasMoreBefore || this.scene.candles.length === 0) return
    const oldest = this.scene.candles[0][0]
    if (this.viewport.leftBar < HISTORY_THRESHOLD_BARS && this.requestedHistoryForOldest !== oldest) {
      this.requestedHistoryForOldest = oldest
      this.callbacks.onNeedMoreHistory?.(oldest)
    }
  }

  private get isMagnetActive(): boolean {
    return this.ctrlDown || Boolean(this.scene?.magnetEnabled)
  }

  private isInsidePlot(x: number, y: number): boolean {
    return (
      x >= 0 &&
      x <= this.geom.plotWidth &&
      y >= this.geom.plotTop &&
      y <= this.geom.plotBottom
    )
  }

  private drawingContext(): DrawingContext {
    const scene = this.scene!
    return {
      candles: scene.candles,
      viewport: this.viewport,
      geom: this.geom,
      stepMin: TF_MINUTES[scene.timeframe],
      decimals: scene.decimals,
      mode: scene.mode,
      startEpochMin: scene.startEpochMin,
    }
  }

  private effectiveDrawings(): Drawing[] {
    if (!this.scene || this.scene.hideDrawings) return []
    const active = this.interaction
    if (
      active &&
      (active.kind === 'drag_drawing_handle' || active.kind === 'drag_drawing_body')
    ) {
      return this.scene.drawings.map((d) =>
        d.id === active.drawingId ? { ...d, points: active.currentPoints } : d,
      )
    }
    return this.scene.drawings
  }

  private activeOverlayPreview(): OverlayDragPreview | null {
    if (this.interaction?.kind === 'drag_position_exit') return this.interaction.preview
    if (this.interaction?.kind !== 'drag_overlay') return null
    return {
      kind: this.interaction.hit.kind,
      id: this.interaction.hit.id,
      price: this.interaction.currentPrice,
    }
  }

  private snapPointer(x: number, y: number, forceMagnet = false): MagnetResult {
    const scene = this.scene!
    return snapToCandleWick(
      x,
      y,
      scene.candles,
      this.viewport,
      this.geom,
      forceMagnet || this.isMagnetActive,
      TF_MINUTES[scene.timeframe],
    )
  }

  private updateCursor(x: number, y: number): void {
    if (!this.scene) return
    const zone = hitAxisZone(
      x,
      y,
      this.geom.width,
      this.geom.height,
      this.geom.axisWidth,
      this.geom.axisHeight,
    )
    if (this.interaction?.kind === 'drag_price_axis' || zone === 'price_axis') {
      this.canvas.style.cursor = 'ns-resize'
      return
    }
    if (this.interaction?.kind === 'drag_time_axis' || zone === 'time_axis') {
      this.canvas.style.cursor = 'ew-resize'
      return
    }
    if (zone === 'corner') {
      this.canvas.style.cursor = 'default'
      return
    }
    if (this.interaction?.kind === 'pan_plot') {
      this.canvas.style.cursor = 'grabbing'
      return
    }
    if (this.interaction?.kind === 'drag_overlay' || this.interaction?.kind === 'drag_position_exit') {
      this.canvas.style.cursor = 'ns-resize'
      return
    }
    if (
      this.interaction?.kind === 'drag_drawing_handle' ||
      this.interaction?.kind === 'drag_drawing_body'
    ) {
      this.canvas.style.cursor = 'grabbing'
      return
    }
    if (this.scene.pickMode || this.scene.activeTool !== 'cursor') {
      this.canvas.style.cursor = 'crosshair'
      return
    }

    if (!this.scene.readOnlyOverlays) {
      const overlayHit = hitTestOverlays(
        x,
        y,
        this.scene.positions,
        this.scene.orders,
        this.viewport,
        this.geom,
      )
      if (overlayHit) {
        const isButton =
          overlayHit.kind === 'position_close' || overlayHit.kind === 'order_cancel'
        this.canvas.style.cursor = isButton ? 'pointer' : 'ns-resize'
        return
      }
    }

    if (!this.scene.hideDrawings) {
      const drawHit = hitTestDrawings(
        this.scene.drawings,
        x,
        y,
        this.drawingContext(),
        this.scene.selectedDrawingId,
      )
      if (drawHit) {
        const hovered = this.scene.drawings.find((d) => d.id === drawHit.drawingId)
        this.canvas.style.cursor = hovered?.style.locked
          ? 'pointer'
          : drawHit.part === 'handle'
            ? 'grab'
            : 'move'
        return
      }
    }

    this.canvas.style.cursor = 'crosshair'
  }

  private readonly onWheel = (event: WheelEvent): void => {
    if (!this.scene) return
    event.preventDefault()
    const x = event.offsetX
    const y = event.offsetY
    const zone = hitAxisZone(
      x,
      y,
      this.geom.width,
      this.geom.height,
      this.geom.axisWidth,
      this.geom.axisHeight,
    )
    if (zone === 'price_axis') {
      this.viewport = scalePriceAxis(this.viewport, event.deltaY * 0.65, this.geom.plotHeight)
    } else {
      const factor = Math.exp(clamp(event.deltaY, -120, 120) * 0.0022)
      this.viewport = zoomAtX(this.viewport, factor, x, this.geom.plotWidth)
      if (this.viewport.yMode === 'auto') {
        this.viewport = resetAutoY(this.viewport, this.scene.candles)
      }
    }
    this.notifyViewport()
    this.checkHistoryLoad()
    this.invalidate()
  }

  private readonly onPointerDown = (event: PointerEvent): void => {
    if (!this.scene || event.button !== 0) return
    this.ctrlDown = event.ctrlKey
    this.shiftDown = event.shiftKey
    const x = event.offsetX
    const y = event.offsetY
    this.hover = { x, y }
    this.canvas.setPointerCapture(event.pointerId)
    this.pointers.set(event.pointerId, { x, y })
    if (this.pointers.size > 1) {
      if (this.interaction?.kind === 'pan_plot') this.interaction.clickToCut = false
      return
    }

    const zone = hitAxisZone(
      x,
      y,
      this.geom.width,
      this.geom.height,
      this.geom.axisWidth,
      this.geom.axisHeight,
    )
    if (zone === 'price_axis') {
      this.interaction = { kind: 'drag_price_axis', lastY: y }
      this.updateCursor(x, y)
      return
    }
    if (zone === 'time_axis') {
      this.interaction = { kind: 'drag_time_axis', lastX: x }
      this.updateCursor(x, y)
      return
    }
    if (zone === 'corner') return

    if (this.scene.pickMode) {
      if (this.scene.pickMode.kind === 'replay_cut') this.startPan(x, y, true)
      else this.handlePickClick(x, y)
      return
    }

    if (this.scene.activeTool !== 'cursor') {
      this.handleToolPointerDown(this.scene.activeTool, x, y)
      return
    }

    if (!this.scene.readOnlyOverlays) {
      const overlayHit = hitTestOverlays(
        x,
        y,
        this.scene.positions,
        this.scene.orders,
        this.viewport,
        this.geom,
      )
      if (overlayHit) {
        if (overlayHit.kind === 'position_close') {
          this.callbacks.onClosePosition?.(overlayHit.id)
          return
        }
        if (overlayHit.kind === 'order_cancel') {
          this.callbacks.onCancelOrder?.(overlayHit.id)
          return
        }
        this.interaction = overlayHit.kind === 'position_entry' ? {
          kind: 'drag_position_exit',
          id: overlayHit.id,
          startY: y,
          preview: null,
        } : {
          kind: 'drag_overlay',
          hit: overlayHit as OverlayHit & { kind: OverlayDragKind },
          originPrice: overlayHit.price,
          currentPrice: overlayHit.price,
          moved: false,
        }
        this.updateCursor(x, y)
        this.invalidate()
        return
      }
    }

    if (!this.scene.hideDrawings) {
      const drawCtx = this.drawingContext()
      const hit = hitTestDrawings(
        this.scene.drawings,
        x,
        y,
        drawCtx,
        this.scene.selectedDrawingId,
      )
      if (hit) {
        this.callbacks.onSelectDrawing?.(hit.drawingId)
        const target = this.scene.drawings.find((d) => d.id === hit.drawingId)
        if (target && canDragDrawing(target)) {
          if (hit.part === 'handle' && hit.handleId) {
            this.interaction = {
              kind: 'drag_drawing_handle',
              drawingId: target.id,
              handleId: hit.handleId,
              originPoints: clonePoints(target.points),
              currentPoints: clonePoints(target.points),
              moved: false,
            }
          } else {
            this.interaction = {
              kind: 'drag_drawing_body',
              drawingId: target.id,
              startX: x,
              startY: y,
              originPoints: clonePoints(target.points),
              currentPoints: clonePoints(target.points),
              moved: false,
            }
          }
        }
        this.updateCursor(x, y)
        this.invalidate()
        return
      }
    }

    if (this.scene.selectedDrawingId !== null) {
      this.callbacks.onSelectDrawing?.(null)
    }

    this.startPan(x, y, false)
  }

  private startPan(x: number, y: number, clickToCut: boolean): void {
    this.interaction = {
      kind: 'pan_plot',
      startX: x,
      startY: y,
      lastX: x,
      lastY: y,
      unlockedY: this.viewport.yMode === 'manual',
      clickToCut,
    }
    this.updateCursor(x, y)
  }

  private handlePickClick(x: number, y: number): void {
    const scene = this.scene!
    const pick = scene.pickMode
    if (!pick) return

    if (pick.kind === 'replay_cut') {
      if (!this.isInsidePlot(x, y)) return
      const bar = Math.round(
        xToBar(x, this.viewport.leftBar, this.viewport.rightBar, this.geom.plotWidth),
      )
      const candle = scene.candles[bar]
      if (candle) this.callbacks.onPickReplayCut?.(candle[0] + (scene.startEpochMin ?? 0))
      return
    }

    const snap = this.snapPointer(x, y)
    this.callbacks.onPickPrice?.(Math.max(1e-8, snap.price))
  }

  private handleToolPointerDown(tool: DrawableTool, x: number, y: number): void {
    const scene = this.scene!
    const snap = this.snapPointer(x, y)
    const anchor: AnchorPoint = { time: snap.time, price: snap.price }
    this.lastMagnet = snap.snapped ? snap : null

    if (tool === 'horizontal' || tool === 'vertical') {
      this.callbacks.onCreateDrawing?.({
        symbol: scene.symbol,
        tool,
        points: [anchor],
        style: createDefaultStyle(tool),
      })
      this.callbacks.onToolComplete?.()
      this.invalidate()
      return
    }

    if (tool === 'long_position' || tool === 'short_position') {
      const drawCtx = this.drawingContext()
      const points = createPositionAnchors(tool, anchor, drawCtx)
      this.interaction = {
        kind: 'create_position',
        tool,
        startX: x,
        startY: y,
        entryAnchor: anchor,
        draft: { tool, points, style: createDefaultStyle(tool) },
        dragged: false,
      }
      this.invalidate()
      return
    }

    if (tool === 'path') {
      if (!this.draft) {
        this.draft = {
          tool: 'path',
          points: [anchor, anchor],
          style: createDefaultStyle('path'),
        }
      } else {
        const next = clonePoints(this.draft.points)
        next[next.length - 1] = anchor
        next.push(anchor)
        this.draft = { ...this.draft, points: next }
      }
      this.invalidate()
      return
    }

    if (!this.draft) {
      this.draft = {
        tool,
        points: [anchor, anchor],
        style: createDefaultStyle(tool),
      }
      this.draftStart = { x, y, dragged: false }
      this.invalidate()
      return
    }

    const finalAnchor = this.resolveLineSecondAnchor(tool, this.draft.points[0], anchor)
    this.callbacks.onCreateDrawing?.({
      symbol: scene.symbol,
      tool,
      points: [this.draft.points[0], finalAnchor],
      style: this.draft.style,
    })
    this.draft = null
    this.draftStart = null
    this.callbacks.onToolComplete?.()
    this.invalidate()
  }

  private resolveLineSecondAnchor(
    tool: DrawableTool,
    origin: AnchorPoint,
    target: AnchorPoint,
  ): AnchorPoint {
    if (!this.shiftDown || (tool !== 'trend' && tool !== 'ray' && tool !== 'extended')) {
      return target
    }
    const drawCtx = this.drawingContext()
    const locked = snapAngle45(anchorToScreen(origin, drawCtx), anchorToScreen(target, drawCtx))
    return screenToAnchor(locked.x, locked.y, drawCtx)
  }

  private updateDraftPreview(x: number, y: number): void {
    if (!this.draft) return
    const snap = this.snapPointer(x, y)
    this.lastMagnet = snap.snapped ? snap : null
    const anchor: AnchorPoint = { time: snap.time, price: snap.price }
    if (
      this.draftStart &&
      Math.hypot(x - this.draftStart.x, y - this.draftStart.y) > DRAG_COMMIT_PX
    ) {
      this.draftStart.dragged = true
    }
    const nextPoints = clonePoints(this.draft.points)
    if (this.draft.tool === 'path') {
      nextPoints[nextPoints.length - 1] = anchor
    } else {
      nextPoints[1] = this.resolveLineSecondAnchor(this.draft.tool, nextPoints[0], anchor)
    }
    this.draft = { ...this.draft, points: nextPoints }
  }

  private readonly onPointerMove = (event: PointerEvent): void => {
    if (!this.scene) return
    this.ctrlDown = event.ctrlKey
    this.shiftDown = event.shiftKey
    const x = event.offsetX
    const y = event.offsetY
    this.hover = { x, y }
    const prevPoint = this.pointers.get(event.pointerId)

    if (prevPoint && this.pointers.size >= 2) {
      const other = [...this.pointers].find(([id]) => id !== event.pointerId)?.[1]
      this.pointers.set(event.pointerId, { x, y })
      if (other) {
        const gapBefore = Math.max(20, Math.hypot(prevPoint.x - other.x, prevPoint.y - other.y))
        const gapNow = Math.max(20, Math.hypot(x - other.x, y - other.y))
        this.viewport = zoomAtX(
          this.viewport,
          gapBefore / gapNow,
          (x + other.x) / 2,
          this.geom.plotWidth,
        )
        if (this.viewport.yMode === 'auto') {
          this.viewport = resetAutoY(this.viewport, this.scene.candles)
        }
        this.notifyViewport()
        this.checkHistoryLoad()
        this.invalidate()
      }
      return
    }

    if (prevPoint) this.pointers.set(event.pointerId, { x, y })

    this.lastMagnet = null
    const active = this.interaction
    if (active) {
      this.handleInteractionMove(active, x, y)
      this.invalidate()
      return
    }

    if (this.draft) {
      this.updateDraftPreview(x, y)
    } else if (
      this.isInsidePlot(x, y) &&
      (this.scene.activeTool !== 'cursor' ||
        (this.scene.pickMode && this.scene.pickMode.kind !== 'replay_cut'))
    ) {
      const snap = this.snapPointer(x, y)
      this.lastMagnet = snap.snapped ? snap : null
    }

    this.updateCursor(x, y)
    this.invalidate()
  }

  private handleInteractionMove(
    active: NonNullable<InteractionState>,
    x: number,
    y: number,
  ): void {
    const scene = this.scene!
    switch (active.kind) {
      case 'drag_price_axis': {
        this.viewport = scalePriceAxis(this.viewport, y - active.lastY, this.geom.plotHeight)
        active.lastY = y
        this.notifyViewport()
        return
      }
      case 'drag_time_axis': {
        this.viewport = scaleTimeAxis(this.viewport, x - active.lastX, this.geom.plotWidth)
        active.lastX = x
        if (this.viewport.yMode === 'auto') {
          this.viewport = resetAutoY(this.viewport, scene.candles)
        }
        this.notifyViewport()
        this.checkHistoryLoad()
        return
      }
      case 'pan_plot': {
        if (active.clickToCut) {
          if (Math.hypot(x - active.startX, y - active.startY) <= DRAG_COMMIT_PX) return
          active.clickToCut = false
        }
        if (!active.unlockedY && Math.abs(y - active.startY) > UNLOCK_Y_DRAG_PX) {
          active.unlockedY = true
        }
        this.viewport = panPlot(
          this.viewport,
          x - active.lastX,
          y - active.lastY,
          this.geom.plotWidth,
          this.geom.priceBottom - this.geom.priceTop,
          active.unlockedY,
        )
        active.lastX = x
        active.lastY = y
        if (this.viewport.yMode === 'auto') {
          this.viewport = resetAutoY(this.viewport, scene.candles)
        }
        this.notifyViewport()
        this.checkHistoryLoad()
        return
      }
      case 'drag_position_exit': {
        const snap = this.snapPointer(x, y)
        active.preview = Math.abs(y - active.startY) > DRAG_COMMIT_PX
          ? positionExitPreview(active.id, snap.price, scene)
          : null
        this.lastMagnet = active.preview && snap.snapped ? snap : null
        return
      }
      case 'drag_overlay': {
        const snap = this.snapPointer(x, y)
        const clamped = clampOverlayDragPrice(active.hit, snap.price, scene)
        if (clamped !== null) {
          this.lastMagnet =
            snap.snapped && Math.abs(clamped - snap.price) <= 1e-9 ? snap : null
          active.currentPrice = clamped
          if (Math.abs(clamped - active.originPrice) > 1e-9) active.moved = true
        } else {
          this.lastMagnet = null
        }
        return
      }
      case 'drag_drawing_handle': {
        const target = scene.drawings.find((d) => d.id === active.drawingId)
        if (!target) return
        const snap = this.snapPointer(x, y)
        this.lastMagnet = snap.snapped ? snap : null
        const baseDrawing: Drawing = { ...target, points: active.originPoints }
        active.currentPoints = applyHandleDrag(
          baseDrawing,
          active.handleId,
          { time: snap.time, price: snap.price },
          this.drawingContext(),
          this.shiftDown,
        )
        active.moved = pointsChanged(active.originPoints, active.currentPoints)
        return
      }
      case 'drag_drawing_body': {
        const target = scene.drawings.find((d) => d.id === active.drawingId)
        if (!target) return
        if (
          this.isMagnetActive &&
          (target.tool === 'horizontal' || target.tool === 'vertical')
        ) {
          const snap = this.snapPointer(x, y)
          this.lastMagnet = snap.snapped ? snap : null
          const base = active.originPoints[0] ?? { time: snap.time, price: snap.price }
          active.currentPoints =
            target.tool === 'horizontal'
              ? [{ time: base.time, price: snap.price }]
              : [{ time: snap.time, price: base.price }]
          active.moved = pointsChanged(active.originPoints, active.currentPoints)
          return
        }
        const barSpan = this.viewport.rightBar - this.viewport.leftBar
        const deltaBars = ((x - active.startX) / Math.max(1, this.geom.plotWidth)) * barSpan
        const deltaY = y - active.startY
        const baseDrawing: Drawing = { ...target, points: active.originPoints }
        active.currentPoints = translateDrawing(
          baseDrawing,
          deltaBars,
          deltaY,
          this.drawingContext(),
        )
        active.moved = pointsChanged(active.originPoints, active.currentPoints)
        return
      }
      case 'create_position': {
        if (Math.hypot(x - active.startX, y - active.startY) > DRAG_COMMIT_PX) {
          active.dragged = true
        }
        if (active.dragged) {
          const snap = this.snapPointer(x, y)
          this.lastMagnet = snap.snapped ? snap : null
          active.draft = {
            ...active.draft,
            points: createPositionAnchors(
              active.tool,
              active.entryAnchor,
              this.drawingContext(),
              { time: snap.time, price: snap.price },
            ),
          }
        }
        return
      }
    }
  }

  private readonly onPointerUp = (event: PointerEvent): void => {
    this.pointers.delete(event.pointerId)
    if (!this.scene) return
    const x = event.offsetX
    const y = event.offsetY
    const active = this.interaction
    this.interaction = null

    if (active?.kind === 'pan_plot' && active.clickToCut) {
      if (
        this.scene.pickMode?.kind === 'replay_cut' &&
        Math.hypot(x - active.startX, y - active.startY) <= DRAG_COMMIT_PX
      ) {
        this.handlePickClick(x, y)
      }
    } else if (active) {
      if (active.kind === 'drag_position_exit') this.handleInteractionMove(active, x, y)
      this.commitInteraction(active)
    } else if (
      this.draft &&
      this.draft.tool !== 'path' &&
      this.draftStart?.dragged
    ) {
      this.callbacks.onCreateDrawing?.({
        symbol: this.scene.symbol,
        tool: this.draft.tool,
        points: clonePoints(this.draft.points),
        style: this.draft.style,
      })
      this.draft = null
      this.draftStart = null
      this.callbacks.onToolComplete?.()
    } else {
      this.draftStart = null
    }

    this.updateCursor(x, y)
    this.invalidate()
  }

  private commitInteraction(active: NonNullable<InteractionState>): void {
    const scene = this.scene!
    switch (active.kind) {
      case 'drag_position_exit': {
        const exit = active.preview
        if (exit) {
          this.callbacks.onUpdatePositionTpSl?.(
            exit.id, exit.kind === 'position_tp' ? { tpPrice: exit.price } : { slPrice: exit.price },
          )
        }
        return
      }
      case 'drag_overlay': {
        if (!active.moved || Math.abs(active.currentPrice - active.originPrice) <= 1e-9) return
        const validPrice = clampOverlayDragPrice(active.hit, active.currentPrice, scene)
        if (validPrice === null || Math.abs(validPrice - active.originPrice) <= 1e-9) return
        if (active.hit.kind === 'position_tp') {
          this.callbacks.onUpdatePositionTpSl?.(active.hit.id, { tpPrice: validPrice })
        } else if (active.hit.kind === 'position_sl') {
          this.callbacks.onUpdatePositionTpSl?.(active.hit.id, { slPrice: validPrice })
        } else if (active.hit.kind === 'order_entry') {
          this.callbacks.onUpdateOrderPrices?.(active.hit.id, { limitPrice: validPrice })
        } else if (active.hit.kind === 'order_tp') {
          this.callbacks.onUpdateOrderPrices?.(active.hit.id, { tpPrice: validPrice })
        } else if (active.hit.kind === 'order_sl') {
          this.callbacks.onUpdateOrderPrices?.(active.hit.id, { slPrice: validPrice })
        }
        return
      }
      case 'drag_drawing_handle':
      case 'drag_drawing_body': {
        if (!active.moved || !pointsChanged(active.originPoints, active.currentPoints)) return
        this.callbacks.onUpdateDrawing?.(active.drawingId, clonePoints(active.currentPoints))
        return
      }
      case 'create_position': {
        this.callbacks.onCreateDrawing?.({
          symbol: scene.symbol,
          tool: active.tool,
          points: clonePoints(active.draft.points),
          style: active.draft.style,
        })
        this.callbacks.onToolComplete?.()
        return
      }
      case 'pan_plot':
      case 'drag_price_axis':
      case 'drag_time_axis':
        return
    }
  }

  private readonly onPointerCancel = (event: PointerEvent): void => {
    this.pointers.delete(event.pointerId)
    this.interaction = null
    this.invalidate()
  }

  private readonly onPointerLeave = (): void => {
    this.hover = null
    this.lastMagnet = null
    this.invalidate()
  }

  private readonly onDoubleClick = (event: MouseEvent): void => {
    if (!this.scene) return
    const x = event.offsetX
    const y = event.offsetY
    const zone = hitAxisZone(
      x,
      y,
      this.geom.width,
      this.geom.height,
      this.geom.axisWidth,
      this.geom.axisHeight,
    )
    if (zone === 'price_axis') {
      this.resetAutoY()
      return
    }
    if (zone === 'time_axis') {
      this.resetView()
      return
    }
    if (this.draft?.tool === 'path') {
      this.finishPathDraft()
    }
  }

  private finishPathDraft(): void {
    if (!this.scene || !this.draft || this.draft.tool !== 'path') return
    const raw = this.draft.points
    const cleaned = raw.length > 2 ? raw.slice(0, -1) : raw
    const deduped: AnchorPoint[] = []
    for (const pt of cleaned) {
      const prev = deduped[deduped.length - 1]
      if (!prev || prev.time !== pt.time || prev.price !== pt.price) {
        deduped.push(pt)
      }
    }
    const style = this.draft.style
    this.draft = null
    this.draftStart = null
    if (deduped.length >= 2) {
      this.callbacks.onCreateDrawing?.({
        symbol: this.scene.symbol,
        tool: 'path',
        points: deduped,
        style,
      })
    }
    this.callbacks.onToolComplete?.()
    this.invalidate()
  }

  private readonly onKeyDown = (event: KeyboardEvent): void => {
    const target = event.target as HTMLElement | null
    const tag = target?.tagName
    const isInput =
      tag === 'INPUT' ||
      tag === 'TEXTAREA' ||
      tag === 'SELECT' ||
      Boolean(target?.isContentEditable)

    if (event.key === 'Control') {
      this.ctrlDown = true
      this.reapplyModifiers()
      this.invalidate()
      return
    }
    if (event.key === 'Shift') {
      this.shiftDown = true
      this.reapplyModifiers()
      this.invalidate()
      return
    }
    if (isInput) return
    if (typeof document !== 'undefined' && Boolean(document.querySelector?.('dialog[open]'))) {
      return
    }

    const lowerKey = event.key.toLowerCase()
    if (event.ctrlKey || event.metaKey) {
      if (lowerKey === 'z') {
        event.preventDefault()
        if (event.shiftKey) this.callbacks.onRedo?.()
        else this.callbacks.onUndo?.()
        return
      }
      if (lowerKey === 'y') {
        event.preventDefault()
        this.callbacks.onRedo?.()
        return
      }
    }

    if (event.key === 'Delete' || event.key === 'Backspace') {
      const selectedId = this.scene?.selectedDrawingId
      if (selectedId) {
        const selected = this.scene?.drawings.find((d) => d.id === selectedId)
        if (selected && !selected.style.locked) {
          event.preventDefault()
          this.callbacks.onDeleteDrawing?.(selected.id)
        }
      }
      return
    }

    if (event.key === 'Enter' && this.draft?.tool === 'path') {
      event.preventDefault()
      this.finishPathDraft()
      return
    }
    if (event.key === 'Escape') {
      if (this.interaction) {
        this.interaction = null
        this.invalidate()
        return
      }
      if (this.draft?.tool === 'path' && this.draft.points.length >= 3) {
        this.finishPathDraft()
        return
      }
      if (this.draft) {
        this.cancelDraft()
        this.callbacks.onToolComplete?.()
        return
      }
      if (this.scene?.pickMode) {
        this.callbacks.onCancelPickMode?.()
        return
      }
      if (this.scene?.selectedDrawingId) {
        this.callbacks.onSelectDrawing?.(null)
      }
    }
  }

  private readonly onKeyUp = (event: KeyboardEvent): void => {
    if (event.key === 'Control') {
      this.ctrlDown = false
      this.reapplyModifiers()
      this.invalidate()
    } else if (event.key === 'Shift') {
      this.shiftDown = false
      this.reapplyModifiers()
      this.invalidate()
    }
  }

  private readonly onWindowBlur = (): void => {
    this.ctrlDown = false
    this.shiftDown = false
    this.reapplyModifiers()
    this.invalidate()
  }

  private reapplyModifiers(): void {
    if (!this.scene || !this.hover) {
      this.lastMagnet = null
      return
    }
    const active = this.interaction
    if (
      active &&
      (active.kind === 'drag_overlay' ||
        active.kind === 'drag_position_exit' ||
        active.kind === 'drag_drawing_handle' ||
        active.kind === 'drag_drawing_body' ||
        active.kind === 'create_position')
    ) {
      this.lastMagnet = null
      this.handleInteractionMove(active, this.hover.x, this.hover.y)
      return
    }
    if (this.draft) {
      this.lastMagnet = null
      this.updateDraftPreview(this.hover.x, this.hover.y)
      return
    }
    this.refreshHoverMagnet()
  }

  private refreshHoverMagnet(): void {
    const active = this.interaction
    if (
      !this.scene ||
      !this.hover ||
      !this.isInsidePlot(this.hover.x, this.hover.y) ||
      active?.kind === 'drag_price_axis' ||
      active?.kind === 'drag_time_axis'
    ) {
      this.lastMagnet = null
      return
    }
    const isOneAnchorBodyDrag =
      active?.kind === 'drag_drawing_body' &&
      this.scene.drawings.some(
        (d) => d.id === active.drawingId && (d.tool === 'horizontal' || d.tool === 'vertical'),
      )
    const wantsSnap =
      this.scene.activeTool !== 'cursor' ||
      active?.kind === 'drag_overlay' ||
      active?.kind === 'drag_position_exit' ||
      active?.kind === 'drag_drawing_handle' ||
      active?.kind === 'create_position' ||
      isOneAnchorBodyDrag ||
      (this.scene.pickMode !== null && this.scene.pickMode.kind !== 'replay_cut')
    if (!wantsSnap) {
      this.lastMagnet = null
      return
    }
    const snap = this.snapPointer(this.hover.x, this.hover.y)
    this.lastMagnet = snap.snapped ? snap : null
  }

  private paint(): void {
    const ctx = this.context
    const { width, height, plotWidth, plotTop, plotBottom } = this.geom
    ctx.clearRect(0, 0, width, height)
    ctx.fillStyle = this.colors.dial
    ctx.fillRect(0, 0, width, height)
    if (!this.scene) return

    ctx.font = '450 12px "Jost Variable", sans-serif'
    ctx.textBaseline = 'middle'

    this.paintFutureZone()
    this.paintGridAndTicks()

    ctx.save()
    ctx.beginPath()
    ctx.rect(0, plotTop, plotWidth, plotBottom - plotTop)
    ctx.clip()

    this.paintHighlightOverlay()
    this.paintCandlesAndVolume()
    this.paintIndicators()

    const drawCtx = this.drawingContext()
    const visibleDrawings = this.effectiveDrawings()
    const activeDraft =
      this.interaction?.kind === 'create_position' ? this.interaction.draft : this.draft
    renderDrawings(ctx, visibleDrawings, drawCtx, this.scene.selectedDrawingId, activeDraft)

    this.paintMarkers()
    renderOverlays(
      ctx,
      this.scene.positions,
      this.scene.orders,
      this.viewport,
      this.geom,
      this.activeOverlayPreview(),
      Boolean(this.scene.readOnlyOverlays),
    )
    this.paintPickModeOverlay()
    this.paintCrosshair()
    this.paintMagnetReticle()
    ctx.restore()

    this.paintAxisChrome()
    this.paintLastPriceLine()
    renderDrawingAxisBadges(ctx, visibleDrawings, drawCtx)
    renderOverlayAxisBadges(
      ctx,
      this.scene.positions,
      this.scene.orders,
      this.viewport,
      this.geom,
      this.scene.decimals,
      this.activeOverlayPreview(),
      Boolean(this.scene.readOnlyOverlays),
    )
    this.paintHoverAxisTags()
    this.paintHeader()
  }

  private paintFutureZone(): void {
    const scene = this.scene!
    const nowBar = timeToBar(scene.candles, scene.nowTime, TF_MINUTES[scene.timeframe]) + 0.5
    const fromX = clamp(
      barToX(nowBar, this.viewport.leftBar, this.viewport.rightBar, this.geom.plotWidth),
      0,
      this.geom.plotWidth,
    )
    if (fromX >= this.geom.plotWidth) return
    this.context.fillStyle = this.colors.deep
    this.context.fillRect(
      fromX,
      this.geom.plotTop,
      this.geom.plotWidth - fromX,
      this.geom.plotBottom - this.geom.plotTop,
    )
  }

  private paintGridAndTicks(): void {
    const ctx = this.context
    const scene = this.scene!
    const { plotWidth, plotTop, plotBottom, priceTop, priceBottom } = this.geom

    const priceTicks = computePriceTicks(
      this.viewport.priceLow,
      this.viewport.priceHigh,
      priceTop,
      priceBottom,
      this.viewport.scaleMode,
      scene.decimals,
    )
    ctx.fillStyle = this.colors.line
    for (const tick of priceTicks) {
      ctx.globalAlpha = 0.55
      ctx.fillRect(0, Math.round(tick.y), plotWidth, 1)
      ctx.globalAlpha = 1
      ctx.fillStyle = this.colors.inkFaint
      ctx.textAlign = 'left'
      ctx.fillText(tick.label, plotWidth + 8, tick.y)
      ctx.fillStyle = this.colors.line
    }

    const timeTicks = computeTimeTicks(
      scene.candles,
      this.viewport.leftBar,
      this.viewport.rightBar,
      plotWidth,
      TF_MINUTES[scene.timeframe],
      scene.mode,
      scene.startEpochMin,
    )
    for (const tick of timeTicks) {
      const rx = Math.round(tick.x)
      ctx.fillStyle = this.colors.line
      ctx.globalAlpha = tick.isMajor ? 0.65 : 0.35
      ctx.fillRect(rx, plotTop, 1, plotBottom - plotTop)
      ctx.globalAlpha = 1
      ctx.fillRect(rx, plotBottom, 1, 5)
      ctx.fillStyle = tick.isMajor ? this.colors.inkSoft : this.colors.inkFaint
      ctx.textAlign = 'center'
      const labelX = clamp(rx, 36, plotWidth - 36)
      ctx.fillText(tick.label, labelX, plotBottom + 15)
    }
  }

  private paintHighlightOverlay(): void {
    const highlight = this.scene!.highlight
    if (!highlight) return
    const step = TF_MINUTES[this.scene!.timeframe]
    const fromX = clamp(
      barToX(
        timeToBar(this.scene!.candles, highlight.fromTime, step) - 0.5,
        this.viewport.leftBar,
        this.viewport.rightBar,
        this.geom.plotWidth,
      ),
      0,
      this.geom.plotWidth,
    )
    const toX = clamp(
      barToX(
        timeToBar(this.scene!.candles, highlight.toTime, step) + 0.5,
        this.viewport.leftBar,
        this.viewport.rightBar,
        this.geom.plotWidth,
      ),
      0,
      this.geom.plotWidth,
    )
    const ctx = this.context
    const h = this.geom.plotBottom - this.geom.plotTop
    ctx.fillStyle = 'rgba(6, 31, 39, 0.5)'
    if (fromX > 0) ctx.fillRect(0, this.geom.plotTop, fromX, h)
    if (toX < this.geom.plotWidth) ctx.fillRect(toX, this.geom.plotTop, this.geom.plotWidth - toX, h)
    ctx.fillStyle = 'rgba(240, 190, 82, 0.06)'
    if (toX > fromX) ctx.fillRect(fromX, this.geom.plotTop, toX - fromX, h)
  }

  private paintIndicators(): void {
    const { indicatorSeries } = this.scene!
    if (!indicatorSeries?.length) return
    const ctx = this.context
    const { leftBar, rightBar, priceLow, priceHigh, scaleMode } = this.viewport
    const { plotWidth, priceTop, priceBottom } = this.geom
    const colors = ['#7fbafa', '#f0be52', '#d2a4f5', '#55d6ba']
    ctx.save()
    ctx.beginPath()
    ctx.rect(0, priceTop, plotWidth, priceBottom - priceTop)
    ctx.clip()
    ctx.lineWidth = 1.5
    indicatorSeries.forEach((values, i) => {
      ctx.strokeStyle = colors[i % colors.length]
      ctx.beginPath()
      let started = false
      for (let bar = Math.max(0, Math.floor(leftBar)); bar <= Math.min(values.length - 1, Math.ceil(rightBar)); bar++) {
        const price = values[bar]
        if (price === null || (scaleMode === 'log' && price <= 0)) {
          started = false
          continue
        }
        const x = barToX(bar, leftBar, rightBar, plotWidth)
        const y = priceToY(price, priceLow, priceHigh, priceTop, priceBottom, scaleMode)
        if (started) ctx.lineTo(x, y)
        else ctx.moveTo(x, y)
        started = true
      }
      ctx.stroke()
    })
    ctx.restore()
  }

  private paintCandlesAndVolume(): void {
    const ctx = this.context
    const { candles } = this.scene!
    if (candles.length === 0) return

    const first = Math.max(0, Math.floor(this.viewport.leftBar) - 1)
    const last = Math.min(candles.length - 1, Math.ceil(this.viewport.rightBar) + 1)
    if (first > last) return

    let maxVol = 0
    for (let i = first; i <= last; i++) {
      if (candles[i][5] > maxVol) maxVol = candles[i][5]
    }

    const slot = this.geom.plotWidth / Math.max(1e-3, this.viewport.rightBar - this.viewport.leftBar)
    const bodyWidth = Math.max(1, Math.min(28, slot * 0.7))
    const wickWidth = clamp(slot * 0.14, 1, 2)
    const volHeight = this.geom.plotHeight * VOLUME_SHARE

    const upBodies = new Path2D()
    const downBodies = new Path2D()
    const upVols = new Path2D()
    const downVols = new Path2D()

    for (let i = first; i <= last; i++) {
      const [, open, high, low, close, volume] = candles[i]
      const cx = barToX(i, this.viewport.leftBar, this.viewport.rightBar, this.geom.plotWidth)
      const yOpen = priceToY(
        open,
        this.viewport.priceLow,
        this.viewport.priceHigh,
        this.geom.priceTop,
        this.geom.priceBottom,
        this.viewport.scaleMode,
      )
      const yClose = priceToY(
        close,
        this.viewport.priceLow,
        this.viewport.priceHigh,
        this.geom.priceTop,
        this.geom.priceBottom,
        this.viewport.scaleMode,
      )
      const yHigh = priceToY(
        high,
        this.viewport.priceLow,
        this.viewport.priceHigh,
        this.geom.priceTop,
        this.geom.priceBottom,
        this.viewport.scaleMode,
      )
      const yLow = priceToY(
        low,
        this.viewport.priceLow,
        this.viewport.priceHigh,
        this.geom.priceTop,
        this.geom.priceBottom,
        this.viewport.scaleMode,
      )

      const isUp = close >= open
      const bodyPath = isUp ? upBodies : downBodies
      bodyPath.rect(cx - wickWidth / 2, yHigh, wickWidth, Math.max(1, yLow - yHigh))
      if (slot > 1.8) {
        const top = Math.min(yOpen, yClose)
        const h = Math.max(1, Math.abs(yClose - yOpen))
        bodyPath.rect(cx - bodyWidth / 2, top, bodyWidth, h)
      }

      if (maxVol > 0 && volume > 0) {
        const tall = (volume / maxVol) * volHeight * 0.85
        const volPath = isUp ? upVols : downVols
        volPath.rect(cx - bodyWidth / 2, this.geom.plotBottom - tall, bodyWidth, tall)
      }
    }

    ctx.globalAlpha = 0.22
    ctx.fillStyle = this.colors.up
    ctx.fill(upVols)
    ctx.fillStyle = this.colors.down
    ctx.fill(downVols)

    ctx.globalAlpha = 1
    ctx.fillStyle = this.colors.up
    ctx.fill(upBodies)
    ctx.fillStyle = this.colors.down
    ctx.fill(downBodies)
  }

  private paintMarkers(): void {
    const markers = this.scene!.markers
    if (!markers || markers.length === 0) return
    const ctx = this.context
    const step = TF_MINUTES[this.scene!.timeframe]

    for (const marker of markers) {
      const bar = timeToBar(this.scene!.candles, marker.time, step)
      const x = barToX(bar, this.viewport.leftBar, this.viewport.rightBar, this.geom.plotWidth)
      const y = priceToY(
        marker.price,
        this.viewport.priceLow,
        this.viewport.priceHigh,
        this.geom.priceTop,
        this.geom.priceBottom,
        this.viewport.scaleMode,
      )
      const color =
        marker.kind === 'long'
          ? this.colors.up
          : marker.kind === 'short'
            ? this.colors.down
            : this.colors.you
      const size = 7

      ctx.save()
      ctx.beginPath()
      if (marker.kind === 'long') {
        ctx.moveTo(x, y - size)
        ctx.lineTo(x + size, y + size * 0.7)
        ctx.lineTo(x - size, y + size * 0.7)
        ctx.closePath()
      } else if (marker.kind === 'short') {
        ctx.moveTo(x, y + size)
        ctx.lineTo(x + size, y - size * 0.7)
        ctx.lineTo(x - size, y - size * 0.7)
        ctx.closePath()
      } else {
        ctx.arc(x, y, size * 0.65, 0, Math.PI * 2)
      }
      ctx.lineWidth = 3
      ctx.strokeStyle = this.colors.deep
      ctx.stroke()
      ctx.fillStyle = color
      ctx.fill()
      ctx.restore()
    }
  }

  private paintPickModeOverlay(): void {
    const pick = this.scene!.pickMode
    if (!pick || !this.hover) return
    const ctx = this.context
    const { plotWidth, plotTop, plotBottom } = this.geom
    const scene = this.scene!

    if (pick.kind === 'replay_cut') {
      if (this.interaction?.kind === 'pan_plot' || !this.isInsidePlot(this.hover.x, this.hover.y)) {
        return
      }
      const bar = Math.round(
        xToBar(this.hover.x, this.viewport.leftBar, this.viewport.rightBar, plotWidth),
      )
      const candle = scene.candles[bar]
      if (!candle) return
      const cutX = barToX(bar, this.viewport.leftBar, this.viewport.rightBar, plotWidth)
      const isUtc = scene.mode === 'replay' || scene.startEpochMin !== undefined
      const labelTime = candle[0] + (scene.startEpochMin ?? 0)

      ctx.save()
      ctx.fillStyle = 'rgba(4, 19, 24, 0.62)'
      ctx.fillRect(cutX, plotTop, Math.max(0, plotWidth - cutX), plotBottom - plotTop)

      ctx.strokeStyle = '#f0be52'
      ctx.lineWidth = 2
      ctx.setLineDash([6, 4])
      ctx.beginPath()
      ctx.moveTo(cutX, plotTop)
      ctx.lineTo(cutX, plotBottom)
      ctx.stroke()
      ctx.setLineDash([])

      const text = `✂ Cut Replay · ${formatMomentLabel(labelTime, scene.timeframe, isUtc)}`
      ctx.font = '600 12px "Jost Variable", sans-serif'
      const tw = ctx.measureText(text).width + 20
      const bx = clamp(cutX - tw / 2, 10, plotWidth - tw - 10)
      ctx.fillStyle = '#f0be52'
      ctx.beginPath()
      ctx.roundRect(bx, plotTop + 10, tw, 24, 5)
      ctx.fill()
      ctx.fillStyle = '#061f27'
      ctx.textAlign = 'center'
      ctx.fillText(text, bx + tw / 2, plotTop + 22.5)
      ctx.restore()
      return
    }

    const snap = this.snapPointer(this.hover.x, this.hover.y)
    const lineY = snap.y
    const color =
      pick.kind === 'tp' ? this.colors.up : pick.kind === 'sl' ? this.colors.down : '#f0be52'
    const prefix = pick.kind === 'tp' ? 'Set TP' : pick.kind === 'sl' ? 'Set SL' : 'Set Limit'

    let extra = ''
    const matchedPos = pick.positionId
      ? scene.positions.find((p) => p.id === pick.positionId)
      : undefined
    const matchedOrd = pick.orderId
      ? scene.orders.find((o) => o.id === pick.orderId)
      : undefined
    if (pick.kind === 'tp' || pick.kind === 'sl') {
      const side = pick.side ?? matchedPos?.side ?? matchedOrd?.side
      const entryPrice = pick.entryPrice ?? matchedPos?.entryPrice ?? matchedOrd?.limitPrice
      const margin = pick.margin ?? matchedPos?.margin ?? matchedOrd?.margin
      const leverage = pick.leverage ?? matchedPos?.leverage ?? matchedOrd?.leverage
      if (side && entryPrice && margin) {
        const proj = matchedPos
          ? projectPositionPnl(
              matchedPos.side,
              matchedPos.entryPrice,
              snap.price,
              matchedPos.qty,
              matchedPos.margin,
            )
          : leverage
            ? projectOrderPnl(side, entryPrice, snap.price, margin, leverage)
            : null
        if (proj) {
          const tpForRr =
            pick.kind === 'tp'
              ? snap.price
              : (pick.tpPrice ?? matchedPos?.tpPrice ?? matchedOrd?.tpPrice ?? null)
          const slForRr =
            pick.kind === 'sl'
              ? snap.price
              : (pick.slPrice ?? matchedPos?.slPrice ?? matchedOrd?.slPrice ?? null)
          const rr = computeRiskReward(side, entryPrice, tpForRr, slForRr)
          const rrText = rr !== null ? ` · ${rr.toFixed(2)}R` : ''
          extra = ` · ${formatSignedUsd(proj.pnl)} (${proj.roePct >= 0 ? '+' : ''}${proj.roePct.toFixed(1)}%)${rrText}`
        }
      }
    }

    ctx.save()
    ctx.strokeStyle = color
    ctx.lineWidth = 1.5
    ctx.setLineDash([6, 4])
    ctx.beginPath()
    ctx.moveTo(0, lineY)
    ctx.lineTo(plotWidth, lineY)
    ctx.stroke()
    ctx.setLineDash([])

    const label = `${prefix} @ ${formatPrice(snap.price, scene.decimals)}${extra}`
    ctx.font = '600 11px "Jost Variable", sans-serif'
    const tw = ctx.measureText(label).width + 18
    const lx = clamp(plotWidth - tw - 12, 10, plotWidth - tw - 10)
    const ly = clamp(lineY - 26, plotTop + 6, plotBottom - 26)
    ctx.fillStyle = color
    ctx.beginPath()
    ctx.roundRect(lx, ly, tw, 22, 4)
    ctx.fill()
    ctx.fillStyle = '#061f27'
    ctx.textAlign = 'center'
    ctx.fillText(label, lx + tw / 2, ly + 11.5)
    ctx.restore()
  }

  private paintCrosshair(): void {
    const hover = this.hover
    if (!hover || hover.x > this.geom.plotWidth || hover.y < this.geom.plotTop || hover.y > this.geom.plotBottom) {
      return
    }
    const ctx = this.context
    const x = this.lastMagnet?.snapped ? this.lastMagnet.x : hover.x
    const y = this.lastMagnet?.snapped ? this.lastMagnet.y : hover.y
    ctx.save()
    ctx.strokeStyle = this.colors.inkFaint
    ctx.globalAlpha = 0.55
    ctx.lineWidth = 1
    ctx.setLineDash([3, 4])
    ctx.beginPath()
    ctx.moveTo(x, this.geom.plotTop)
    ctx.lineTo(x, this.geom.plotBottom)
    ctx.moveTo(0, y)
    ctx.lineTo(this.geom.plotWidth, y)
    ctx.stroke()
    ctx.restore()
  }

  private paintMagnetReticle(): void {
    const snap = this.lastMagnet
    if (!snap || !snap.snapped) return
    const ctx = this.context
    ctx.save()
    ctx.strokeStyle = '#f0be52'
    ctx.lineWidth = 2
    ctx.beginPath()
    ctx.arc(snap.x, snap.y, 7, 0, Math.PI * 2)
    ctx.stroke()

    ctx.fillStyle = '#f0be52'
    ctx.beginPath()
    ctx.arc(snap.x, snap.y, 2.5, 0, Math.PI * 2)
    ctx.fill()
    ctx.restore()
  }

  private paintAxisChrome(): void {
    const ctx = this.context
    const { width, height, plotWidth, plotBottom } = this.geom
    ctx.fillStyle = this.colors.line
    ctx.fillRect(plotWidth, 0, 1, height)
    ctx.fillRect(0, plotBottom, width, 1)
  }

  private paintLastPriceLine(): void {
    const scene = this.scene!
    if (scene.candles.length === 0) return
    const last = scene.candles[scene.candles.length - 1]
    const close = last[4]
    const isUp = close >= last[1]
    const color = isUp ? this.colors.up : this.colors.down
    const y = clamp(
      priceToY(
        close,
        this.viewport.priceLow,
        this.viewport.priceHigh,
        this.geom.priceTop,
        this.geom.priceBottom,
        this.viewport.scaleMode,
      ),
      this.geom.plotTop,
      this.geom.plotBottom,
    )

    const ctx = this.context
    ctx.save()
    ctx.strokeStyle = color
    ctx.globalAlpha = 0.7
    ctx.lineWidth = 1
    ctx.setLineDash([2, 4])
    ctx.beginPath()
    ctx.moveTo(0, y)
    ctx.lineTo(this.geom.plotWidth, y)
    ctx.stroke()
    ctx.restore()

    this.paintPriceTag(formatPrice(close, scene.decimals), y, color, '#061f27')
  }

  private paintPriceTag(text: string, y: number, bg: string, fg: string): void {
    const ctx = this.context
    const { plotWidth, axisWidth } = this.geom
    ctx.save()
    ctx.fillStyle = bg
    ctx.beginPath()
    ctx.roundRect(plotWidth + 3, y - 10, axisWidth - 6, 20, 4)
    ctx.fill()
    ctx.fillStyle = fg
    ctx.font = '600 11px "Jost Variable", sans-serif'
    ctx.textAlign = 'left'
    ctx.textBaseline = 'middle'
    ctx.fillText(text, plotWidth + 8, y + 0.5)
    ctx.restore()
  }

  private paintHoverAxisTags(): void {
    const hover = this.hover
    const scene = this.scene!
    if (!hover || hover.x > this.geom.plotWidth) return

    const snapped = this.lastMagnet?.snapped ? this.lastMagnet : null
    if (
      this.interaction?.kind !== 'drag_overlay' &&
      hover.y >= this.geom.plotTop &&
      hover.y <= this.geom.plotBottom
    ) {
      const y = snapped ? snapped.y : hover.y
      const hoveredPrice = snapped
        ? snapped.price
        : yToPrice(
            y,
            this.viewport.priceLow,
            this.viewport.priceHigh,
            this.geom.priceTop,
            this.geom.priceBottom,
            this.viewport.scaleMode,
          )
      const pick = scene.pickMode
      const pickBg =
        pick && pick.kind !== 'replay_cut'
          ? pick.kind === 'tp'
            ? this.colors.up
            : pick.kind === 'sl'
              ? this.colors.down
              : '#f0be52'
          : this.colors.raised
      const pickFg = pick && pick.kind !== 'replay_cut' ? '#061f27' : this.colors.ink
      this.paintPriceTag(formatPrice(hoveredPrice, scene.decimals), y, pickBg, pickFg)
    }

    const time = snapped
      ? snapped.time
      : barToTime(
          scene.candles,
          Math.round(
            xToBar(hover.x, this.viewport.leftBar, this.viewport.rightBar, this.geom.plotWidth),
          ),
          TF_MINUTES[scene.timeframe],
        )
    const isUtc = scene.mode === 'replay' || scene.startEpochMin !== undefined
    const labelTime = time + (isUtc ? (scene.startEpochMin ?? 0) : 0)
    const text = formatMomentLabel(labelTime, scene.timeframe, isUtc)

    const ctx = this.context
    ctx.save()
    ctx.font = '500 11px "Jost Variable", sans-serif'
    const tw = ctx.measureText(text).width + 14
    const anchorX = snapped ? snapped.x : hover.x
    const cx = clamp(anchorX, tw / 2 + 4, this.geom.plotWidth - tw / 2 - 4)
    const y = this.geom.plotBottom + 4
    ctx.fillStyle = this.colors.raised
    ctx.beginPath()
    ctx.roundRect(cx - tw / 2, y, tw, 20, 4)
    ctx.fill()
    ctx.fillStyle = this.colors.ink
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    ctx.fillText(text, cx, y + 10.5)
    ctx.restore()
  }

  private paintHeader(): void {
    const scene = this.scene!
    const ctx = this.context
    const { candles } = scene
    let activeCandle: Candle | undefined = candles[candles.length - 1]
    if (this.hover && this.hover.x <= this.geom.plotWidth && candles.length > 0) {
      const idx = Math.round(
        xToBar(this.hover.x, this.viewport.leftBar, this.viewport.rightBar, this.geom.plotWidth),
      )
      if (idx >= 0 && idx < candles.length) activeCandle = candles[idx]
    }

    ctx.save()
    ctx.fillStyle = this.colors.dial
    ctx.fillRect(0, 0, this.geom.plotWidth, HEADER_HEIGHT)
    ctx.textAlign = 'left'
    ctx.textBaseline = 'middle'
    let cursorX = 12
    const y = HEADER_HEIGHT / 2

    ctx.font = '600 12px "Jost Variable", sans-serif'
    ctx.fillStyle = this.colors.ink
    const title = `${scene.symbolLabel} · ${scene.timeframe}`
    ctx.fillText(title, cursorX, y)
    cursorX += ctx.measureText(title).width + 14

    if (activeCandle) {
      const [, open, high, low, close, volume] = activeCandle
      const valColor = close >= open ? this.colors.up : this.colors.down
      const fields: [string, string][] = [
        ['O', formatPrice(open, scene.decimals)],
        ['H', formatPrice(high, scene.decimals)],
        ['L', formatPrice(low, scene.decimals)],
        ['C', formatPrice(close, scene.decimals)],
      ]
      if (this.hasVolume) {
        fields.push(['V', volume >= 1000 ? `${(volume / 1000).toFixed(1)}K` : volume.toFixed(1)])
      }
      ctx.font = '450 12px "Jost Variable", sans-serif'
      for (const [k, v] of fields) {
        const pairWidth = ctx.measureText(`${k} ${v}`).width + 12
        if (cursorX + pairWidth > this.geom.plotWidth - 78) break
        ctx.fillStyle = this.colors.inkFaint
        ctx.fillText(k, cursorX, y)
        const kw = ctx.measureText(`${k} `).width
        ctx.fillStyle = k === 'V' ? this.colors.inkSoft : valColor
        ctx.fillText(v, cursorX + kw, y)
        cursorX += pairWidth
      }
    }

    if (this.isMagnetActive) {
      const tag = 'MAGNET'
      ctx.font = '600 10px "Jost Variable", sans-serif'
      const tw = ctx.measureText(tag).width + 12
      const tx = this.geom.plotWidth - tw - 8
      ctx.fillStyle = 'rgba(240, 190, 82, 0.2)'
      ctx.strokeStyle = '#f0be52'
      ctx.lineWidth = 1
      ctx.beginPath()
      ctx.roundRect(tx, y - 9, tw, 18, 4)
      ctx.fill()
      ctx.stroke()
      ctx.fillStyle = '#f0be52'
      ctx.textAlign = 'center'
      ctx.fillText(tag, tx + tw / 2, y + 0.5)
    }

    ctx.restore()
  }
}
