import { useState } from 'react'
import type { OrderDto, PositionDto, SessionState } from './api'
import type { SymbolId } from './chart/types'
import { formatCents, formatPrice, formatSignedCents } from './format'
import { MARKET_META } from './sessionHelpers'

type DrawerTab = 'open' | 'pending' | 'history'

export interface PositionsPanelProps {
  state: SessionState
  collapsed: boolean
  onToggleCollapsed: () => void
  onSelectSymbol: (symbol: SymbolId) => void
  onPickPositionPrice: (pos: PositionDto, kind: 'tp' | 'sl') => void
  onClearPositionPrice: (posId: string, kind: 'tp' | 'sl') => void
  onClosePosition: (posId: string) => void
  onCancelOrder: (orderId: string) => void
}

const REASON_LABELS: Record<NonNullable<PositionDto['closeReason']>, string> = {
  tp: 'TP',
  sl: 'SL',
  liquidation: 'LIQ',
  manual: 'Manual',
}

export function PositionsPanel({
  state,
  collapsed,
  onToggleCollapsed,
  onSelectSymbol,
  onPickPositionPrice,
  onClearPositionPrice,
  onClosePosition,
  onCancelOrder,
}: PositionsPanelProps) {
  const [tab, setTab] = useState<DrawerTab>('open')

  const openPositions = state.positions.filter((p) => p.status === 'open')
  const pendingOrders = state.orders.filter((o) => o.status === 'pending')
  const closedPositions = state.positions
    .filter((p) => p.status === 'closed')
    .slice()
    .reverse()

  const activeDecimals = (symbol: SymbolId) =>
    state.markets[symbol]?.decimals ?? MARKET_META[symbol].decimals

  return (
    <section
      className="pos-drawer"
      data-collapsed={collapsed}
      aria-label="Positions, orders, and trade history"
    >
      <div className="drawer-bar">
        <div className="drawer-tabs" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'open'}
            data-active={tab === 'open'}
            onClick={() => {
              setTab('open')
              if (collapsed) onToggleCollapsed()
            }}
          >
            Open Positions <span className="tab-count">{openPositions.length}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'pending'}
            data-active={tab === 'pending'}
            onClick={() => {
              setTab('pending')
              if (collapsed) onToggleCollapsed()
            }}
          >
            Pending Orders <span className="tab-count">{pendingOrders.length}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'history'}
            data-active={tab === 'history'}
            onClick={() => {
              setTab('history')
              if (collapsed) onToggleCollapsed()
            }}
          >
            Trade History <span className="tab-count">{closedPositions.length}</span>
          </button>
        </div>

        <button
          type="button"
          className="drawer-toggle"
          aria-expanded={!collapsed}
          onClick={onToggleCollapsed}
        >
          {collapsed ? 'Expand ▲' : 'Collapse ▼'}
        </button>
      </div>

      {!collapsed && (
        <div className="drawer-body">
          {tab === 'open' && (
            <OpenPositionsTable
              positions={openPositions}
              state={state}
              decimalsFor={activeDecimals}
              onSelectSymbol={onSelectSymbol}
              onPick={onPickPositionPrice}
              onClear={onClearPositionPrice}
              onClose={onClosePosition}
            />
          )}
          {tab === 'pending' && (
            <PendingOrdersTable
              orders={pendingOrders}
              activeSymbol={state.activeSymbol}
              decimalsFor={activeDecimals}
              onSelectSymbol={onSelectSymbol}
              onCancel={onCancelOrder}
            />
          )}
          {tab === 'history' && (
            <ClosedHistoryTable
              positions={closedPositions}
              activeSymbol={state.activeSymbol}
              taxRate={state.costs.taxRate}
              decimalsFor={activeDecimals}
              onSelectSymbol={onSelectSymbol}
            />
          )}
        </div>
      )}
    </section>
  )
}

