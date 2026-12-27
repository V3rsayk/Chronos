import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  api,
  type PlaceOrderRequest,
  type PositionDto,
  type Reveal,
  type SessionCosts,
  type SessionState,
  type SimEventDto,
} from './api'
import { DrawingHistory } from './chart/drawings'
import { readIndicatorScript, runIndicatorScript } from './chart/indicatorScript'
import { TradingChart } from './chart/TradingChart'
import {
  TF_MINUTES,
  type AnchorPoint,
  type Candle,
  type ChartCallbacks,
  type ChartOrder,
  type ChartPosition,
  type ChartScene,
  type DrawableTool,
  type Drawing,
  type DrawingStyle,
  type DrawingTool,
  type PickMode,
  type SymbolId,
  type Timeframe,
} from './chart/types'
import { DrawingControls, type PositionOrderPrefill } from './DrawingControls'
import { DrawingToolbar } from './DrawingToolbar'
import { IndicatorEditor } from './IndicatorEditor'
import { formatPrice, formatSignedCents } from './format'
import { BrandIcon, Problem, Segmented } from './parts'
import { PositionsPanel } from './PositionsPanel'
import {
  formatElapsed,
  formatUtcMoment,
  replayCutNotice,
  MARKET_META,
  MARKET_ORDER,
  mergeCandles,
  normalizeDrawing,
  TIMEFRAMES,
} from './sessionHelpers'
import { TradeDesk, type TicketPickedPrice, type TicketPrefill } from './TradeDesk'

const SHORTEST_TICK_MS = 100
const SPEEDS = [1, 3, 10, 30].map((value) => ({ value, text: `${value}×` }))
const STYLE_DEBOUNCE_MS = 150
const TOAST_TTL_MS = 4500
const REPLAY_CUT_PICK: PickMode = { kind: 'replay_cut' }

interface ToastItem {
  id: number
  tone: 'up' | 'down' | 'info'
  text: string
}

