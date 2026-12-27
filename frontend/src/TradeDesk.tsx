import { useMemo, useState, type FormEvent } from 'react'
import type { OrderType, PlaceOrderRequest, SessionCosts, SessionState, Side } from './api'
import type { PickMode } from './chart/types'
import { formatCents, formatChange, formatMoney, formatPrice, formatSignedCents } from './format'
import { Problem, Tween } from './parts'
import {
  computeTicketEstimates,
  formatTaxRatePct,
  MARKET_META,
  MAX_LEVERAGE,
  MIN_LEVERAGE,
  parseOptionalPrice,
  saveCostDefaults,
} from './sessionHelpers'

export interface TicketPrefill {
  seq: number
  side: Side
  entryPrice: number
  tpPrice: number | null
  slPrice: number | null
}

export interface TicketPickedPrice {
  seq: number
  kind: 'limit' | 'tp' | 'sl'
  price: number
}

export interface TradeDeskProps {
  state: SessionState
  pickMode: PickMode
  prefill: TicketPrefill | null
  pickedPrice: TicketPickedPrice | null
  onStartPick: (mode: NonNullable<PickMode>) => void
  onCancelPick: () => void
  onPlaceOrder: (req: PlaceOrderRequest) => Promise<void>
  onUpdateCosts: (costs: SessionCosts) => Promise<void>
  onInteract?: () => void
}

const MARGIN_PCTS = [10, 25, 50, 100] as const
const LEV_PRESETS = [1, 2, 5, 10, 20, 50] as const

function positiveOrNull(value: number | null): number | null {
  return value !== null && Number.isFinite(value) && value > 0 ? value : null
}

function formatInputPrice(price: number, decimals: number): string {
  const digits = Math.max(2, Math.min(6, decimals + 1))
  return String(Number(price.toFixed(digits)))
}

