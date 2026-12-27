import { useEffect, useMemo, useRef, useState } from 'react'
import { api, type Reveal } from './api'
import type { TradingChartEngine } from './chart/canvasEngine'
import { timeToBar } from './chart/projection'
import { TradingChart } from './chart/TradingChart'
import type { ChartMarker, ChartScene, Drawing, SymbolId } from './chart/types'
import { EquityChart } from './EquityChart'
import { formatCents, formatChange, formatDuration, formatMoney, formatSignedCents } from './format'
import { prefersStillness } from './motion'
import { BrandIcon, DateWheel, Problem, Segmented } from './parts'
import { Review } from './Review'
import {
  formatTaxRatePct,
  formatUtcDate,
  MARKET_META,
  MARKET_ORDER,
  normalizeDrawing,
} from './sessionHelpers'

type Range = 'history' | 'session'

const RANGES: { value: Range; text: string }[] = [
  { value: 'history', text: 'Full history' },
  { value: 'session', text: 'Your session' },
]

const NAMED_AFTER_MS = 2900

export function RevealPage({
  sessionId,
  initialReveal,
  justEnded,
}: {
  sessionId: string
  initialReveal?: Reveal
  justEnded: boolean
}) {
  const [reveal, setReveal] = useState<Reveal | undefined>(initialReveal)
  const [drawings, setDrawings] = useState<Drawing[]>([])
  const [selectedSymbol, setSelectedSymbol] = useState<SymbolId>(
    initialReveal?.primarySymbol ?? 'BTCUSDT',
  )
  const [range, setRange] = useState<Range>('history')
  const [problem, setProblem] = useState('')
  const [revealDelayDone, setRevealDelayDone] = useState(false)
  const engineRef = useRef<TradingChartEngine | null>(null)

  const shouldAnimatePractice = Boolean(
    reveal && reveal.mode === 'practice' && justEnded && !prefersStillness(),
  )
  const isNamed = !shouldAnimatePractice || revealDelayDone

  useEffect(() => {
    let cancelled = false
    if (!initialReveal) {
      api.reveal(sessionId).then(
        (data) => {
          if (cancelled) return
          setReveal(data)
          setSelectedSymbol(data.primarySymbol)
        },
        (err: Error) => {
          if (!cancelled) setProblem(err.message)
        },
      )
    }

    api.drawings(sessionId).then(
      (list) => {
        if (!cancelled) setDrawings(list.map(normalizeDrawing))
      },
      () => {},
    )

    return () => {
      cancelled = true
    }
  }, [sessionId, initialReveal])

  useEffect(() => {
    if (!shouldAnimatePractice) return
    const timer = setTimeout(() => setRevealDelayDone(true), NAMED_AFTER_MS)
    return () => clearTimeout(timer)
  }, [shouldAnimatePractice])

  const marketHist = reveal?.history[selectedSymbol]
  const candles = useMemo(() => marketHist?.candles ?? [], [marketHist])

  const shiftedDrawings = useMemo<Drawing[]>(() => {
    if (!reveal) return []
    return drawings
      .filter((d) => d.symbol === selectedSymbol)
      .map((d) => ({
        ...d,
        points: d.points.map((pt) => ({ time: pt.time + reveal.startTs, price: pt.price })),
      }))
  }, [drawings, reveal, selectedSymbol])

  const markers = useMemo<ChartMarker[]>(() => {
    if (!reveal || range !== 'session') return []
    const items: ChartMarker[] = []
    for (const pos of reveal.positions) {
      if (pos.symbol !== selectedSymbol) continue
      items.push({
        time: reveal.startTs + pos.openedMin,
        price: pos.entryPrice,
        kind: pos.side,
        label: `${pos.side === 'long' ? 'L' : 'S'} ${pos.leverage}×`,
      })
      if (pos.closedMin !== null && pos.exitPrice !== null) {
        items.push({
          time: reveal.startTs + pos.closedMin,
          price: pos.exitPrice,
          kind: 'close',
        })
      }
    }
    return items
  }, [reveal, range, selectedSymbol])

  const scene = useMemo<ChartScene>(() => {
    const meta = MARKET_META[selectedSymbol]
    const lastTime = candles.length > 0 ? candles[candles.length - 1][0] : (reveal?.endTs ?? 0)
    return {
      symbol: selectedSymbol,
      symbolLabel: `${meta.name} (${meta.short})`,
      timeframe: '1d',
      mode: 'replay',
      candles,
      decimals: meta.decimals,
      nowTime: lastTime,
      positions: [],
      orders: [],
      drawings: shiftedDrawings,
      selectedDrawingId: null,
      activeTool: 'cursor',
      magnetEnabled: false,
      pickMode: null,
      highlight: reveal ? { fromTime: reveal.startTs, toTime: reveal.endTs } : undefined,
      markers,
    }
  }, [selectedSymbol, candles, reveal, shiftedDrawings, markers])

  // Frame chart viewport cleanly for "Full history" vs "Your session".
  useEffect(() => {
    const engine = engineRef.current
    if (!engine || !reveal || candles.length === 0) return
    if (range === 'history') {
      engine.fitBarRange(-10, candles.length + 14)
      return
    }
    const startBar = timeToBar(candles, reveal.startTs, 1440)
    const endBar = timeToBar(candles, reveal.endTs, 1440)
    const span = Math.max(14, endBar - startBar)
    const pad = Math.max(10, span * 0.35)
    engine.fitBarRange(startBar - pad, endBar + pad)
  }, [range, selectedSymbol, reveal, candles])

  if (problem && !reveal) {
    return (
      <main className="alone">
        <Problem message={problem} />
        <a className="button" href="#/">
          Back to Home
        </a>
      </main>
    )
  }

  if (!reveal) return <main className="alone" aria-busy="true" />

  const isPractice = reveal.mode === 'practice'
  const readyMarkets = MARKET_ORDER.filter((sym) => Boolean(reveal.history[sym]))

  return (
    <main className="reveal">
      <header className="bar">
        <a className="brand-link" href="#/">
          <BrandIcon size={24} />
          <span>Chronos</span>
        </a>
        <div className="reveal-bar-right">
          <span className="mode-badge" data-mode={reveal.mode}>
            {isPractice ? 'Practice Reveal' : 'Replay Summary'}
          </span>
          <a className="button compact-btn" href="#/">
            All sessions
          </a>
        </div>
      </header>

      {problem && <Problem message={problem} />}

      <section className="reveal-head" aria-live="polite">
        {isPractice ? (
          <>
            <h1>
              <DateWheel
                date={new Date(reveal.startDate)}
                spin={justEnded && !prefersStillness()}
              />
            </h1>
            <p data-shown={isNamed}>
              {formatUtcDate(reveal.startDate)} → {formatUtcDate(reveal.endDate)} (
              {formatDuration(reveal.cursorMin)} elapsed across {readyMarkets.length} markets)
            </p>
          </>
        ) : (
          <>
            <h1 className="replay-summary-title">Session Summary</h1>
            <p>
              {MARKET_META[reveal.primarySymbol].name} · {formatUtcDate(reveal.startDate)} →{' '}
              {formatUtcDate(reveal.endDate)} ({formatDuration(reveal.cursorMin)})
            </p>
          </>
        )}
      </section>

      <section className="reveal-stage">
        <div className="reveal-chart-bar">
          <div className="mkt-switcher" role="group" aria-label="Reveal market">
            {readyMarkets.map((sym) => (
              <button
                key={sym}
                type="button"
                className="mkt-btn"
                data-active={selectedSymbol === sym}
                onClick={() => setSelectedSymbol(sym)}
              >
                {MARKET_META[sym].short}
              </button>
            ))}
          </div>
          <Segmented label="Chart range" options={RANGES} value={range} onChange={setRange} compact />
        </div>

        <div className="reveal-chart-box">
          <TradingChart
            scene={scene}
            engineRef={engineRef}
            ariaLabel={`Full daily price history of ${MARKET_META[selectedSymbol].name} with session highlighted`}
          />
        </div>
      </section>

      {reveal.cursorMin > 0 ? (
        <div className="aftermath" data-shown={isNamed}>
          <ResultsScorecard reveal={reveal} />
          <Review key={reveal.id} reveal={reveal} />
        </div>
      ) : (
        <p className="quiet">
          You ended this session before stepping forward, so there is no performance curve to compare.
        </p>
      )}
    </main>
  )
}