function OpenPositionsTable({
  positions,
  state,
  decimalsFor,
  onSelectSymbol,
  onPick,
  onClear,
  onClose,
}: {
  positions: PositionDto[]
  state: SessionState
  decimalsFor: (symbol: SymbolId) => number
  onSelectSymbol: (symbol: SymbolId) => void
  onPick: (pos: PositionDto, kind: 'tp' | 'sl') => void
  onClear: (posId: string, kind: 'tp' | 'sl') => void
  onClose: (posId: string) => void
}) {
  if (positions.length === 0) {
    return <p className="drawer-empty">No open positions across any market.</p>
  }

  return (
    <table className="drawer-table">
      <thead>
        <tr>
          <th>Market</th>
          <th>Side</th>
          <th>Margin</th>
          <th>Entry</th>
          <th>Mark</th>
          <th>TP</th>
          <th>SL</th>
          <th>Liq</th>
          <th>Fees</th>
          <th>Live PnL</th>
          <th />
        </tr>
      </thead>
      <tbody>
        {positions.map((pos) => {
          const dec = decimalsFor(pos.symbol)
          const market = state.markets[pos.symbol]
          const isOpen = market?.isOpen ?? true
          const upnl = pos.unrealizedPnl ?? 0
          const roePct = (pos.roe ?? 0) * 100
          const pnlSign = Math.sign(Math.round(upnl * 100))

          return (
            <tr key={pos.id}>
              <td>
                <button
                  type="button"
                  className="mkt-pill"
                  data-current={pos.symbol === state.activeSymbol}
                  onClick={() => onSelectSymbol(pos.symbol)}
                >
                  {MARKET_META[pos.symbol].short}
                </button>
              </td>
              <td>
                <span className={`side-badge side-badge-${pos.side}`}>
                  {pos.side.toUpperCase()} {pos.leverage}×
                </span>
              </td>
              <td>{formatCents(pos.margin)}</td>
              <td>{formatPrice(pos.entryPrice, dec)}</td>
              <td>{formatPrice(pos.markPrice, dec)}</td>
              <td>
                <span className="inline-tpsl">
                  <span>{formatPrice(pos.tpPrice, dec)}</span>
                  <button
                    type="button"
                    className="mini-pick"
                    title="Pick take profit on chart"
                    onClick={() => onPick(pos, 'tp')}
                  >
                    Pick
                  </button>
                  {pos.tpPrice !== null && (
                    <button
                      type="button"
                      className="mini-clear"
                      aria-label="Clear take profit"
                      onClick={() => onClear(pos.id, 'tp')}
                    >
                      ×
                    </button>
                  )}
                </span>
              </td>
              <td>
                <span className="inline-tpsl">
                  <span>{formatPrice(pos.slPrice, dec)}</span>
                  <button
                    type="button"
                    className="mini-pick"
                    title="Pick stop loss on chart"
                    onClick={() => onPick(pos, 'sl')}
                  >
                    Pick
                  </button>
                  {pos.slPrice !== null && (
                    <button
                      type="button"
                      className="mini-clear"
                      aria-label="Clear stop loss"
                      onClick={() => onClear(pos.id, 'sl')}
                    >
                      ×
                    </button>
                  )}
                </span>
              </td>
              <td>{formatPrice(pos.liqPrice, dec)}</td>
              <td>{formatCents(pos.entryFee)}</td>
              <td className="pnl-cell" data-sign={pnlSign}>
                {formatSignedCents(upnl)}{' '}
                <small>
                  ({roePct >= 0 ? '+' : ''}
                  {roePct.toFixed(1)}%)
                </small>
              </td>
              <td>
                <button
                  type="button"
                  className="row-action row-action-close"
                  disabled={!isOpen}
                  title={isOpen ? 'Close position at market' : 'Market is closed'}
                  onClick={() => onClose(pos.id)}
                >
                  Close
                </button>
              </td>
            </tr>
          )
        })}
      </tbody>
    </table>
  )
}