export function TradeDesk({
  state,
  pickMode,
  prefill,
  pickedPrice,
  onStartPick,
  onCancelPick,
  onPlaceOrder,
  onUpdateCosts,
  onInteract,
}: TradeDeskProps) {
  const { account, costs, activeSymbol } = state
  const market = state.markets[activeSymbol]
  const meta = MARKET_META[activeSymbol]
  const decimals = market?.decimals ?? meta.decimals
  const markPrice = market?.mark ?? null
  const isMarketOpen = market?.isOpen ?? true

  const [side, setSide] = useState<Side>('long')
  const [orderType, setOrderType] = useState<OrderType>('market')
  const [marginText, setMarginText] = useState('1000')
  const [leverage, setLeverage] = useState(5)
  const [limitText, setLimitText] = useState('')
  const [tpText, setTpText] = useState('')
  const [slText, setSlText] = useState('')
  const [note, setNote] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [submitError, setSubmitError] = useState('')
  const [costsOpen, setCostsOpen] = useState(false)

  const [trackedSymbol, setTrackedSymbol] = useState(activeSymbol)
  const [trackedPrefillSeq, setTrackedPrefillSeq] = useState<number | null>(null)
  const [trackedPickedSeq, setTrackedPickedSeq] = useState<number | null>(null)

  if (activeSymbol !== trackedSymbol) {
    setTrackedSymbol(activeSymbol)
    setLimitText('')
    setTpText('')
    setSlText('')
    setSubmitError('')
  }

  if (prefill && prefill.seq !== trackedPrefillSeq) {
    setTrackedPrefillSeq(prefill.seq)
    setSide(prefill.side)
    const shouldUseLimit =
      markPrice === null ||
      !isMarketOpen ||
      Math.abs(prefill.entryPrice - markPrice) / Math.max(1e-9, markPrice) > 0.0015
    setOrderType(shouldUseLimit ? 'limit' : 'market')
    setLimitText(shouldUseLimit ? formatInputPrice(prefill.entryPrice, decimals) : '')
    setTpText(prefill.tpPrice !== null ? formatInputPrice(prefill.tpPrice, decimals) : '')
    setSlText(prefill.slPrice !== null ? formatInputPrice(prefill.slPrice, decimals) : '')
    setSubmitError('')
  }

  if (pickedPrice && pickedPrice.seq !== trackedPickedSeq) {
    setTrackedPickedSeq(pickedPrice.seq)
    const formatted = formatInputPrice(pickedPrice.price, decimals)
    if (pickedPrice.kind === 'limit') {
      setOrderType('limit')
      setLimitText(formatted)
    } else if (pickedPrice.kind === 'tp') {
      setTpText(formatted)
    } else if (pickedPrice.kind === 'sl') {
      setSlText(formatted)
    }
    setSubmitError('')
  }

  const oppositeSide: Side | null = useMemo(() => {
    const wantOpposite: Side = side === 'long' ? 'short' : 'long'
    const hasOpenOpposite = state.positions.some(
      (p) => p.symbol === activeSymbol && p.status === 'open' && p.side === wantOpposite,
    )
    const hasPendingOpposite = state.orders.some(
      (o) => o.symbol === activeSymbol && o.status === 'pending' && o.side === wantOpposite,
    )
    return hasOpenOpposite || hasPendingOpposite ? wantOpposite : null
  }, [state.positions, state.orders, activeSymbol, side])

  const marginVal = Number(marginText)
  const limitPrice = parseOptionalPrice(limitText)
  const tpPrice = parseOptionalPrice(tpText)
  const slPrice = parseOptionalPrice(slText)

  const est = useMemo(
    () =>
      computeTicketEstimates({
        side,
        orderType,
        markPrice,
        limitPrice,
        margin: marginVal,
        leverage,
        tpPrice,
        slPrice,
        costs,
        freeCash: account.freeCash,
      }),
    [side, orderType, markPrice, limitPrice, marginVal, leverage, tpPrice, slPrice, costs, account.freeCash],
  )

  const marketClosedBlock = orderType === 'market' && !isMarketOpen
  const hedgeBlock = oppositeSide !== null
  const blockedMessage = hedgeBlock
    ? `Close or cancel your open ${meta.short} ${oppositeSide === 'long' ? 'Long' : 'Short'} first.`
    : marketClosedBlock
      ? 'Market closed — place a Limit order or skip to open.'
      : null

  const canSubmit = !submitting && !blockedMessage && est.validation === null

  const applyMarginPct = (pct: number) => {
    const safeCash = Math.max(0, account.freeCash)
    let raw = (safeCash * pct) / 100
    if (pct === 100 && orderType === 'market') {
      raw = safeCash / (1 + leverage * costs.takerFee)
    }
    const floored = Math.floor(raw * 100) / 100
    setMarginText(floored > 0 ? String(floored) : '0')
    setSubmitError('')
  }

  const togglePick = (kind: 'limit' | 'tp' | 'sl') => {
    onInteract?.()
    if (pickMode && !pickMode.positionId && !pickMode.orderId && pickMode.kind === kind) {
      onCancelPick()
      return
    }
    const validLimit = positiveOrNull(limitPrice)
    const entryRef = orderType === 'limit' ? (validLimit ?? markPrice ?? undefined) : (markPrice ?? undefined)
    onStartPick({
      kind,
      side,
      entryPrice: entryRef,
      tpPrice: positiveOrNull(tpPrice),
      slPrice: positiveOrNull(slPrice),
      margin: Number.isFinite(marginVal) && marginVal > 0 ? marginVal : undefined,
      leverage,
    })
  }

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault()
    if (!canSubmit) return
    setSubmitting(true)
    setSubmitError('')
    try {
      await onPlaceOrder({
        symbol: activeSymbol,
        side,
        orderType,
        margin: marginVal,
        leverage,
        limitPrice: orderType === 'limit' ? (limitPrice ?? undefined) : undefined,
        tpPrice: tpPrice ?? undefined,
        slPrice: slPrice ?? undefined,
        note: note.trim(),
      })
      setTpText('')
      setSlText('')
      setNote('')
      if (orderType === 'limit') setLimitText('')
    } catch (error) {
      setSubmitError((error as Error).message)
    } finally {
      setSubmitting(false)
    }
  }

  const equityReturn =
    account.startingEquity > 0 ? account.afterTaxEquity / account.startingEquity - 1 : 0
  const upnlSign = Math.sign(Math.round(account.unrealizedPnl * 100))
  const retSign = Math.sign(Math.round(equityReturn * 1000))

  const isPickingLimit = pickMode?.kind === 'limit' && !pickMode.orderId
  const isPickingTp = pickMode?.kind === 'tp' && !pickMode.positionId && !pickMode.orderId
  const isPickingSl = pickMode?.kind === 'sl' && !pickMode.positionId && !pickMode.orderId

  const submitLabel =
    orderType === 'market'
      ? `Open ${side === 'long' ? 'Long' : 'Short'} ${leverage}×`
      : `Place Limit ${side === 'long' ? 'Long' : 'Short'} ${leverage}×`

  return (
    <aside className="trade-desk" aria-label="Account and trade desk" onPointerDown={onInteract}>
      <section className="desk-account" aria-label="Account summary">
        <div className="desk-account-top">
          <div>
            <span className="desk-caption">After-tax net equity</span>
            <strong className="desk-equity">
              <Tween value={account.afterTaxEquity} format={formatMoney} />
            </strong>
          </div>
          <div className="desk-account-right">
            <span className="desk-ret" data-sign={retSign}>
              <Tween value={equityReturn} format={formatChange} />
            </span>
            <button
              type="button"
              className="desk-gear-btn"
              data-active={costsOpen}
              aria-expanded={costsOpen}
              onClick={() => setCostsOpen((open) => !open)}
            >
              Fees &amp; Tax ⚙
            </button>
          </div>
        </div>

        <dl className="desk-metrics">
          <div>
            <dt>Pre-tax</dt>
            <dd>{formatCents(account.preTaxEquity)}</dd>
          </div>
          <div>
            <dt>Unrealized</dt>
            <dd data-sign={upnlSign}>{formatSignedCents(account.unrealizedPnl)}</dd>
          </div>
          <div>
            <dt>Free cash</dt>
            <dd>{formatCents(account.freeCash)}</dd>
          </div>
          <div>
            <dt>Fees paid</dt>
            <dd>{formatCents(account.totalFees)}</dd>
          </div>
          <div>
            <dt>Est. tax ({formatTaxRatePct(costs.taxRate)})</dt>
            <dd>{formatCents(account.taxOwed)}</dd>
          </div>
        </dl>

        {costsOpen && (
          <CostsPopover
            costs={costs}
            onClose={() => setCostsOpen(false)}
            onSave={async (next) => {
              await onUpdateCosts(next)
              saveCostDefaults(next)
              setCostsOpen(false)
            }}
          />
        )}
      </section>

      <form className="desk-ticket" onSubmit={handleSubmit}>
        <div className="ticket-side-row" role="group" aria-label="Order direction">
          <button
            type="button"
            className="side-btn side-long"
            data-active={side === 'long'}
            onClick={() => {
              setSide('long')
              setSubmitError('')
            }}
          >
            Long
          </button>
          <button
            type="button"
            className="side-btn side-short"
            data-active={side === 'short'}
            onClick={() => {
              setSide('short')
              setSubmitError('')
            }}
          >
            Short
          </button>
        </div>

        <div className="ticket-type-row" role="group" aria-label="Order type">
          <button
            type="button"
            className="type-btn"
            data-active={orderType === 'market'}
            onClick={() => {
              setOrderType('market')
              setSubmitError('')
            }}
          >
            Market
          </button>
          <button
            type="button"
            className="type-btn"
            data-active={orderType === 'limit'}
            onClick={() => {
              setOrderType('limit')
              if (!limitText && markPrice !== null) {
                setLimitText(formatInputPrice(markPrice, decimals))
              }
              setSubmitError('')
            }}
          >
            Limit
          </button>
          <span className="ticket-mark">
            {meta.short} {formatPrice(markPrice, decimals)}
          </span>
        </div>

        {orderType === 'limit' && (
          <div className="ticket-field">
            <div className="field-head">
              <label htmlFor="ticket-limit">Limit price</label>
              <button
                type="button"
                className="pick-btn"
                data-active={isPickingLimit}
                onClick={() => togglePick('limit')}
              >
                {isPickingLimit ? 'Picking…' : 'Pick'}
              </button>
            </div>
            <div className="input-row">
              <input
                id="ticket-limit"
                type="number"
                step="any"
                min="0"
                value={limitText}
                placeholder={markPrice !== null ? formatInputPrice(markPrice, decimals) : '0.00'}
                onChange={(e) => setLimitText(e.target.value)}
              />
              {limitText && (
                <button
                  type="button"
                  className="clear-x"
                  aria-label="Clear limit price"
                  onClick={() => setLimitText('')}
                >
                  ×
                </button>
              )}
            </div>
          </div>
        )}

        <div className="ticket-field">
          <div className="field-head">
            <label htmlFor="ticket-margin">Margin ($)</label>
            <div className="pct-chips">
              {MARGIN_PCTS.map((pct) => (
                <button key={pct} type="button" onClick={() => applyMarginPct(pct)}>
                  {pct}%
                </button>
              ))}
            </div>
          </div>
          <input
            id="ticket-margin"
            type="number"
            step="any"
            min="0"
            value={marginText}
            onChange={(e) => setMarginText(e.target.value)}
          />
        </div>

        <div className="ticket-field">
          <div className="field-head">
            <label htmlFor="ticket-lev">Leverage</label>
            <div className="lev-input-wrap">
              <input
                id="ticket-lev"
                type="number"
                min={MIN_LEVERAGE}
                max={MAX_LEVERAGE}
                step={1}
                value={leverage}
                onChange={(e) => {
                  const val = Math.round(Number(e.target.value))
                  if (Number.isFinite(val)) {
                    setLeverage(Math.min(MAX_LEVERAGE, Math.max(MIN_LEVERAGE, val)))
                  }
                }}
              />
              <span>×</span>
            </div>
          </div>
          <input
            type="range"
            className="lev-slider"
            min={MIN_LEVERAGE}
            max={MAX_LEVERAGE}
            step={1}
            value={leverage}
            aria-label="Leverage slider"
            style={{ '--value': `${((leverage - 1) / (MAX_LEVERAGE - 1)) * 100}%` }}
            onChange={(e) => setLeverage(Number(e.target.value))}
          />
          <div className="lev-presets">
            {LEV_PRESETS.map((preset) => (
              <button
                key={preset}
                type="button"
                data-active={leverage === preset}
                onClick={() => setLeverage(preset)}
              >
                {preset}×
              </button>
            ))}
          </div>
          <div className="ticket-summary-strip">
            <span>
              Notional <strong>{formatMoney(est.notional)}</strong>
            </span>
            <span>
              Fee <strong>{formatCents(est.estEntryFee)}</strong>
            </span>
            <span>
              Liq <strong>{formatPrice(est.liqPrice, decimals)}</strong>
            </span>
          </div>
        </div>

        <div className="ticket-tpsl">
          <div className="ticket-field">
            <div className="field-head">
              <label htmlFor="ticket-tp">Take profit</label>
              <button
                type="button"
                className="pick-btn pick-tp"
                data-active={isPickingTp}
                onClick={() => togglePick('tp')}
              >
                {isPickingTp ? 'Picking…' : 'Pick'}
              </button>
            </div>
            <div className="input-row">
              <input
                id="ticket-tp"
                type="number"
                step="any"
                min="0"
                value={tpText}
                placeholder="Optional"
                onChange={(e) => setTpText(e.target.value)}
              />
              {tpText && (
                <button
                  type="button"
                  className="clear-x"
                  aria-label="Clear take profit"
                  onClick={() => setTpText('')}
                >
                  ×
                </button>
              )}
            </div>
            {est.tpNetAfterTax !== null && est.tpRoePct !== null && (
              <p className="tpsl-est tpsl-est-up">
                Net {formatSignedCents(est.tpNetAfterTax)} after fee &amp; tax ({est.tpRoePct >= 0 ? '+' : ''}
                {est.tpRoePct.toFixed(1)}%)
              </p>
            )}
          </div>

          <div className="ticket-field">
            <div className="field-head">
              <label htmlFor="ticket-sl">Stop loss</label>
              <button
                type="button"
                className="pick-btn pick-sl"
                data-active={isPickingSl}
                onClick={() => togglePick('sl')}
              >
                {isPickingSl ? 'Picking…' : 'Pick'}
              </button>
            </div>
            <div className="input-row">
              <input
                id="ticket-sl"
                type="number"
                step="any"
                min="0"
                value={slText}
                placeholder="Optional"
                onChange={(e) => setSlText(e.target.value)}
              />
              {slText && (
                <button
                  type="button"
                  className="clear-x"
                  aria-label="Clear stop loss"
                  onClick={() => setSlText('')}
                >
                  ×
                </button>
              )}
            </div>
            {est.slNet !== null && est.slRoePct !== null && (
              <p className="tpsl-est tpsl-est-down">
                Net {formatSignedCents(est.slNet)} ({est.slRoePct.toFixed(1)}%)
                {est.rrRatio !== null && <strong> · R:R {est.rrRatio.toFixed(2)}</strong>}
              </p>
            )}
          </div>
        </div>

        <div className="ticket-field">
          <label htmlFor="ticket-note">Reasoning note</label>
          <input
            id="ticket-note"
            type="text"
            maxLength={2000}
            value={note}
            placeholder="Setup thesis or invalidation"
            onChange={(e) => setNote(e.target.value)}
          />
        </div>

        {blockedMessage && <p className="ticket-warn">{blockedMessage}</p>}
        {!blockedMessage &&
          est.validation &&
          (marginText.trim() !== '' ||
            tpText.trim() !== '' ||
            slText.trim() !== '' ||
            (orderType === 'limit' && limitText.trim() !== '')) && (
            <p className="ticket-warn">{est.validation}</p>
          )}
        {submitError && <Problem message={submitError} />}

        <button
          type="submit"
          className={`ticket-submit ticket-submit-${side}`}
          disabled={!canSubmit}
        >
          {submitting ? 'Submitting…' : submitLabel}
        </button>
      </form>
    </aside>
  )
}

