import { useEffect, useRef, useState, type CSSProperties, type RefObject } from 'react'
import { TradingChartEngine } from './canvasEngine'
import type { ChartCallbacks, ChartScene, ChartViewport, ScaleMode, YAxisMode } from './types'

export interface TradingChartProps {
  scene: ChartScene
  callbacks?: ChartCallbacks
  ariaLabel?: string
  className?: string
  engineRef?: RefObject<TradingChartEngine | null>
}

interface PillState {
  scaleMode: ScaleMode
  yMode: YAxisMode
  followNow: boolean
}

const WRAPPER_STYLE: CSSProperties = {
  position: 'relative',
  width: '100%',
  height: '100%',
  minHeight: 260,
  overflow: 'hidden',
  userSelect: 'none',
}

const CANVAS_STYLE: CSSProperties = {
  position: 'absolute',
  inset: 0,
  width: '100%',
  height: '100%',
  display: 'block',
  touchAction: 'none',
}

const CONTROLS_STYLE: CSSProperties = {
  position: 'absolute',
  right: 84,
  bottom: 36,
  display: 'flex',
  alignItems: 'center',
  gap: 6,
  zIndex: 4,
  pointerEvents: 'none',
}

function pillStyle(active: boolean, accent = false): CSSProperties {
  return {
    pointerEvents: 'auto',
    height: 24,
    padding: '0 9px',
    borderRadius: 5,
    border: `1px solid ${active ? (accent ? '#f0be52' : '#36c79a') : 'var(--line, #1b434e)'}`,
    background: active
      ? accent
        ? 'var(--you, #c98f1e)'
        : 'rgba(54, 199, 154, 0.16)'
      : 'rgba(6, 31, 39, 0.88)',
    color: active ? (accent ? '#061f27' : '#36c79a') : 'var(--ink-soft, #a9c3c5)',
    fontSize: 11,
    fontWeight: 600,
    letterSpacing: '0.02em',
    cursor: 'pointer',
    lineHeight: 1,
  }
}

export function TradingChart({
  scene,
  callbacks,
  ariaLabel,
  className,
  engineRef,
}: TradingChartProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const localEngineRef = useRef<TradingChartEngine | null>(null)
  const callbacksRef = useRef<ChartCallbacks | undefined>(callbacks)
  const sceneRef = useRef<ChartScene>(scene)
  const [pills, setPills] = useState<PillState>({
    scaleMode: 'linear',
    yMode: 'auto',
    followNow: true,
  })

  useEffect(() => {
    callbacksRef.current = callbacks
  }, [callbacks])

  useEffect(() => {
    sceneRef.current = scene
  }, [scene])

  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return

    const syncViewportPills = (vp: ChartViewport) => {
      setPills((prev) =>
        prev.scaleMode === vp.scaleMode &&
        prev.yMode === vp.yMode &&
        prev.followNow === vp.followNow
          ? prev
          : { scaleMode: vp.scaleMode, yMode: vp.yMode, followNow: vp.followNow },
      )
      callbacksRef.current?.onViewportChange?.(vp)
    }

    const proxyCallbacks: ChartCallbacks = {
      onSelectDrawing: (id) => callbacksRef.current?.onSelectDrawing?.(id),
      onCreateDrawing: (draft) => callbacksRef.current?.onCreateDrawing?.(draft),
      onUpdateDrawing: (id, pts) => callbacksRef.current?.onUpdateDrawing?.(id, pts),
      onDeleteDrawing: (id) => callbacksRef.current?.onDeleteDrawing?.(id),
      onUndo: () => callbacksRef.current?.onUndo?.(),
      onRedo: () => callbacksRef.current?.onRedo?.(),
      onToolComplete: () => callbacksRef.current?.onToolComplete?.(),
      onUpdatePositionTpSl: (id, patch) => callbacksRef.current?.onUpdatePositionTpSl?.(id, patch),
      onClosePosition: (id) => callbacksRef.current?.onClosePosition?.(id),
      onUpdateOrderPrices: (id, patch) => callbacksRef.current?.onUpdateOrderPrices?.(id, patch),
      onCancelOrder: (id) => callbacksRef.current?.onCancelOrder?.(id),
      onPickPrice: (price) => callbacksRef.current?.onPickPrice?.(price),
      onPickReplayCut: (time) => callbacksRef.current?.onPickReplayCut?.(time),
      onCancelPickMode: () => callbacksRef.current?.onCancelPickMode?.(),
      onNeedMoreHistory: (oldest) => callbacksRef.current?.onNeedMoreHistory?.(oldest),
      onViewportChange: syncViewportPills,
    }

    const engine = new TradingChartEngine(canvas, proxyCallbacks)
    localEngineRef.current = engine
    if (engineRef) engineRef.current = engine
    engine.setScene(sceneRef.current)

    return () => {
      engine.destroy()
      localEngineRef.current = null
      if (engineRef) engineRef.current = null
    }
  }, [engineRef])

  useEffect(() => {
    localEngineRef.current?.setScene(scene)
  }, [scene])

  return (
    <div
      className={className ? `trading-chart ${className}` : 'trading-chart'}
      style={WRAPPER_STYLE}
    >
      <canvas
        ref={canvasRef}
        style={CANVAS_STYLE}
        role="img"
        aria-label={ariaLabel ?? `${scene.symbolLabel} ${scene.timeframe} chart`}
      />
      <div className="trading-chart-pills" style={CONTROLS_STYLE}>
        {!pills.followNow && (
          <button
            type="button"
            className="chart-pill chart-pill-now"
            style={pillStyle(true, true)}
            onClick={() => localEngineRef.current?.followNow()}
          >
            Back to now
          </button>
        )}
        <button
          type="button"
          className="chart-pill chart-pill-auto"
          aria-pressed={pills.yMode === 'auto'}
          style={pillStyle(pills.yMode === 'auto')}
          title="Auto-fit price scale (double-click price axis)"
          onClick={() => localEngineRef.current?.resetAutoY()}
        >
          Auto
        </button>
        <button
          type="button"
          className="chart-pill chart-pill-log"
          aria-pressed={pills.scaleMode === 'log'}
          style={pillStyle(pills.scaleMode === 'log')}
          title="Toggle logarithmic price scale"
          onClick={() => localEngineRef.current?.toggleLogScale()}
        >
          Log
        </button>
      </div>
    </div>
  )
}
