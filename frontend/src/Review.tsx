import { useEffect, useMemo, useRef, useState } from 'react'
import { api, type PositionDto, type Reveal } from './api'
import { TradingChart } from './chart/TradingChart'
import {
  TF_MINUTES,
  type Candle,
  type ChartMarker,
  type ChartPosition,
  type ChartScene,
  type Timeframe,
} from './chart/types'
import { formatCents, formatChange, formatPrice, formatSignedCents } from './format'
import { Problem, Segmented } from './parts'
import { formatUtcMoment, MARKET_META, mergeCandles, TIMEFRAMES } from './sessionHelpers'

const TF_OPTIONS = TIMEFRAMES.map((value) => ({ value, text: value }))
const OUTCOME_STEPS = 32
const OUTCOME_STEP_MS = 55
const PRE_ENTRY_BARS = 220
const MAX_POST_BARS = 1800

export function Review({ reveal }: { reveal: Reveal }) {
  const [positions, setPositions] = useState<PositionDto[]>(reveal.positions)
  const [index, setIndex] = useState(0)
  const [tf, setTf] = useState<Timeframe>('1h')
  const [candleBundle, setCandleBundle] = useState<{ key: string; candles: Candle[] }>({
    key: '',
    candles: [],
  })
  const [shownMin, setShownMin] = useState(0)
  const [isRevealingOutcome, setIsRevealingOutcome] = useState(false)
  const [problem, setProblem] = useState('')

  const pos = positions[index]
  const posId = pos?.id ?? null
  const posSymbol = pos?.symbol ?? null
  const posOpenedMin = pos?.openedMin ?? 0
  const posClosedMin = pos?.closedMin ?? null
  const selectedPosIdRef = useRef<string | null>(posId)

  useEffect(() => {
    selectedPosIdRef.current = posId
  }, [posId])

  const step = TF_MINUTES[tf]
  const entryTs = pos ? reveal.startTs + posOpenedMin : 0
  const maxOutcomeMin = useMemo(() => {
    if (!posId) return 0
    const remaining = Math.max(0, reveal.cursorMin - posOpenedMin)
    const maxReviewSpan = step * MAX_POST_BARS
    if (posClosedMin !== null && posClosedMin > posOpenedMin) {
      return Math.min(
        remaining,
        maxReviewSpan,
        Math.max(posClosedMin - posOpenedMin + step * 4, step * 12),
      )
    }
    return Math.min(remaining, maxReviewSpan, step * 36)
  }, [posId, posOpenedMin, posClosedMin, reveal.cursorMin, step])

  const tradeKey = posId && posSymbol ? `${posId}|${posSymbol}|${tf}|${maxOutcomeMin}` : ''

  // Fetch pre-entry context + bounded post-entry outcome bars, keyed to primitives so Yes/No never refetches.
  useEffect(() => {
    if (!posId || !posSymbol || !tradeKey) return
    let cancelled = false
    const preFetch = api.marketPreview(posSymbol, tf, entryTs + step, PRE_ENTRY_BARS)
    const postFetch =
      maxOutcomeMin > 0
        ? api.marketPreview(
            posSymbol,
            tf,
            entryTs + maxOutcomeMin + step * 2,
            Math.min(2000, Math.ceil(maxOutcomeMin / step) + 24),
          )
        : null

    const load = postFetch
      ? Promise.all([preFetch, postFetch]).then(([pre, post]) =>
          mergeCandles(pre.candles, post.candles),
        )
      : preFetch.then((pre) => pre.candles)

    load.then(
      (merged) => {
        if (cancelled) return
        setCandleBundle({ key: tradeKey, candles: merged })
        setProblem('')
      },
      (err: Error) => {
        if (!cancelled) setProblem(err.message)
      },
    )
    return () => {
      cancelled = true
    }
  }, [posId, posSymbol, tf, entryTs, step, maxOutcomeMin, tradeKey])

  const effectiveShownMin = Math.min(shownMin, maxOutcomeMin)

  // Animate post-entry candles cleanly after answering Yes / No.
  const isAnimating = isRevealingOutcome && effectiveShownMin < maxOutcomeMin
  useEffect(() => {
    if (!isAnimating || maxOutcomeMin <= 0) return
    const increment = Math.max(5, Math.ceil(maxOutcomeMin / OUTCOME_STEPS))
    const timer = setInterval(() => {
      setShownMin((cur) => Math.min(maxOutcomeMin, cur + increment))
    }, OUTCOME_STEP_MS)
    return () => clearInterval(timer)
  }, [isAnimating, maxOutcomeMin])

  const visibleCandles = useMemo(() => {
    if (!posId || candleBundle.key !== tradeKey) return []
    const cutoff = entryTs + effectiveShownMin
    return candleBundle.candles.filter((c) => c[0] + step <= cutoff)
  }, [posId, candleBundle, tradeKey, entryTs, effectiveShownMin, step])

  const reviewScene = useMemo<ChartScene | null>(() => {
    if (!pos) return null
    const meta = MARKET_META[pos.symbol]
    const lastClose =
      visibleCandles.length > 0 ? visibleCandles[visibleCandles.length - 1][4] : pos.entryPrice
    const sign = pos.side === 'long' ? 1 : -1
    const closedOffset = pos.closedMin !== null ? pos.closedMin - pos.openedMin : null
    const reachedClose =
      isRevealingOutcome && closedOffset !== null && effectiveShownMin >= closedOffset
    const livePnl = reachedClose
      ? (pos.realizedPnl ?? 0)
      : Math.max(-pos.margin, sign * pos.qty * (lastClose - pos.entryPrice))

    const chartPos: ChartPosition = {
      id: pos.id,
      symbol: pos.symbol,
      side: pos.side,
      margin: pos.margin,
      leverage: pos.leverage,
      qty: pos.qty,
      entryPrice: pos.entryPrice,
      liqPrice: pos.liqPrice,
      tpPrice: pos.tpPrice,
      slPrice: pos.slPrice,
      unrealizedPnl: livePnl,
      roePct: pos.margin > 0 ? (livePnl / pos.margin) * 100 : 0,
    }

    const markers: ChartMarker[] = [
      {
        time: entryTs,
        price: pos.entryPrice,
        kind: pos.side,
        label: `${pos.side.toUpperCase()} ${pos.leverage}×`,
      },
    ]
    if (reachedClose && pos.closedMin !== null && pos.exitPrice !== null) {
      markers.push({
        time: reveal.startTs + pos.closedMin,
        price: pos.exitPrice,
        kind: 'close',
        label: pos.closeReason?.toUpperCase(),
      })
    }

    return {
      symbol: pos.symbol,
      symbolLabel: `${meta.name} (${meta.short})`,
      timeframe: tf,
      mode: 'replay',
      candles: visibleCandles,
      decimals: meta.decimals,
      nowTime: entryTs + effectiveShownMin,
      positions: [chartPos],
      orders: [],
      drawings: [],
      selectedDrawingId: null,
      activeTool: 'cursor',
      magnetEnabled: false,
      readOnlyOverlays: true,
      pickMode: null,
      markers,
    }
  }, [pos, visibleCandles, tf, entryTs, effectiveShownMin, isRevealingOutcome, reveal.startTs])

  if (!pos || !reviewScene) {
    return (
      <section className="review">
        <h2>Trade review</h2>
        <p className="quiet">No trades were taken in this session, so there is nothing to review.</p>
      </section>
    )
  }

  const selectTrade = (nextIdx: number) => {
    selectedPosIdRef.current = positions[nextIdx]?.id ?? null
    setIndex(nextIdx)
    setShownMin(0)
    setIsRevealingOutcome(false)
    setProblem('')
  }

  const submitAnswer = async (again: boolean) => {
    const answeredPosId = pos.id
    try {
      await api.reviewPosition(reveal.id, answeredPosId, again)
      setPositions((prev) =>
        prev.map((item) => (item.id === answeredPosId ? { ...item, again } : item)),
      )
      setProblem('')
      if (selectedPosIdRef.current === answeredPosId) {
        setShownMin(0)
        setIsRevealingOutcome(true)
      }
    } catch (err) {
      setProblem((err as Error).message)
    }
  }

  const meta = MARKET_META[pos.symbol]
  const outcomeComplete = isRevealingOutcome && effectiveShownMin >= maxOutcomeMin
  const afterClose =
    visibleCandles.length > 0 ? visibleCandles[visibleCandles.length - 1][4] : pos.entryPrice
  const priceMove = pos.entryPrice > 0 ? afterClose / pos.entryPrice - 1 : 0
  const pnl = pos.status === 'closed' ? (pos.realizedPnl ?? 0) : (pos.unrealizedPnl ?? 0)

  return (
    <section className="review">
      <h2>Trade review</h2>

      <ol className="review-list">
        {positions.map((item, i) => {
          const itemMeta = MARKET_META[item.symbol]
          const itemPnl = item.status === 'closed' ? (item.realizedPnl ?? 0) : (item.unrealizedPnl ?? 0)
          return (
            <li key={item.id}>
              <button
                type="button"
                aria-current={i === index}
                onClick={() => selectTrade(i)}
              >
                <div className="review-item-top">
                  <strong>
                    {itemMeta.short} {item.side.toUpperCase()} {item.leverage}×
                  </strong>
                  <span data-sign={Math.sign(Math.round(itemPnl * 100))}>
                    {formatSignedCents(itemPnl)}
                  </span>
                </div>
                <small>{formatUtcMoment(reveal.startTs + item.openedMin)}</small>
                {item.again !== null && (
                  <em>{item.again ? 'Would take again' : 'Would skip'}</em>
                )}
              </button>
            </li>
          )
        })}
      </ol>

      <div className="review-moment">
        <div className="review-chart-box">
          <TradingChart
            scene={reviewScene}
            ariaLabel={`Chart of ${meta.name} at trade entry`}
          />
        </div>

        <div className="controls">
          <Segmented label="Review timeframe" options={TF_OPTIONS} value={tf} onChange={setTf} compact />
          <div className="review-stats">
            <span>
              Entry <strong>{formatPrice(pos.entryPrice, meta.decimals)}</strong>
            </span>
            <span>
              Margin <strong>{formatCents(pos.margin)}</strong> ({pos.leverage}×)
            </span>
            <span>
              TP <strong>{formatPrice(pos.tpPrice, meta.decimals)}</strong>
            </span>
            <span>
              SL <strong>{formatPrice(pos.slPrice, meta.decimals)}</strong>
            </span>
          </div>
        </div>

        {pos.note && <blockquote>{pos.note}</blockquote>}

        <div className="review-question">
          <p>Knowing only the chart at entry, would you take this trade again?</p>
          <button
            type="button"
            className="button compact-btn"
            aria-pressed={pos.again === true}
            onClick={() => void submitAnswer(true)}
          >
            Yes
          </button>
          <button
            type="button"
            className="button compact-btn"
            aria-pressed={pos.again === false}
            onClick={() => void submitAnswer(false)}
          >
            No
          </button>
          {outcomeComplete && (
            <p className="review-outcome" aria-live="polite">
              {pos.status === 'closed'
                ? `Closed via ${pos.closeReason?.toUpperCase() ?? 'exit'} at ${formatPrice(pos.exitPrice, meta.decimals)} (${formatSignedCents(pnl)} net).`
                : `Market moved ${formatChange(priceMove)} (${formatSignedCents(pnl)} open).`}
            </p>
          )}
        </div>

        {problem && <Problem message={problem} />}
      </div>
    </section>
  )
}