function PendingOrdersTable({
  orders,
  activeSymbol,
  decimalsFor,
  onSelectSymbol,
  onCancel,
}: {
  orders: OrderDto[]
  activeSymbol: SymbolId
  decimalsFor: (symbol: SymbolId) => number
  onSelectSymbol: (symbol: SymbolId) => void
  onCancel: (orderId: string) => void
}) {
  if (orders.length === 0) {
    return <p className="drawer-empty">No pending limit orders.</p>
  }

  return (
    <table className="drawer-table">
      <thead>
        <tr>
          <th>Market</th>
          <th>Side</th>
          <th>Margin</th>
          <th>Limit price</th>
          <th>TP</th>
          <th>SL</th>
          <th />
        </tr>
      </thead>
      <tbody>
        {orders.map((order) => {
          const dec = decimalsFor(order.symbol)
          return (
            <tr key={order.id}>
              <td>
                <button
                  type="button"
                  className="mkt-pill"
                  data-current={order.symbol === activeSymbol}
                  onClick={() => onSelectSymbol(order.symbol)}
                >
                  {MARKET_META[order.symbol].short}
                </button>
              </td>
              <td>
                <span className={`side-badge side-badge-${order.side}`}>
                  {order.side.toUpperCase()} {order.leverage}×
                </span>
              </td>
              <td>{formatCents(order.margin)}</td>
              <td>{formatPrice(order.limitPrice, dec)}</td>
              <td>{formatPrice(order.tpPrice, dec)}</td>
              <td>{formatPrice(order.slPrice, dec)}</td>
              <td>
                <button
                  type="button"
                  className="row-action"
                  onClick={() => onCancel(order.id)}
                >
                  Cancel
                </button>
              </td>
            </tr>
          )
        })}
      </tbody>
    </table>
  )
}

function ClosedHistoryTable({
  positions,
  activeSymbol,
  taxRate,
  decimalsFor,
  onSelectSymbol,
}: {
  positions: PositionDto[]
  activeSymbol: SymbolId
  taxRate: number
  decimalsFor: (symbol: SymbolId) => number
  onSelectSymbol: (symbol: SymbolId) => void
}) {
  if (positions.length === 0) {
    return <p className="drawer-empty">Closed trades appear here with full fee and tax breakdown.</p>
  }

  return (
    <table className="drawer-table">
      <thead>
        <tr>
          <th>Market</th>
          <th>Side</th>
          <th>Entry → Exit</th>
          <th>Reason</th>
          <th>Gross PnL</th>
          <th>Fees</th>
          <th>Net PnL</th>
          <th>Est. Tax</th>
        </tr>
      </thead>
      <tbody>
        {positions.map((pos) => {
          const dec = decimalsFor(pos.symbol)
          const gross = pos.grossPnl ?? 0
          const fees = pos.entryFee + (pos.exitFee ?? 0)
          const net = pos.realizedPnl ?? 0
          const estTax = net > 0 ? net * taxRate : 0
          const netSign = Math.sign(Math.round(net * 100))

          return (
            <tr key={pos.id}>
              <td>
                <button
                  type="button"
                  className="mkt-pill"
                  data-current={pos.symbol === activeSymbol}
                  onClick={() => onSelectSymbol(pos.symbol)}
                >
                  {MARKET_META[pos.symbol].short}
                </button>
              </td>
              <td>
                <span className={`side-badge side-badge-${pos.side}`}>
                  {pos.side.toUpperCase()} {pos.leverage}×
                </span>
              </td>
              <td>
                {formatPrice(pos.entryPrice, dec)} → {formatPrice(pos.exitPrice, dec)}
              </td>
              <td>
                {pos.closeReason && (
                  <span className={`reason-badge reason-${pos.closeReason}`}>
                    {REASON_LABELS[pos.closeReason]}
                  </span>
                )}
              </td>
              <td>{formatSignedCents(gross)}</td>
              <td>{formatCents(fees)}</td>
              <td className="pnl-cell" data-sign={netSign}>
                {formatSignedCents(net)}
              </td>
              <td>{formatCents(estTax)}</td>
            </tr>
          )
        })}
      </tbody>
    </table>
  )
}
