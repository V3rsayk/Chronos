import { useEffect, useMemo, useState, type FormEvent } from 'react'
import {
  api,
  type AssetHistory,
  type DataStatus,
  type SessionCosts,
  type SessionSummary,
} from './api'
import type { SymbolId } from './chart/types'
import { formatChange, formatDuration, formatMoney } from './format'
import { BrandIcon, Problem } from './parts'
import {
  formatTaxRatePct,
  formatUtcDate,
  loadCostDefaults,
  MARKET_META,
  MARKET_ORDER,
  saveCostDefaults,
} from './sessionHelpers'

export function Home() {
  const [dataStatus, setDataStatus] = useState<DataStatus | null>(null)
  const [history, setHistory] = useState<AssetHistory[]>([])
  const [sessions, setSessions] = useState<SessionSummary[] | null>(null)
  const [replaySymbol, setReplaySymbol] = useState<SymbolId>('BTCUSDT')
  const [costs, setCosts] = useState<SessionCosts>(loadCostDefaults)
  const [costsOpen, setCostsOpen] = useState(false)
  const [isStarting, setIsStarting] = useState<'practice' | 'replay' | null>(null)
  const [isTriggeringSync, setIsTriggeringSync] = useState(false)
  const [problem, setProblem] = useState('')

  useEffect(() => {
    let cancelled = false
    Promise.all([api.dataStatus(), api.history(), api.sessions()]).then(
      ([status, hist, sess]) => {
        if (cancelled) return
        setDataStatus(status)
        setHistory(hist)
        setSessions(sess)
        if (status.readySymbols.length > 0) {
          setReplaySymbol((prev) =>
            status.readySymbols.includes(prev) ? prev : status.readySymbols[0],
          )
        }
        setProblem('')
      },
      (err: Error) => {
        if (!cancelled) setProblem(err.message)
      },
    )
    return () => {
      cancelled = true
    }
  }, [])

  // Poll /api/data/status every 1s while syncing is active.
  const isSyncing = dataStatus?.syncing ?? false
  useEffect(() => {
    if (!isSyncing) return
    const timer = setInterval(() => {
      void api.dataStatus().then(
        (next) => {
          setDataStatus(next)
          if (!next.syncing) {
            void api.history().then(setHistory, () => {})
            void api.sessions().then(setSessions, () => {})
            if (next.readySymbols.length > 0) {
              setReplaySymbol((prev) =>
                next.readySymbols.includes(prev) ? prev : next.readySymbols[0],
              )
            }
          }
        },
        (err: Error) => setProblem(err.message),
      )
    }, 1000)
    return () => clearInterval(timer)
  }, [isSyncing])

  const triggerSync = async (symbols?: SymbolId[]) => {
    setIsTriggeringSync(true)
    setProblem('')
    try {
      const next = await api.syncData(symbols)
      setDataStatus(next)
    } catch (err) {
      setProblem((err as Error).message)
    } finally {
      setIsTriggeringSync(false)
    }
  }

  const startPractice = async () => {
    setIsStarting('practice')
    setProblem('')
    try {
      const created = await api.createSession({
        mode: 'practice',
        tf: '5m',
        ...costs,
      })
      location.hash = `#/session/${created.id}`
    } catch (err) {
      setProblem((err as Error).message)
      setIsStarting(null)
    }
  }

  const startReplay = async () => {
    setIsStarting('replay')
    setProblem('')
    try {
      const created = await api.createSession({
        mode: 'replay',
        symbol: replaySymbol,
        tf: '5m',
        ...costs,
      })
      location.hash = `#/session/${created.id}?cut=1`
    } catch (err) {
      setProblem((err as Error).message)
      setIsStarting(null)
    }
  }

  const readySymbols = dataStatus?.readySymbols ?? []
  const hasReady = readySymbols.length > 0
  const activeSessions = sessions?.filter((s) => !s.ended) ?? []
  const finishedSessions = sessions?.filter((s) => s.ended) ?? []
  const hasSyncErrors = dataStatus
    ? MARKET_ORDER.some((sym) => dataStatus.markets[sym]?.state === 'error')
    : false
  const showSyncExpanded = Boolean(dataStatus && (!dataStatus.ready || dataStatus.syncing || hasSyncErrors))

  return (
    <main className="home">
      <header className="home-head">
        <div className="home-brand">
          <BrandIcon size={40} />
          <h1>Chronos</h1>
        </div>
        <p className="home-sub">
          Five synchronized markets on 5m to daily candles. Train blind in Practice mode or cut any
          bar in history with TradingView-style Replay.
        </p>

        <div className="launch-grid">
          <div className="launch-panel">
            <h2>Practice (Blind)</h2>
            <p className="quiet">
              Random weekday start on 5m candles with hidden dates and prices indexed to 100.00
              across all five markets.
            </p>
            <button
              type="button"
              className="button primary"
              disabled={!hasReady || isStarting !== null}
              onClick={() => void startPractice()}
            >
              {isStarting === 'practice' ? 'Starting…' : 'Start Practice (Blind)'}
            </button>
          </div>

          <div className="launch-panel">
            <h2>Replay (TradingView)</h2>
            <p className="quiet">
              Real dates and prices. Pick a starting market, place your replay cut on any bar, and
              trade across all five markets in sync.
            </p>
            <div className="replay-launch-row">
              <div className="replay-mkts" role="group" aria-label="Replay starting market">
                {MARKET_ORDER.map((sym) => {
                  const ready = readySymbols.includes(sym)
                  return (
                    <button
                      key={sym}
                      type="button"
                      className="replay-mkt-chip"
                      data-active={replaySymbol === sym}
                      disabled={!ready}
                      onClick={() => setReplaySymbol(sym)}
                    >
                      {MARKET_META[sym].short}
                    </button>
                  )
                })}
              </div>
              <button
                type="button"
                className="button"
                disabled={!hasReady || isStarting !== null}
                onClick={() => void startReplay()}
              >
                {isStarting === 'replay' ? 'Opening…' : 'Open Replay'}
              </button>
            </div>
          </div>
        </div>

        <div className="home-meta-bar">
          <button
            type="button"
            className="text-toggle"
            aria-expanded={costsOpen}
            onClick={() => setCostsOpen((open) => !open)}
          >
            Default Fees &amp; Tax: Maker {(costs.makerFee * 100).toFixed(2)}% · Taker{' '}
            {(costs.takerFee * 100).toFixed(2)}% · Slippage {(costs.slippage * 100).toFixed(2)}% ·
            Tax {formatTaxRatePct(costs.taxRate)} ⚙
          </button>

          {dataStatus && !showSyncExpanded && (
            <div className="sync-ok-line">
              <span>All 5 markets synced</span>
              <button
                type="button"
                className="mini-btn"
                disabled={isTriggeringSync}
                onClick={() => void triggerSync(MARKET_ORDER as SymbolId[])}
              >
                Re-sync data
              </button>
            </div>
          )}
        </div>

        {costsOpen && (
          <DefaultCostsEditor
            costs={costs}
            onSave={(next) => {
              setCosts(next)
              saveCostDefaults(next)
              setCostsOpen(false)
            }}
            onCancel={() => setCostsOpen(false)}
          />
        )}

        {problem && <Problem message={problem} />}
      </header>

      {dataStatus && showSyncExpanded && (
        <DataSyncPanel
          status={dataStatus}
          isTriggering={isTriggeringSync}
          onSync={() => void triggerSync()}
        />
      )}

      {activeSessions.length > 0 && (
        <section className="home-section" aria-label="Active sessions">
          <h2 className="section-title">Resume active sessions</h2>
          <div className="active-list">
            {activeSessions.map((sess) => {
              const retSign = Math.sign(Math.round(sess.afterTaxReturn * 1000))
              return (
                <a key={sess.id} className="active-card" href={`#/session/${sess.id}`}>
                  <div className="active-card-top">
                    <span className="mode-badge" data-mode={sess.mode}>
                      {sess.mode === 'practice' ? 'Practice' : 'Replay'}
                    </span>
                    <span className="active-mkt">
                      {MARKET_META[sess.activeSymbol]?.short ?? sess.activeSymbol} · {sess.activeTf}
                    </span>
                  </div>
                  <div className="active-card-mid">
                    <strong>{formatMoney(sess.afterTaxEquity)}</strong>
                    <span data-sign={retSign}>{formatChange(sess.afterTaxReturn)}</span>
                  </div>
                  <div className="active-card-foot">
                    <span>
                      {sess.mode === 'replay' && sess.startDate
                        ? `From ${formatUtcDate(sess.startDate)}`
                        : `Elapsed ${formatDuration(sess.cursorMin)}`}
                    </span>
                    <span>{sess.totalTrades} closed</span>
                  </div>
                </a>
              )
            })}
          </div>
        </section>
      )}

      {finishedSessions.length > 0 && (
        <section className="home-section" aria-label="Completed sessions">
          <h2 className="section-title">Completed sessions</h2>
          <table className="sessions">
            <thead>
              <tr>
                <th scope="col">Session</th>
                <th scope="col">Mode</th>
                <th scope="col">Trades</th>
                <th scope="col">Pre-tax</th>
                <th scope="col">After-tax</th>
              </tr>
            </thead>
            <tbody>
              {finishedSessions.map((sess) => (
                <tr key={sess.id}>
                  <th scope="row">
                    <a href={`#/session/${sess.id}`}>
                      {MARKET_META[sess.activeSymbol]?.name ?? sess.activeSymbol}
                    </a>
                    <small>
                      {sess.startDate && sess.endDate
                        ? `${formatUtcDate(sess.startDate)} → ${formatUtcDate(sess.endDate)}`
                        : formatDuration(sess.cursorMin)}
                    </small>
                  </th>
                  <td>
                    <span className="mode-badge" data-mode={sess.mode}>
                      {sess.mode === 'practice' ? 'Practice' : 'Replay'}
                    </span>
                  </td>
                  <td>{sess.totalTrades}</td>
                  <td>{formatChange(sess.preTaxReturn)}</td>
                  <td data-best={sess.afterTaxReturn > 0}>{formatChange(sess.afterTaxReturn)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      )}

      {history.length > 0 && (
        <section className="home-section" aria-label="Market history map">
          <h2 className="section-title">Market history map</h2>
          <div className="map">
            {history.map((asset) => (
              <MapRow
                key={asset.symbol}
                history={asset}
                visits={finishedSessions.filter(
                  (item) =>
                    item.activeSymbol === asset.symbol && item.startDate && item.endDate,
                )}
              />
            ))}
          </div>
        </section>
      )}

      {sessions && finishedSessions.length === 0 && activeSessions.length === 0 && hasReady && (
        <p className="quiet">
          Completed sessions illuminate their place on the market history timeline above.
        </p>
      )}
    </main>
  )
}

function DataSyncPanel({
  status,
  isTriggering,
  onSync,
}: {
  status: DataStatus
  isTriggering: boolean
  onSync: () => void
}) {
  const readyCount = status.readySymbols.length
  const totalCount = MARKET_ORDER.length

  return (
    <section className="sync-panel" aria-label="Market data synchronization">
      <div className="sync-head">
        <div>
          <h2>
            Market data ({readyCount}/{totalCount} ready)
          </h2>
          <p className="quiet">
            Downloads 5m historical archives (2018–present) locally for instant zero-lag replay.
          </p>
        </div>
        <button
          type="button"
          className="button primary"
          disabled={status.syncing || isTriggering}
          onClick={onSync}
        >
          {status.syncing ? 'Downloading…' : 'Download Market Data'}
        </button>
      </div>

      <div className="sync-rows">
        {MARKET_ORDER.map((sym) => {
          const mkt = status.markets[sym]
          if (!mkt) return null
          const pct = Math.round(mkt.progress * 100)
          return (
            <div key={sym} className="sync-row">
              <div className="sync-row-label">
                <strong>{mkt.short}</strong>
                <span>{mkt.name}</span>
              </div>
              <div className="sync-bar-track" aria-hidden="true">
                <div
                  className="sync-bar-fill"
                  data-state={mkt.state}
                  style={{ width: `${mkt.state === 'ready' ? 100 : pct}%` }}
                />
              </div>
              <div className="sync-row-status" data-state={mkt.state}>
                {mkt.state === 'ready'
                  ? 'Ready'
                  : mkt.state === 'downloading'
                    ? `${pct}% (${mkt.done}/${mkt.total})`
                    : mkt.state === 'queued'
                      ? 'Queued'
                      : mkt.state === 'error'
                        ? 'Error'
                        : 'Missing'}
              </div>
              {mkt.error && <p className="sync-err">{mkt.error}</p>}
            </div>
          )
        })}
      </div>
    </section>
  )
}

function DefaultCostsEditor({
  costs,
  onSave,
  onCancel,
}: {
  costs: SessionCosts
  onSave: (next: SessionCosts) => void
  onCancel: () => void
}) {
  const [makerPct, setMakerPct] = useState((costs.makerFee * 100).toFixed(3))
  const [takerPct, setTakerPct] = useState((costs.takerFee * 100).toFixed(3))
  const [slipPct, setSlipPct] = useState((costs.slippage * 100).toFixed(3))
  const [taxPct, setTaxPct] = useState((costs.taxRate * 100).toFixed(1))
  const [error, setError] = useState('')

  const submit = (event: FormEvent) => {
    event.preventDefault()
    if ([makerPct, takerPct, slipPct, taxPct].some((raw) => raw.trim() === '')) {
      setError('Enter a value for every fee and tax rate.')
      return
    }
    const makerFee = Number(makerPct) / 100
    const takerFee = Number(takerPct) / 100
    const slippage = Number(slipPct) / 100
    const taxRate = Number(taxPct) / 100
    if (
      ![makerFee, takerFee, slippage, taxRate].every(Number.isFinite) ||
      makerFee < 0 ||
      makerFee > 0.1 ||
      takerFee < 0 ||
      takerFee > 0.1 ||
      slippage < 0 ||
      slippage > 0.1 ||
      taxRate < 0 ||
      taxRate > 0.5
    ) {
      setError('Fees/slippage must be 0–10%; tax rate must be 0–50%.')
      return
    }
    onSave({ makerFee, takerFee, slippage, taxRate })
  }

  return (
    <form className="home-costs-form" onSubmit={submit}>
      <div className="costs-grid-inline">
        <label>
          <span>Maker (%)</span>
          <input
            type="number"
            step="any"
            min="0"
            max="10"
            required
            value={makerPct}
            onChange={(e) => setMakerPct(e.target.value)}
          />
        </label>
        <label>
          <span>Taker (%)</span>
          <input
            type="number"
            step="any"
            min="0"
            max="10"
            required
            value={takerPct}
            onChange={(e) => setTakerPct(e.target.value)}
          />
        </label>
        <label>
          <span>Slippage (%)</span>
          <input
            type="number"
            step="any"
            min="0"
            max="10"
            required
            value={slipPct}
            onChange={(e) => setSlipPct(e.target.value)}
          />
        </label>
        <label>
          <span>Capital gains tax (%)</span>
          <input
            type="number"
            step="any"
            min="0"
            max="50"
            required
            value={taxPct}
            onChange={(e) => setTaxPct(e.target.value)}
          />
        </label>
      </div>
      {error && <Problem message={error} />}
      <div className="home-costs-actions">
        <button type="submit" className="button primary compact-btn">
          Save defaults
        </button>
        <button type="button" className="button compact-btn" onClick={onCancel}>
          Cancel
        </button>
      </div>
    </form>
  )
}

const MAP = { width: 1000, height: 104 }
const WEEK_MS = 7 * 86_400_000

function MapRow({ history, visits }: { history: AssetHistory; visits: SessionSummary[] }) {
  const { path, xAt, years } = useMemo(() => {
    const closes = history.closes.filter((v) => v > 0)
    if (closes.length < 2) {
      return { path: '', xAt: () => 0, years: [] as number[] }
    }
    const logs = closes.map(Math.log)
    const low = Math.min(...logs)
    const range = Math.max(1e-6, Math.max(...logs) - low)
    const start = Date.parse(history.start)
    const length = Math.max(WEEK_MS, (logs.length - 1) * WEEK_MS)
    const xAt = (time: number) => Math.max(0, Math.min(MAP.width, ((time - start) / length) * MAP.width))
    const points = logs.map((value, i) => {
      const x = (i / (logs.length - 1)) * MAP.width
      const y = MAP.height - 6 - ((value - low) / range) * (MAP.height - 12)
      return `${x.toFixed(1)},${y.toFixed(1)}`
    })
    const years: number[] = []
    for (
      let year = new Date(start).getUTCFullYear() + 1;
      Date.UTC(year, 0) < start + length;
      year++
    ) {
      years.push(year)
    }
    return { path: `M${points.join('L')}`, xAt, years }
  }, [history])

  return (
    <div className="map-row">
      <h3>
        {history.name} <small>{history.short}</small>
      </h3>
      <div className="map-plot">
        <svg viewBox={`0 0 ${MAP.width} ${MAP.height}`} preserveAspectRatio="none" aria-hidden="true">
          <path className="map-line" d={path} pathLength={1} />
        </svg>
        {visits.map((visit) => {
          const from = xAt(Date.parse(visit.startDate!))
          const width = Math.max(4, xAt(Date.parse(visit.endDate!)) - from)
          const label = `${history.name}, ${formatUtcDate(visit.startDate!)} to ${formatUtcDate(visit.endDate!)}`
          return (
            <a
              key={visit.id}
              href={`#/session/${visit.id}`}
              title={label}
              aria-label={label}
              style={{ left: `${(from / MAP.width) * 100}%`, width: `${(width / MAP.width) * 100}%` }}
            >
              <svg
                viewBox={`${from} 0 ${width} ${MAP.height}`}
                preserveAspectRatio="none"
                aria-hidden="true"
              >
                <path d={path} />
              </svg>
            </a>
          )
        })}
        {years.map((year) => (
          <span key={year} style={{ left: `${(xAt(Date.UTC(year, 0)) / MAP.width) * 100}%` }}>
            {year}
          </span>
        ))}
      </div>
    </div>
  )
}