function CostsPopover({
  costs,
  onSave,
  onClose,
}: {
  costs: SessionCosts
  onSave: (next: SessionCosts) => Promise<void>
  onClose: () => void
}) {
  const [makerPct, setMakerPct] = useState(() => (costs.makerFee * 100).toFixed(3))
  const [takerPct, setTakerPct] = useState(() => (costs.takerFee * 100).toFixed(3))
  const [slipPct, setSlipPct] = useState(() => (costs.slippage * 100).toFixed(3))
  const [taxPct, setTaxPct] = useState(() => (costs.taxRate * 100).toFixed(1))
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')

  const save = async (event: FormEvent) => {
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
    setSaving(true)
    setError('')
    try {
      await onSave({ makerFee, takerFee, slippage, taxRate })
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setSaving(false)
    }
  }

  return (
    <form className="costs-popover" onSubmit={save}>
      <div className="pop-head">
        <h3>Fees &amp; Capital Gains Tax</h3>
        <button type="button" className="pop-close" onClick={onClose}>
          ×
        </button>
      </div>
      <div className="costs-grid">
        <label>
          <span>Maker fee (%)</span>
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
          <span>Taker fee (%)</span>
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
          <span>Tax rate (0–50%)</span>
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
      <div className="costs-actions">
        <button type="submit" className="button primary compact-btn" disabled={saving}>
          {saving ? 'Saving…' : 'Apply & save default'}
        </button>
      </div>
    </form>
  )
}