interface CandleBundle {
  key: string
  candles: Candle[]
  hasMoreBefore: boolean
  cursorMin: number
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

const makeCandleKey = (
  symbol: SymbolId,
  tf: Timeframe,
  startTs: number | null,
  marketPreview: boolean,
  cutRevision: number,
): string => `${symbol}|${tf}|${startTs ?? 'practice'}|${marketPreview ? 'preview' : 'session'}|${cutRevision}`

type ReplayCutMode = 'chart' | 'market' | null

const TOOL_HOTKEYS: Record<string, DrawingTool> = {
  v: 'cursor',
  t: 'trend',
  h: 'horizontal',
  r: 'rectangle',
  f: 'fibonacci',
  g: 'gann_box',
  p: 'path',
  l: 'long_position',
  s: 'short_position',
}

function formatEventToast(ev: SimEventDto, decimals: number): ToastItem {
  const short = MARKET_META[ev.symbol].short
  const priceText = formatPrice(ev.price, decimals)
  if (ev.kind === 'fill') {
    return { id: 0, tone: 'info', text: `${short} limit filled @ ${priceText}` }
  }
  const pnl = ev.realizedPnl ?? 0
  const pnlText = formatSignedCents(pnl)
  if (ev.kind === 'tp') {
    return { id: 0, tone: 'up', text: `${short} Take Profit hit @ ${priceText} (${pnlText})` }
  }
  if (ev.kind === 'sl') {
    return { id: 0, tone: 'down', text: `${short} Stop Loss hit @ ${priceText} (${pnlText})` }
  }
  return { id: 0, tone: 'down', text: `${short} liquidated @ ${priceText} (${pnlText})` }
}

export function SessionPage({
  initial,
  initialCutMode = false,
  onEnd,
}: {
  initial: SessionState
  initialCutMode?: boolean
  onEnd: (reveal: Reveal) => void
}) {
  const initialReplayCut: ReplayCutMode =
    initial.mode === 'replay' && initialCutMode ? 'market' : null
  const [state, setState] = useState<SessionState>(initial)
  const [indicatorScript, setIndicatorScript] = useState(readIndicatorScript)
  const [cutMode, setCutMode] = useState<ReplayCutMode>(initialReplayCut)
  const [cutRevision, setCutRevision] = useState(0)
  const isCutting = cutMode !== null
  const showMarketPreview = cutMode === 'market'
  const [candleBundle, setCandleBundle] = useState<CandleBundle>({
    key: '',
    candles: [],
    hasMoreBefore: false,
    cursorMin: -1,
  })

  const [isPlaying, setIsPlaying] = useState(false)
  const [speed, setSpeed] = useState(1)
  const [problem, setProblem] = useState('')
  const [toasts, setToasts] = useState<ToastItem[]>([])
  const [drawerCollapsed, setDrawerCollapsed] = useState(false)

  const [activeTool, setActiveTool] = useState<DrawingTool>('cursor')
  const [magnetEnabled, setMagnetEnabled] = useState(false)
  const [hideDrawings, setHideDrawings] = useState(false)
  const [drawings, setDrawings] = useState<Drawing[]>([])
  const [selectedDrawingId, setSelectedDrawingId] = useState<string | null>(null)
  const [historyFlags, setHistoryFlags] = useState({ canUndo: false, canRedo: false })

  const [pickMode, setPickMode] = useState<PickMode>(null)
  const [ticketPrefill, setTicketPrefill] = useState<TicketPrefill | null>(null)
  const [ticketPickedPrice, setTicketPickedPrice] = useState<TicketPickedPrice | null>(null)

  const stateRef = useRef(state)
  const cutModeRef = useRef<ReplayCutMode>(initialReplayCut)
  const cutRevisionRef = useRef(0)
  const drawingsRef = useRef(drawings)
  const serverDrawingsRef = useRef<Partial<Record<SymbolId, Drawing[]>>>({})
  const loadedSymbolsRef = useRef<Set<SymbolId>>(new Set())
  const prependedBaselineRef = useRef<Partial<Record<SymbolId, Drawing[]>>>({})
  const idRemapRef = useRef<Map<string, string>>(new Map())

  const sessionQueueRef = useRef<Promise<void>>(Promise.resolve())
  const userOpSeqRef = useRef(0)
  const isAdvancingRef = useRef(false)
  const loadingHistoryRef = useRef(false)
  const historyLoadSeqRef = useRef(0)

  const drawingQueueRef = useRef<Promise<void>>(Promise.resolve())
  const localDrawingSeqRef = useRef(0)
  const drawingMutationSeqRef = useRef(0)
  const cutInFlightRef = useRef(false)
  const historyMapRef = useRef<Partial<Record<SymbolId, DrawingHistory>>>({})
  const styleTimersRef = useRef<
    Map<string, { timer: ReturnType<typeof setTimeout>; commit: () => void }>
  >(new Map())

  const toastSeqRef = useRef(1)
  const prefSeqRef = useRef(1)
  const dialogRef = useRef<HTMLDialogElement>(null)

  const currentCandleKey = useCallback(
    () =>
      makeCandleKey(
        stateRef.current.activeSymbol,
        stateRef.current.activeTf,
        stateRef.current.startTs,
        cutModeRef.current === 'market',
        cutRevisionRef.current,
      ),
    [],
  )

  const resolveDrawingId = useCallback((id: string): string => {
    let cur = id
    const seen = new Set<string>()
    while (idRemapRef.current.has(cur) && !seen.has(cur)) {
      seen.add(cur)
      cur = idRemapRef.current.get(cur)!
    }
    return cur
  }, [])

  const enqueueSessionOp = useCallback(
    <T,>(fn: () => Promise<T>, options?: { isAdvance?: boolean }): Promise<T> => {
      if (!options?.isAdvance) {
        userOpSeqRef.current += 1
      }
      const next = sessionQueueRef.current.then(fn, fn)
      sessionQueueRef.current = next.then(
        () => undefined,
        () => undefined,
      )
      return next
    },
    [],
  )

  const enqueueDrawingOp = useCallback((fn: () => Promise<void>): Promise<void> => {
    const next = drawingQueueRef.current.then(fn, fn)
    drawingQueueRef.current = next
    return next
  }, [])

  const pushToast = useCallback((tone: ToastItem['tone'], text: string) => {
    const id = toastSeqRef.current++
    setToasts((prev) => [...prev.slice(-3), { id, tone, text }])
    setTimeout(() => {
      setToasts((prev) => prev.filter((item) => item.id !== id))
    }, TOAST_TTL_MS)
  }, [])

  const getHistory = useCallback((symbol: SymbolId): DrawingHistory => {
    let hist = historyMapRef.current[symbol]
    if (!hist) {
      hist = new DrawingHistory(undefined, 80)
      historyMapRef.current[symbol] = hist
    }
    return hist
  }, [])

  const syncHistoryFlags = useCallback(
    (symbol: SymbolId) => {
      const hist = getHistory(symbol)
      setHistoryFlags({ canUndo: hist.canUndo, canRedo: hist.canRedo })
    },
    [getHistory],
  )

  const cancelStyleTimerFor = useCallback(
    (id: string) => {
      const resolved = resolveDrawingId(id)
      for (const key of new Set([id, resolved])) {
        const entry = styleTimersRef.current.get(key)
        if (entry) {
          clearTimeout(entry.timer)
          styleTimersRef.current.delete(key)
        }
      }
    },
    [resolveDrawingId],
  )

  const flushStyleTimers = useCallback((commitPending = false) => {
    const entries = [...styleTimersRef.current.values()]
    styleTimersRef.current.clear()
    for (const entry of entries) {
      clearTimeout(entry.timer)
      if (commitPending) entry.commit()
    }
  }, [])

  const applyIdRemaps = useCallback(
    (symbol: SymbolId, remaps: ReadonlyMap<string, string>) => {
      if (remaps.size === 0) return
      for (const [oldId, newId] of remaps) {
        if (oldId !== newId) idRemapRef.current.set(oldId, newId)
      }
      getHistory(symbol).remapIds(remaps)
      for (const [oldId, newId] of remaps) {
        if (oldId === newId) continue
        const pending = styleTimersRef.current.get(oldId)
        if (pending) {
          styleTimersRef.current.delete(oldId)
          styleTimersRef.current.set(newId, pending)
        }
      }
      if (stateRef.current.activeSymbol === symbol) {
        const remapped = drawingsRef.current.map((d) => {
          const nextId = resolveDrawingId(d.id)
          return nextId !== d.id ? { ...d, id: nextId } : d
        })
        drawingsRef.current = remapped
        setDrawings(remapped)
        setSelectedDrawingId((sel) => (sel ? resolveDrawingId(sel) : null))
      }
    },
    [getHistory, resolveDrawingId],
  )

  useEffect(() => () => flushStyleTimers(true), [flushStyleTimers])

  const updateCutMode = useCallback((mode: ReplayCutMode) => {
    cutModeRef.current = mode
    setCutMode(mode)
  }, [])

  const exitCutMode = useCallback(() => {
    updateCutMode(null)
    setPickMode(null)
    if (location.hash.includes('?')) {
      history.replaceState(null, '', `#/session/${stateRef.current.id}`)
    }
  }, [updateCutMode])

  const enterCutMode = useCallback(() => {
    setIsPlaying(false)
    setPickMode(null)
    updateCutMode('chart')
  }, [updateCutMode])

  // Picking a cut on the current chart uses the existing session candles and viewport.
  useEffect(() => {
    let cancelled = false
    historyLoadSeqRef.current += 1
    loadingHistoryRef.current = false
    const symbol = state.activeSymbol
    const tf = state.activeTf
    const startTs = state.startTs
    const reqKey = makeCandleKey(symbol, tf, startTs, showMarketPreview, cutRevision)
    const reqCursor = stateRef.current.cursorMin

    const fetchInitial = showMarketPreview
      ? api.marketPreview(symbol, tf, undefined, 600).then((r) => ({
          candles: r.candles,
          hasMoreBefore: r.hasMoreBefore,
        }))
      : api.candles(state.id, symbol, tf, undefined, 600).then((r) => ({
          candles: r.candles,
          hasMoreBefore: r.hasMoreBefore,
        }))

    fetchInitial.then(
      (resp) => {
        if (cancelled || currentCandleKey() !== reqKey) return
        setCandleBundle((prev) => {
          if (prev.key === reqKey && prev.cursorMin > reqCursor) {
            return {
              key: reqKey,
              candles: mergeCandles(resp.candles, prev.candles),
              hasMoreBefore: resp.hasMoreBefore,
              cursorMin: prev.cursorMin,
            }
          }
          return {
            key: reqKey,
            candles: resp.candles,
            hasMoreBefore: resp.hasMoreBefore,
            cursorMin: reqCursor,
          }
        })
        setProblem('')
      },
      (err: Error) => {
        if (!cancelled && currentCandleKey() === reqKey) setProblem(err.message)
      },
    )

    return () => {
      cancelled = true
    }
  }, [
    state.id,
    state.activeSymbol,
    state.activeTf,
    state.startTs,
    showMarketPreview,
    cutRevision,
    currentCandleKey,
  ])

  // Load persisted drawings whenever active symbol or replay cut start changes, serialized after any queued ops.
  useEffect(() => {
    let cancelled = false
    const symbol = state.activeSymbol
    const startTs = state.startTs
    flushStyleTimers(true)
    const hadLoaded = loadedSymbolsRef.current.has(symbol)
    const cached = getHistory(symbol).current ?? serverDrawingsRef.current[symbol] ?? []
    drawingsRef.current = cached
    const loadSeq = drawingMutationSeqRef.current

    void enqueueDrawingOp(async () => {
      if (cancelled) return
      try {
        const list = await api.drawings(state.id, symbol)
        if (
          cancelled ||
          stateRef.current.activeSymbol !== symbol ||
          stateRef.current.startTs !== startTs
        ) {
          return
        }
        const hydrated = list.map(normalizeDrawing)
        const priorServerIds = new Set(
          (serverDrawingsRef.current[symbol] ?? []).map((d) => d.id),
        )
        loadedSymbolsRef.current.add(symbol)
        serverDrawingsRef.current[symbol] = hydrated

        if (drawingMutationSeqRef.current === loadSeq) {
          drawingsRef.current = hydrated
          setSelectedDrawingId(null)
          setDrawings(hydrated)
          const hist = getHistory(symbol)
          if (!hist.current) {
            hist.push(hydrated)
          } else if (!hadLoaded && hydrated.length > 0) {
            const histIds = new Set(hist.current.flatMap((d) => [d.id, resolveDrawingId(d.id)]))
            const missing = hydrated.filter(
              (d) => !histIds.has(d.id) && !priorServerIds.has(d.id),
            )
            if (missing.length > 0) {
              prependedBaselineRef.current[symbol] = missing
              hist.prependBaseline(missing)
            }
          }
          syncHistoryFlags(symbol)
          return
        }

        if (!hadLoaded && hydrated.length > 0) {
          const localIds = new Set(
            drawingsRef.current.flatMap((d) => [d.id, resolveDrawingId(d.id)]),
          )
          const prepended = hydrated.filter(
            (d) => !localIds.has(d.id) && !priorServerIds.has(d.id),
          )
          if (prepended.length > 0) {
            prependedBaselineRef.current[symbol] = prepended
            const merged = [...prepended, ...drawingsRef.current]
            drawingsRef.current = merged
            setDrawings(merged)
            getHistory(symbol).prependBaseline(prepended)
            syncHistoryFlags(symbol)
          }
        }
      } catch (err) {
        if (!cancelled) setProblem((err as Error).message)
      }
    })

    return () => {
      cancelled = true
    }
  }, [
    state.id,
    state.activeSymbol,
    state.startTs,
    flushStyleTimers,
    enqueueDrawingOp,
    getHistory,
    resolveDrawingId,
    syncHistoryFlags,
  ])

  const acceptState = useCallback(
    (next: SessionState) => {
      stateRef.current = next
      setState(next)
      setProblem('')
      if (next.events && next.events.length > 0) {
        for (const ev of next.events) {
          const dec = next.markets[ev.symbol]?.decimals ?? MARKET_META[ev.symbol].decimals
          const toast = formatEventToast(ev, dec)
          pushToast(toast.tone, toast.text)
        }
      }
      if (next.skippedClosed) {
        const short = MARKET_META[next.activeSymbol].short
        pushToast('info', `Skipped closed hours to next ${short} open`)
      }
    },
    [pushToast],
  )

  const refreshRecentCandles = useCallback(
    async (
      sessionId: string,
      symbol: SymbolId,
      tf: Timeframe,
      startTs: number | null,
      nextCursorMin: number,
    ) => {
      const reqKey = makeCandleKey(symbol, tf, startTs, false, cutRevisionRef.current)
      const resp = await api.candles(sessionId, symbol, tf, undefined, 200)
      if (currentCandleKey() !== reqKey) return
      setCandleBundle((prev) => {
        if (prev.key !== reqKey) {
          return {
            key: reqKey,
            candles: resp.candles,
            hasMoreBefore: resp.hasMoreBefore,
            cursorMin: nextCursorMin,
          }
        }
        return {
          ...prev,
          candles: mergeCandles(prev.candles, resp.candles),
          cursorMin: Math.max(prev.cursorMin, nextCursorMin),
        }
      })
    },
    [currentCandleKey],
  )

  const step = useCallback(
    async (stepCandles = 1, skipClosed = false) => {
      if ((!skipClosed && isAdvancingRef.current) || cutModeRef.current) return
      const mySeq = userOpSeqRef.current
      if (!skipClosed) isAdvancingRef.current = true
      try {
        await enqueueSessionOp(
          async () => {
            if ((!skipClosed && userOpSeqRef.current !== mySeq) || cutModeRef.current) return
            const cur = stateRef.current
            const next = await api.advance(cur.id, {
              stepCandles,
              tf: cur.activeTf,
              skipClosed,
            })
            acceptState(next)
            if ((skipClosed || userOpSeqRef.current === mySeq) && !cutModeRef.current) {
              await refreshRecentCandles(
                next.id,
                next.activeSymbol,
                next.activeTf,
                next.startTs,
                next.cursorMin,
              )
            }
            if (!next.hasMore) setIsPlaying(false)
          },
          { isAdvance: !skipClosed },
        )
      } catch (err) {
        setIsPlaying(false)
        setProblem((err as Error).message)
      } finally {
        if (!skipClosed) isAdvancingRef.current = false
      }
    },
    [acceptState, enqueueSessionOp, refreshRecentCandles],
  )

  // Continuous playback loop with unlimited duration (no 90-day cutoff).
  useEffect(() => {
    if (!isPlaying || isCutting) return
    let active = true
    const interval = Math.max(SHORTEST_TICK_MS, 1000 / speed)
    const run = async () => {
      while (active) {
        const started = performance.now()
        const barsPerTick = Math.max(1, Math.round((speed * interval) / 1000))
        await step(barsPerTick, false)
        if (!active || !stateRef.current.hasMore) {
          setIsPlaying(false)
          break
        }
        await pause(Math.max(0, interval - (performance.now() - started)))
      }
    }
    void run()
    return () => {
      active = false
    }
  }, [isPlaying, isCutting, speed, step])

  const switchSymbol = useCallback(
    async (symbol: SymbolId): Promise<boolean> => {
      setPickMode(null)
      if (symbol === stateRef.current.activeSymbol) return true
      setIsPlaying(false)
      flushStyleTimers(true)
      try {
        const next = await enqueueSessionOp(() =>
          api.updateView(stateRef.current.id, { activeSymbol: symbol }),
        )
        const cached =
          getHistory(next.activeSymbol).current ??
          serverDrawingsRef.current[next.activeSymbol] ??
          []
        drawingsRef.current = cached
        setDrawings(cached)
        setSelectedDrawingId(null)
        syncHistoryFlags(next.activeSymbol)
        acceptState(next)
        setPickMode(null)
        return true
      } catch (err) {
        setProblem((err as Error).message)
        return false
      }
    },
    [acceptState, enqueueSessionOp, flushStyleTimers, getHistory, syncHistoryFlags],
  )

  const switchTimeframe = useCallback(
    async (tf: Timeframe) => {
      if (tf === stateRef.current.activeTf) return
      try {
        const next = await enqueueSessionOp(() =>
          api.updateView(stateRef.current.id, { activeTf: tf }),
        )
        acceptState(next)
      } catch (err) {
        setProblem((err as Error).message)
      }
    },
    [acceptState, enqueueSessionOp],
  )

  const handleUpdateCosts = useCallback(
    async (nextCosts: SessionCosts) => {
      const next = await enqueueSessionOp(() =>
        api.updateView(stateRef.current.id, {
          makerFee: nextCosts.makerFee,
          takerFee: nextCosts.takerFee,
          slippage: nextCosts.slippage,
          taxRate: nextCosts.taxRate,
        }),
      )
      acceptState(next)
      pushToast('info', 'Updated fee & tax rates')
    },
    [acceptState, enqueueSessionOp, pushToast],
  )

  const handlePlaceOrder = useCallback(
    async (req: PlaceOrderRequest) => {
      setIsPlaying(false)
      setPickMode(null)
      const next = await enqueueSessionOp(() => api.placeOrder(stateRef.current.id, req))
      acceptState(next)
      const short = MARKET_META[req.symbol].short
      pushToast(
        req.side === 'long' ? 'up' : 'down',
        req.orderType === 'market'
          ? `Opened ${short} ${req.side.toUpperCase()} ${req.leverage}×`
          : `Placed ${short} ${req.side.toUpperCase()} limit ${req.leverage}×`,
      )
    },
    [acceptState, enqueueSessionOp, pushToast],
  )

  const handleClosePosition = useCallback(
    async (posId: string) => {
      setIsPlaying(false)
      try {
        const next = await enqueueSessionOp(() => api.closePosition(stateRef.current.id, posId))
        acceptState(next)
        if (next.position) {
          const pnl = next.position.realizedPnl ?? 0
          pushToast(
            pnl >= 0 ? 'up' : 'down',
            `Closed ${MARKET_META[next.position.symbol].short} (${formatSignedCents(pnl)})`,
          )
        }
      } catch (err) {
        setProblem((err as Error).message)
      }
    },
    [acceptState, enqueueSessionOp, pushToast],
  )

  const handleCancelOrder = useCallback(
    async (orderId: string) => {
      try {
        const next = await enqueueSessionOp(() => api.cancelOrder(stateRef.current.id, orderId))
        acceptState(next)
        pushToast('info', 'Limit order cancelled')
      } catch (err) {
        setProblem((err as Error).message)
      }
    },
    [acceptState, enqueueSessionOp, pushToast],
  )

  const handleClearPositionPrice = useCallback(
    async (posId: string, kind: 'tp' | 'sl') => {
      try {
        const next = await enqueueSessionOp(() =>
          api.updatePosition(
            stateRef.current.id,
            posId,
            kind === 'tp' ? { clearTp: true } : { clearSl: true },
          ),
        )
        acceptState(next)
      } catch (err) {
        setProblem((err as Error).message)
      }
    },
    [acceptState, enqueueSessionOp],
  )

  const handlePickPositionPrice = useCallback(
    async (pos: PositionDto, kind: 'tp' | 'sl') => {
      if (cutModeRef.current) return
      setIsPlaying(false)
      setActiveTool('cursor')
      if (pos.symbol !== stateRef.current.activeSymbol) {
        const pendingSwitch = switchSymbol(pos.symbol)
        const switchSeq = userOpSeqRef.current
        const ok = await pendingSwitch
        if (
          !ok ||
          cutModeRef.current ||
          stateRef.current.activeSymbol !== pos.symbol ||
          userOpSeqRef.current !== switchSeq
        ) {
          return
        }
      }
      if (cutModeRef.current) return
      setPickMode({
        kind,
        side: pos.side,
        entryPrice: pos.entryPrice,
        tpPrice: pos.tpPrice,
        slPrice: pos.slPrice,
        margin: pos.margin,
        leverage: pos.leverage,
        positionId: pos.id,
      })
    },
    [switchSymbol],
  )

  // Serialized Undo/Redo diff synchronization against the last server-committed snapshot.
  const syncSnapshotToServer = useCallback(
    (rawTarget: Drawing[], symbol: SymbolId) => {
      const queuedBeforeLoad = !loadedSymbolsRef.current.has(symbol)
      void enqueueDrawingOp(async () => {
        const resolvedTarget = rawTarget.map((d) => ({ ...d, id: resolveDrawingId(d.id) }))
        let target = resolvedTarget
        if (queuedBeforeLoad) {
          const baseline = prependedBaselineRef.current[symbol] ?? []
          if (baseline.length > 0) {
            const targetIds = new Set(resolvedTarget.map((d) => d.id))
            const missingBaseline = baseline.filter((d) => !targetIds.has(d.id))
            if (missingBaseline.length > 0) {
              target = [...missingBaseline, ...resolvedTarget]
            }
          }
        }
        const prevServer = serverDrawingsRef.current[symbol] ?? []
        const prevById = new Map(prevServer.map((d) => [d.id, d]))
        const targetById = new Map(target.map((d) => [d.id, d]))
        const createdMap = new Map<string, string>()

        try {
          for (const item of prevServer) {
            if (!targetById.has(item.id)) {
              await api.deleteDrawing(stateRef.current.id, item.id).catch(() => {})
            }
          }

          const committed: Drawing[] = []
          for (const item of target) {
            const prev = prevById.get(item.id)
            if (!prev) {
              const created = normalizeDrawing(
                await api.createDrawing(stateRef.current.id, {
                  symbol,
                  tool: item.tool,
                  points: item.points,
                  style: item.style,
                }),
              )
              if (created.id !== item.id) {
                createdMap.set(item.id, created.id)
              }
              committed.push(created)
            } else if (
              JSON.stringify(prev.points) !== JSON.stringify(item.points) ||
              JSON.stringify(prev.style) !== JSON.stringify(item.style)
            ) {
              const updated = normalizeDrawing(
                await api.updateDrawing(stateRef.current.id, item.id, {
                  points: item.points,
                  style: item.style,
                }),
              )
              committed.push(updated)
            } else {
              committed.push(item)
            }
          }

          serverDrawingsRef.current[symbol] = committed
          applyIdRemaps(symbol, createdMap)
        } catch (err) {
          setProblem((err as Error).message)
        }
      })
    },
    [applyIdRemaps, enqueueDrawingOp, resolveDrawingId],
  )

  const handleUndo = useCallback(() => {
    const symbol = stateRef.current.activeSymbol
    const hist = getHistory(symbol)
    const prev = hist.undo()
    if (!prev) return
    drawingMutationSeqRef.current += 1
    flushStyleTimers(false)
    drawingsRef.current = prev
    setDrawings(prev)
    setSelectedDrawingId(null)
    syncHistoryFlags(symbol)
    syncSnapshotToServer(prev, symbol)
  }, [flushStyleTimers, getHistory, syncHistoryFlags, syncSnapshotToServer])

  const handleRedo = useCallback(() => {
    const symbol = stateRef.current.activeSymbol
    const hist = getHistory(symbol)
    const next = hist.redo()
    if (!next) return
    drawingMutationSeqRef.current += 1
    flushStyleTimers(false)
    drawingsRef.current = next
    setDrawings(next)
    setSelectedDrawingId(null)
    syncHistoryFlags(symbol)
    syncSnapshotToServer(next, symbol)
  }, [flushStyleTimers, getHistory, syncHistoryFlags, syncSnapshotToServer])

  const handleCreateDrawing = useCallback(
    (draft: Omit<Drawing, 'id'>) => {
      flushStyleTimers(true)
      drawingMutationSeqRef.current += 1
      const tempId = `local-${++localDrawingSeqRef.current}`
      const optimistic: Drawing = { ...draft, id: tempId }
      const isCurrentSymbol = stateRef.current.activeSymbol === draft.symbol
      const baseList = isCurrentSymbol
        ? drawingsRef.current.filter((d) => d.symbol === draft.symbol)
        : (getHistory(draft.symbol).current ?? [])
      const nextList = [...baseList, optimistic]

      if (isCurrentSymbol) {
        drawingsRef.current = nextList
        setDrawings(nextList)
        if (!cutModeRef.current) setSelectedDrawingId(tempId)
      }
      const hist = getHistory(draft.symbol)
      if (!hist.current) hist.push(baseList)
      hist.push(nextList)
      if (isCurrentSymbol) syncHistoryFlags(draft.symbol)

      void enqueueDrawingOp(async () => {
        try {
          const created = normalizeDrawing(
            await api.createDrawing(stateRef.current.id, {
              symbol: draft.symbol,
              tool: draft.tool,
              points: draft.points,
              style: draft.style,
            }),
          )
          serverDrawingsRef.current[draft.symbol] = [
            ...(serverDrawingsRef.current[draft.symbol] ?? []),
            created,
          ]
          applyIdRemaps(draft.symbol, new Map([[tempId, created.id]]))
        } catch (err) {
          setProblem((err as Error).message)
        }
      })
    },
    [applyIdRemaps, enqueueDrawingOp, flushStyleTimers, getHistory, syncHistoryFlags],
  )

  const handleUpdateDrawingPoints = useCallback(
    (id: string, points: AnchorPoint[]) => {
      const symbol = stateRef.current.activeSymbol
      cancelStyleTimerFor(id)
      flushStyleTimers(true)
      drawingMutationSeqRef.current += 1
      const targetId = resolveDrawingId(id)
      const nextList = drawingsRef.current.map((d) =>
        d.id === targetId || d.id === id ? { ...d, points } : d,
      )
      const updated = nextList.find((d) => d.id === targetId || d.id === id)
      drawingsRef.current = nextList
      setDrawings(nextList)
      getHistory(symbol).push(nextList)
      syncHistoryFlags(symbol)

      void enqueueDrawingOp(async () => {
        try {
          const serverId = resolveDrawingId(id)
          const saved = normalizeDrawing(
            await api.updateDrawing(stateRef.current.id, serverId, {
              points,
              style: updated?.style,
            }),
          )
          serverDrawingsRef.current[symbol] = (serverDrawingsRef.current[symbol] ?? []).map((d) =>
            d.id === serverId ? saved : d,
          )
        } catch (err) {
          setProblem((err as Error).message)
        }
      })
    },
    [
      cancelStyleTimerFor,
      enqueueDrawingOp,
      flushStyleTimers,
      getHistory,
      resolveDrawingId,
      syncHistoryFlags,
    ],
  )

  const handleStyleChange = useCallback(
    (id: string, style: DrawingStyle, immediate = false) => {
      const symbol = stateRef.current.activeSymbol
      cancelStyleTimerFor(id)
      flushStyleTimers(true)
      drawingMutationSeqRef.current += 1
      const targetId = resolveDrawingId(id)
      const nextList = drawingsRef.current.map((d) =>
        d.id === targetId || d.id === id ? { ...d, style } : d,
      )
      drawingsRef.current = nextList
      setDrawings(nextList)

      const commit = () => {
        const currentId = resolveDrawingId(id)
        styleTimersRef.current.delete(id)
        styleTimersRef.current.delete(currentId)
        const snapshot =
          stateRef.current.activeSymbol === symbol
            ? drawingsRef.current
            : (getHistory(symbol).current ?? []).map((d) =>
                resolveDrawingId(d.id) === currentId ? { ...d, id: currentId, style } : d,
              )
        getHistory(symbol).push(snapshot)
        if (stateRef.current.activeSymbol === symbol) syncHistoryFlags(symbol)
        void enqueueDrawingOp(async () => {
          try {
            const serverId = resolveDrawingId(id)
            const saved = normalizeDrawing(
              await api.updateDrawing(stateRef.current.id, serverId, { style }),
            )
            serverDrawingsRef.current[symbol] = (serverDrawingsRef.current[symbol] ?? []).map(
              (d) => (d.id === serverId ? saved : d),
            )
          } catch (err) {
            setProblem((err as Error).message)
          }
        })
      }

      if (immediate) {
        commit()
      } else {
        styleTimersRef.current.set(targetId, {
          timer: setTimeout(commit, STYLE_DEBOUNCE_MS),
          commit,
        })
      }
    },
    [
      cancelStyleTimerFor,
      enqueueDrawingOp,
      flushStyleTimers,
      getHistory,
      resolveDrawingId,
      syncHistoryFlags,
    ],
  )

  const handleDuplicateDrawing = useCallback(
    (drawing: Drawing) => {
      flushStyleTimers(true)
      const stepMin = TF_MINUTES[stateRef.current.activeTf]
      const shiftedPoints = drawing.points.map((pt) => ({
        time: pt.time + stepMin * 2,
        price: pt.price,
      }))
      handleCreateDrawing({
        symbol: drawing.symbol,
        tool: drawing.tool,
        points: shiftedPoints,
        style: { ...drawing.style, locked: false },
      })
    },
    [flushStyleTimers, handleCreateDrawing],
  )

  const handleDeleteDrawing = useCallback(
    (id: string) => {
      const symbol = stateRef.current.activeSymbol
      cancelStyleTimerFor(id)
      flushStyleTimers(true)
      drawingMutationSeqRef.current += 1
      const targetId = resolveDrawingId(id)
      const nextList = drawingsRef.current.filter((d) => d.id !== targetId && d.id !== id)
      drawingsRef.current = nextList
      setDrawings(nextList)
      setSelectedDrawingId((sel) => (sel === id || sel === targetId ? null : sel))
      getHistory(symbol).push(nextList)
      syncHistoryFlags(symbol)

      void enqueueDrawingOp(async () => {
        try {
          const serverId = resolveDrawingId(id)
          await api.deleteDrawing(stateRef.current.id, serverId)
          serverDrawingsRef.current[symbol] = (serverDrawingsRef.current[symbol] ?? []).filter(
            (d) => d.id !== serverId,
          )
        } catch (err) {
          setProblem((err as Error).message)
        }
      })
    },
    [
      cancelStyleTimerFor,
      enqueueDrawingOp,
      flushStyleTimers,
      getHistory,
      resolveDrawingId,
      syncHistoryFlags,
    ],
  )

  const handleClearDrawings = useCallback(() => {
    const symbol = stateRef.current.activeSymbol
    if (drawingsRef.current.length === 0) return
    const wasLoaded = loadedSymbolsRef.current.has(symbol)
    flushStyleTimers(false)
    drawingMutationSeqRef.current += 1
    drawingsRef.current = []
    setDrawings([])
    setSelectedDrawingId(null)
    getHistory(symbol).push([])
    syncHistoryFlags(symbol)

    if (!wasLoaded) {
      syncSnapshotToServer([], symbol)
      return
    }

    void enqueueDrawingOp(async () => {
      try {
        await api.clearDrawings(stateRef.current.id, symbol)
        serverDrawingsRef.current[symbol] = []
      } catch (err) {
        setProblem((err as Error).message)
      }
    })
  }, [enqueueDrawingOp, flushStyleTimers, getHistory, syncHistoryFlags, syncSnapshotToServer])

  const handlePlaceOrderFromDrawing = useCallback((prefill: PositionOrderPrefill) => {
    setIsPlaying(false)
    setTicketPrefill({
      seq: prefSeqRef.current++,
      ...prefill,
    })
  }, [])

  const handlePickReplayCut = useCallback(
    async (startTs: number) => {
      if (!cutModeRef.current || cutInFlightRef.current) return
      cutInFlightRef.current = true
      setIsPlaying(false)
      flushStyleTimers(true)
      try {
        await drawingQueueRef.current
        const prevStartTs = stateRef.current.startTs
        const next = await enqueueSessionOp(() => api.cut(stateRef.current.id, startTs))
        // A cut on the same bar still resets playback and invalidates already played candles.
        cutRevisionRef.current += 1
        setCutRevision(cutRevisionRef.current)
        if (next.startTs !== prevStartTs) {
          serverDrawingsRef.current = {}
          loadedSymbolsRef.current.clear()
          prependedBaselineRef.current = {}
          historyMapRef.current = {}
          idRemapRef.current.clear()
          drawingsRef.current = []
          setDrawings([])
          setSelectedDrawingId(null)
          setHistoryFlags({ canUndo: false, canRedo: false })
        }
        acceptState(next)
        exitCutMode()
        pushToast('info', replayCutNotice(startTs, next.startTs ?? startTs))
      } catch (err) {
        setProblem((err as Error).message)
      } finally {
        cutInFlightRef.current = false
      }
    },
    [acceptState, enqueueSessionOp, exitCutMode, flushStyleTimers, pushToast],
  )

  const handleNeedMoreHistory = useCallback(
    async (oldestTime: number) => {
      if (loadingHistoryRef.current) return
      const cur = stateRef.current
      const symbol = cur.activeSymbol
      const tf = cur.activeTf
      const marketPreview = cutModeRef.current === 'market'
      const reqKey = makeCandleKey(symbol, tf, cur.startTs, marketPreview, cutRevisionRef.current)
      if (candleBundle.key !== reqKey || !candleBundle.hasMoreBefore) return

      const seq = ++historyLoadSeqRef.current
      loadingHistoryRef.current = true
      try {
        const resp = marketPreview
          ? await api.marketPreview(symbol, tf, oldestTime, 600)
          : await api.candles(cur.id, symbol, tf, oldestTime, 600)
        if (currentCandleKey() !== reqKey || seq !== historyLoadSeqRef.current) return
        setCandleBundle((prev) =>
          prev.key === reqKey
            ? {
                ...prev,
                candles: mergeCandles(resp.candles, prev.candles),
                hasMoreBefore: resp.hasMoreBefore,
              }
            : prev,
        )
      } catch (err) {
        if (currentCandleKey() === reqKey) setProblem((err as Error).message)
      } finally {
        if (seq === historyLoadSeqRef.current) loadingHistoryRef.current = false
      }
    },
    [candleBundle.key, candleBundle.hasMoreBefore, currentCandleKey],
  )

  // Guarded workstation keyboard shortcuts.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null
      const tag = target?.tagName
      if (
        tag === 'INPUT' ||
        tag === 'TEXTAREA' ||
        tag === 'SELECT' ||
        target?.isContentEditable ||
        target?.closest('dialog[open]') ||
        dialogRef.current?.open
      ) {
        return
      }
      if (event.ctrlKey || event.metaKey || event.altKey) return

      if (event.key === ' ') {
        if (cutModeRef.current || !stateRef.current.hasMore) return
        event.preventDefault()
        setIsPlaying((playing) => !playing)
        return
      }
      if (event.key === 'ArrowRight') {
        if (isPlaying || cutModeRef.current || !stateRef.current.hasMore) return
        event.preventDefault()
        void step(1, false)
        return
      }
      if (cutModeRef.current) return
      const tool = TOOL_HOTKEYS[event.key.toLowerCase()]
      if (tool) {
        event.preventDefault()
        setPickMode(null)
        setActiveTool(tool)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [isPlaying, step])

  const endSession = async () => {
    setIsPlaying(false)
    flushStyleTimers(true)
    try {
      await drawingQueueRef.current
      const reveal = await enqueueSessionOp(() => api.end(stateRef.current.id))
      dialogRef.current?.close()
      onEnd(reveal)
    } catch (err) {
      dialogRef.current?.close()
      setProblem((err as Error).message)
    }
  }

  const activeMarket = state.markets[state.activeSymbol]
  const activeMeta = MARKET_META[state.activeSymbol]
  const decimals = activeMarket?.decimals ?? activeMeta.decimals

  const chartPositions = useMemo<ChartPosition[]>(() => {
    if (isCutting) return []
    return state.positions
      .filter((p) => p.status === 'open' && p.symbol === state.activeSymbol)
      .map((p) => ({
        id: p.id,
        symbol: p.symbol,
        side: p.side,
        margin: p.margin,
        leverage: p.leverage,
        qty: p.qty,
        entryPrice: p.entryPrice,
        liqPrice: p.liqPrice,
        tpPrice: p.tpPrice,
        slPrice: p.slPrice,
        unrealizedPnl: p.unrealizedPnl ?? 0,
        roePct: (p.roe ?? 0) * 100,
      }))
  }, [state.positions, state.activeSymbol, isCutting])

  const chartOrders = useMemo<ChartOrder[]>(() => {
    if (isCutting) return []
    return state.orders
      .filter(
        (o): o is typeof o & { limitPrice: number } =>
          o.status === 'pending' && o.symbol === state.activeSymbol && o.limitPrice !== null,
      )
      .map((o) => ({
        id: o.id,
        symbol: o.symbol,
        side: o.side,
        margin: o.margin,
        leverage: o.leverage,
        limitPrice: o.limitPrice,
        tpPrice: o.tpPrice,
        slPrice: o.slPrice,
      }))
  }, [state.orders, state.activeSymbol, isCutting])

  const activeKey = makeCandleKey(
    state.activeSymbol, state.activeTf, state.startTs, showMarketPreview, cutRevision,
  )
  const activeCandles = useMemo(
    () => (candleBundle.key === activeKey ? candleBundle.candles : []),
    [candleBundle.key, candleBundle.candles, activeKey],
  )
  const activeHasMoreBefore = candleBundle.key === activeKey ? candleBundle.hasMoreBefore : false
  const lastCandleTime = activeCandles.length > 0 ? activeCandles[activeCandles.length - 1][0] : 0
  const indicatorSeries = useMemo(() => {
    if (isCutting || !indicatorScript) return undefined
    try {
      return runIndicatorScript(indicatorScript, activeCandles)
    } catch {
      return undefined
    }
  }, [activeCandles, indicatorScript, isCutting])

  const activeDrawings = useMemo(
    () => (isCutting ? [] : drawings.filter((d) => d.symbol === state.activeSymbol)),
    [drawings, isCutting, state.activeSymbol],
  )

  const chartScene = useMemo<ChartScene>(
    () => ({
      symbol: state.activeSymbol,
      symbolLabel: `${activeMeta.name} (${activeMeta.short})`,
      timeframe: state.activeTf,
      mode: state.mode,
      candles: activeCandles,
      indicatorSeries,
      decimals,
      nowTime: showMarketPreview ? lastCandleTime : state.cursorMin,
      startEpochMin: showMarketPreview ? undefined : (state.startTs ?? undefined),
      hasMoreBefore: activeHasMoreBefore,
      positions: chartPositions,
      orders: chartOrders,
      drawings: activeDrawings,
      selectedDrawingId: isCutting ? null : selectedDrawingId,
      activeTool: isCutting ? 'cursor' : activeTool,
      magnetEnabled,
      hideDrawings: isCutting ? true : hideDrawings,
      pickMode: isCutting ? REPLAY_CUT_PICK : pickMode,
    }),
    [
      state.activeSymbol,
      state.activeTf,
      state.mode,
      state.cursorMin,
      state.startTs,
      activeMeta.name,
      activeMeta.short,
      isCutting,
      showMarketPreview,
      activeCandles,
      indicatorSeries,
      decimals,
      lastCandleTime,
      activeHasMoreBefore,
      chartPositions,
      chartOrders,
      activeDrawings,
      selectedDrawingId,
      activeTool,
      magnetEnabled,
      hideDrawings,
      pickMode,
    ],
  )

  const chartCallbacks = useMemo<ChartCallbacks>(
    () => ({
      onSelectDrawing: (id) => setSelectedDrawingId(id),
      onCreateDrawing: (draft) => {
        handleCreateDrawing(draft as Omit<Drawing, 'id'> & { tool: DrawableTool })
      },
      onUpdateDrawing: (id, pts) => {
        handleUpdateDrawingPoints(id, pts)
      },
      onDeleteDrawing: (id) => {
        handleDeleteDrawing(id)
      },
      onUndo: handleUndo,
      onRedo: handleRedo,
      onToolComplete: () => setActiveTool('cursor'),
      onUpdatePositionTpSl: (posId, patch) => {
        void enqueueSessionOp(() => api.updatePosition(stateRef.current.id, posId, patch)).then(
          acceptState,
          (err: Error) => setProblem(err.message),
        )
      },
      onClosePosition: (posId) => {
        void handleClosePosition(posId)
      },
      onUpdateOrderPrices: (orderId, patch) => {
        void enqueueSessionOp(() => api.updateOrder(stateRef.current.id, orderId, patch)).then(
          acceptState,
          (err: Error) => setProblem(err.message),
        )
      },
      onCancelOrder: (orderId) => {
        void handleCancelOrder(orderId)
      },
      onPickPrice: (price) => {
        const currentPick = pickMode
        if (!currentPick || currentPick.kind === 'replay_cut') return
        setPickMode(null)
        if (currentPick.positionId) {
          const patch = currentPick.kind === 'tp' ? { tpPrice: price } : { slPrice: price }
          const targetId = currentPick.positionId
          void enqueueSessionOp(() => api.updatePosition(stateRef.current.id, targetId, patch)).then(
            acceptState,
            (err: Error) => setProblem(err.message),
          )
          return
        }
        setTicketPickedPrice({
          seq: prefSeqRef.current++,
          kind: currentPick.kind,
          price,
        })
      },
      onPickReplayCut: (startTs) => {
        void handlePickReplayCut(startTs)
      },
      onCancelPickMode: () => {
        if (cutModeRef.current) {
          exitCutMode()
        } else {
          setPickMode(null)
        }
      },
      onNeedMoreHistory: (oldestTime) => {
        void handleNeedMoreHistory(oldestTime)
      },
    }),
    [
      acceptState,
      enqueueSessionOp,
      exitCutMode,
      handleCancelOrder,
      handleClosePosition,
      handleCreateDrawing,
      handleDeleteDrawing,
      handleNeedMoreHistory,
      handlePickReplayCut,
      handleRedo,
      handleUndo,
      handleUpdateDrawingPoints,
      pickMode,
    ],
  )

  const selectedDrawing = useMemo(
    () => (isCutting ? null : (activeDrawings.find((d) => d.id === selectedDrawingId) ?? null)),
    [activeDrawings, selectedDrawingId, isCutting],
  )

  const { canUndo, canRedo } = historyFlags

  const clockLabel =
    state.mode === 'practice'
      ? formatElapsed(state.cursorMin)
      : state.nowTs !== null
        ? formatUtcMoment(state.nowTs)
        : 'Select cut'

  return (
    <main className="workstation">
      <header className="top-bar">
        <div className="top-bar-left">
          <a className="brand-link" href="#/" title="Back to Home">
            <BrandIcon size={24} />
            <span>Chronos</span>
          </a>

          <span className="mode-badge" data-mode={state.mode}>
            {state.mode === 'practice' ? 'Practice' : 'Replay'}
          </span>

          <nav className="mkt-switcher" aria-label="Markets">
            {MARKET_ORDER.map((sym) => {
              const info = state.markets[sym]
              const meta = MARKET_META[sym]
              const openPos = state.positions.find((p) => p.symbol === sym && p.status === 'open')
              const hasPending = state.orders.some((o) => o.symbol === sym && o.status === 'pending')
              const dotTone = openPos ? openPos.side : hasPending ? 'pending' : null
              return (
                <button
                  key={sym}
                  type="button"
                  className="mkt-btn"
                  data-active={state.activeSymbol === sym}
                  disabled={!info}
                  title={info ? `${meta.name} (${meta.short})` : `${meta.name} not synced`}
                  onClick={() => void switchSymbol(sym)}
                >
                  <span>{meta.short}</span>
                  {dotTone && <i className={`mkt-dot mkt-dot-${dotTone}`} aria-hidden="true" />}
                </button>
              )
            })}
          </nav>

          <div className="tf-switcher" role="group" aria-label="Timeframe">
            {TIMEFRAMES.map((tf) => (
              <button
                key={tf}
                type="button"
                className="tf-btn"
                data-active={state.activeTf === tf}
                onClick={() => void switchTimeframe(tf)}
              >
                {tf}
              </button>
            ))}
          </div>
        </div>

        <div className="top-bar-right">
          <IndicatorEditor script={indicatorScript} onApply={setIndicatorScript} />
          <span className="top-clock" aria-live="off">
            {clockLabel}
          </span>

          {!isCutting && activeMarket && !activeMarket.isOpen && (
            <div className="closed-pill">
              <span>Market closed</span>
              <button
                type="button"
                disabled={!state.hasMore}
                onClick={() => void step(1, true)}
              >
                Skip to open →
              </button>
            </div>
          )}

          {state.mode === 'replay' && (
            <button
              type="button"
              className="top-btn top-btn-cut"
              data-active={isCutting}
              onClick={() => {
                if (isCutting) exitCutMode()
                else enterCutMode()
              }}
            >
              ✂ {isCutting ? 'Cancel Cut' : 'Place Cut'}
            </button>
          )}

          <button
            type="button"
            className="top-btn top-btn-end"
            onClick={() => {
              setIsPlaying(false)
              dialogRef.current?.showModal()
            }}
          >
            {state.mode === 'practice' ? 'End & Reveal' : 'Finish Session'}
          </button>
        </div>
      </header>

      <div className="workstation-body">
        <DrawingToolbar
          activeTool={activeTool}
          onSelectTool={(tool) => {
            setPickMode(null)
            setActiveTool(tool)
          }}
          magnetEnabled={magnetEnabled}
          onToggleMagnet={() => setMagnetEnabled((m) => !m)}
          canUndo={canUndo}
          canRedo={canRedo}
          onUndo={handleUndo}
          onRedo={handleRedo}
          hideDrawings={hideDrawings}
          onToggleHideDrawings={() => setHideDrawings((h) => !h)}
          drawingCount={activeDrawings.length}
          onClearDrawings={handleClearDrawings}
        />

        <section className="center-stage">
          <div className="chart-shell">
            {isCutting && (
              <div className="cut-banner" role="status">
                <span>Drag to browse history. Click a candle to start Replay.</span>
                {!showMarketPreview && (
                  <button type="button" className="mini-btn" onClick={() => updateCutMode('market')}>
                    Latest candles
                  </button>
                )}
                <button type="button" className="mini-btn" onClick={exitCutMode}>
                  Cancel
                </button>
              </div>
            )}

            {!isCutting && pickMode && pickMode.kind !== 'replay_cut' && (
              <div className="pick-banner" role="status">
                <span>
                  Click chart to pick{' '}
                  <strong>
                    {pickMode.kind === 'limit'
                      ? 'Limit price'
                      : pickMode.kind === 'tp'
                        ? 'Take profit'
                        : 'Stop loss'}
                  </strong>{' '}
                  (hold Ctrl to snap to wick)
                </span>
                <button type="button" className="mini-btn" onClick={() => setPickMode(null)}>
                  Cancel
                </button>
              </div>
            )}

            {selectedDrawing && !isCutting && !pickMode && (
              <DrawingControls
                key={selectedDrawing.id}
                drawing={selectedDrawing}
                onStyleChange={handleStyleChange}
                onDuplicate={handleDuplicateDrawing}
                onDelete={handleDeleteDrawing}
                onPlaceOrderFromDrawing={handlePlaceOrderFromDrawing}
              />
            )}

            <TradingChart
              scene={chartScene}
              callbacks={chartCallbacks}
              ariaLabel={`${activeMeta.name} ${state.activeTf} chart at ${clockLabel}`}
            />

            {toasts.length > 0 && (
              <div className="toast-stack" aria-live="polite">
                {toasts.map((toast) => (
                  <div key={toast.id} className={`toast toast-${toast.tone}`}>
                    {toast.text}
                  </div>
                ))}
              </div>
            )}
          </div>

          <div className="playback-strip">
            <div className="playback-left">
              <button
                type="button"
                className="play-btn"
                data-playing={isPlaying}
                disabled={isCutting || !state.hasMore}
                aria-label={isPlaying ? 'Pause replay (Space)' : 'Play replay (Space)'}
                title="Play / Pause (Space)"
                onClick={() => setIsPlaying((playing) => !playing)}
              >
                <svg viewBox="0 0 20 20" aria-hidden="true">
                  {isPlaying ? (
                    <>
                      <rect x="5" y="4" width="3.5" height="12" rx="1" />
                      <rect x="11.5" y="4" width="3.5" height="12" rx="1" />
                    </>
                  ) : (
                    <path d="M6 4.2L15.8 10L6 15.8Z" />
                  )}
                </svg>
              </button>

              <button
                type="button"
                className="step-btn"
                disabled={isPlaying || isCutting || !state.hasMore}
                title="Step 1 candle (→)"
                onClick={() => void step(1, false)}
              >
                Step 1 {state.activeTf} →
              </button>

              <Segmented
                label="Playback speed"
                options={SPEEDS}
                value={speed}
                onChange={setSpeed}
                compact
              />
            </div>

            <div className="playback-right">
              {!state.hasMore && (
                <span className="playback-end-note">Reached end of stored market history.</span>
              )}
              {problem && <Problem message={problem} />}
            </div>
          </div>

          <PositionsPanel
            state={state}
            collapsed={drawerCollapsed}
            onToggleCollapsed={() => setDrawerCollapsed((c) => !c)}
            onSelectSymbol={(sym) => void switchSymbol(sym)}
            onPickPositionPrice={(pos, kind) => void handlePickPositionPrice(pos, kind)}
            onClearPositionPrice={(posId, kind) => void handleClearPositionPrice(posId, kind)}
            onClosePosition={(posId) => void handleClosePosition(posId)}
            onCancelOrder={(orderId) => void handleCancelOrder(orderId)}
          />
        </section>

        <TradeDesk
          state={state}
          pickMode={pickMode}
          prefill={ticketPrefill}
          pickedPrice={ticketPickedPrice}
          onStartPick={(mode) => {
            if (cutModeRef.current) return
            setIsPlaying(false)
            setActiveTool('cursor')
            setPickMode(mode)
          }}
          onCancelPick={() => setPickMode(null)}
          onPlaceOrder={handlePlaceOrder}
          onUpdateCosts={handleUpdateCosts}
          onInteract={() => setIsPlaying(false)}
        />
      </div>

      <dialog ref={dialogRef} className="confirm" aria-labelledby="end-dialog-title">
        <h2 id="end-dialog-title">
          {state.mode === 'practice' ? 'End session and reveal the date?' : 'Finish this replay session?'}
        </h2>
        <p>
          {state.mode === 'practice'
            ? 'Real dates, real prices across all five markets, and a Buy & Hold comparison will unlock. You cannot resume after revealing.'
            : 'Your final scorecard, equity curve, and trade-by-trade review will open. You cannot resume after finishing.'}
        </p>
        <div>
          <button type="button" className="button primary" onClick={() => void endSession()}>
            {state.mode === 'practice' ? 'End & Reveal' : 'Finish Session'}
          </button>
          <button type="button" className="button" onClick={() => dialogRef.current?.close()}>
            Keep trading
          </button>
        </div>
      </dialog>
    </main>
  )
}