function buildHeadline(reveal: Reveal): string {
  const you = reveal.summary.afterTaxReturn
  const hold = reveal.benchmarks.hold

  if (hold) {
    const diffPts = Math.abs(you - hold.afterTaxReturn) * 100
    if (diffPts < 0.05) return `You matched Buy & Hold (${hold.name}) after tax.`
    return you > hold.afterTaxReturn
      ? `You beat Buy & Hold (${hold.name}) by ${diffPts.toFixed(1)} pts after tax.`
      : `Buy & Hold (${hold.name}) beat you by ${diffPts.toFixed(1)} pts after tax.`
  }
  return `Final after-tax return: ${formatChange(you)}.`
}

function ResultsScorecard({ reveal }: { reveal: Reveal }) {
  const { summary, benchmarks, costs } = reveal
  const totalCosts = summary.totalFees + summary.totalSlippage

  return (
    <section className="results">
      <h2>{buildHeadline(reveal)}</h2>

      <div className="score-cards">
        <div className="score-card">
          <span>After-tax return</span>
          <strong data-sign={Math.sign(Math.round(summary.afterTaxReturn * 1000))}>
            {formatChange(summary.afterTaxReturn)}
          </strong>
          <small>{formatMoney(summary.afterTaxEquity)} equity</small>
        </div>
        <div className="score-card">
          <span>Pre-tax return</span>
          <strong data-sign={Math.sign(Math.round(summary.preTaxReturn * 1000))}>
            {formatChange(summary.preTaxReturn)}
          </strong>
          <small>{formatMoney(summary.preTaxEquity)} pre-tax</small>
        </div>
        <div className="score-card">
          <span>Max drawdown</span>
          <strong>{formatChange(summary.maxDrawdown)}</strong>
          <small>Peak-to-trough</small>
        </div>
        <div className="score-card">
          <span>Win rate</span>
          <strong>{summary.totalTrades > 0 ? `${(summary.winRate * 100).toFixed(1)}%` : '—'}</strong>
          <small>
            {summary.wins}W / {summary.losses}L ({summary.totalTrades} closed)
          </small>
        </div>
        <div className="score-card">
          <span>Profit factor</span>
          <strong>{summary.profitFactor !== null ? summary.profitFactor.toFixed(2) : '—'}</strong>
          <small>{summary.openPositions} open at finish</small>
        </div>
        <div className="score-card">
          <span>Gross / Fees / Tax</span>
          <strong>{formatSignedCents(summary.grossPnl)}</strong>
          <small>
            Fees+Slip {formatCents(totalCosts)} · Tax {formatCents(summary.taxOwed)} (
            {formatTaxRatePct(costs.taxRate)})
          </small>
        </div>
      </div>

      <EquityChart
        startingEquity={summary.startingEquity}
        taxRate={costs.taxRate}
        startTs={reveal.startTs}
        cursorMin={reveal.cursorMin}
        equityCurve={reveal.equityCurve}
        hold={benchmarks.hold}
      />

      <table>
        <thead>
          <tr>
            <th scope="col">Account</th>
            <th scope="col">After-tax</th>
            <th scope="col">Pre-tax</th>
            <th scope="col">Max drawdown</th>
            <th scope="col">Fees &amp; slip</th>
            <th scope="col">Est. tax</th>
            <th scope="col">After-tax equity</th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <th scope="row">
              <i data-trader="you" />
              You
            </th>
            <td>{formatChange(summary.afterTaxReturn)}</td>
            <td>{formatChange(summary.preTaxReturn)}</td>
            <td>{formatChange(summary.maxDrawdown)}</td>
            <td>{formatCents(totalCosts)}</td>
            <td>{formatCents(summary.taxOwed)}</td>
            <td>{formatCents(summary.afterTaxEquity)}</td>
          </tr>
          {benchmarks.hold && (
            <tr>
              <th scope="row">
                <i data-trader="hold" />
                Buy &amp; Hold ({benchmarks.hold.name})
              </th>
              <td>{formatChange(benchmarks.hold.afterTaxReturn)}</td>
              <td>{formatChange(benchmarks.hold.preTaxReturn)}</td>
              <td>{formatChange(benchmarks.hold.maxDrawdown)}</td>
              <td>{formatCents(benchmarks.hold.costs)}</td>
              <td>{formatCents(benchmarks.hold.taxOwed)}</td>
              <td>{formatCents(benchmarks.hold.afterTaxEquity)}</td>
            </tr>
          )}
        </tbody>
      </table>
    </section>
  )
}
