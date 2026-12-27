"""Multi-position isolated-leverage simulator with maker/taker fees, slippage, and capital-gains tax."""

import heapq
import math
import secrets
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass, replace
from typing import Literal

import numpy as np

from chronos import data

STARTING_EQUITY = 10_000.0
SMALLEST_ORDER = 5.0
MIN_LEVERAGE = 1.0
MAX_LEVERAGE = 50.0
MAINTENANCE_RATE = 0.005

Side = Literal["long", "short"]
OrderType = Literal["market", "limit"]
OrderStatus = Literal["pending", "filled", "cancelled"]
PositionStatus = Literal["open", "closed"]
CloseReason = Literal["manual", "tp", "sl", "liquidation"]
EventKind = Literal["fill", "tp", "sl", "liquidation"]

BarsBySymbol = Mapping[str, tuple[np.ndarray, np.ndarray]]


@dataclass(frozen=True)
class Costs:
    maker_fee: float = 0.0002
    taker_fee: float = 0.0005
    slippage: float = 0.0005
    tax_rate: float = 0.25


@dataclass
class Order:
    id: str
    symbol: str
    side: Side
    order_type: OrderType
    status: OrderStatus
    margin: float
    leverage: float
    limit_price: float | None
    tp_price: float | None
    sl_price: float | None
    created_min: int
    filled_min: int | None = None
    note: str = ""


@dataclass
class Position:
    id: str
    order_id: str | None
    symbol: str
    side: Side
    status: PositionStatus
    margin: float
    leverage: float
    qty: float
    entry_price: float
    entry_fee: float
    entry_slippage: float
    liq_price: float
    tp_price: float | None
    sl_price: float | None
    opened_min: int
    closed_min: int | None = None
    exit_price: float | None = None
    exit_fee: float | None = None
    exit_slippage: float | None = None
    gross_pnl: float | None = None
    realized_pnl: float | None = None
    close_reason: CloseReason | None = None
    note: str = ""
    again: int | None = None


@dataclass(frozen=True)
class SimEvent:
    kind: EventKind
    symbol: str
    at_min: int
    price: float
    position_id: str
    order_id: str | None = None
    realized_pnl: float | None = None


@dataclass(frozen=True)
class AccountSummary:
    starting_equity: float
    free_cash: float
    open_margin: float
    reserved_margin: float
    unrealized_pnl: float
    pre_tax_equity: float
    net_realized_pnl: float
    tax_owed: float
    after_tax_equity: float
    gross_pnl: float
    total_fees: float
    total_slippage: float


@dataclass(frozen=True)
class StepResult:
    free_cash: float
    open_positions: list[Position]
    pending_orders: list[Order]
    filled_orders: list[Order]
    created_positions: list[Position]
    updated_positions: list[Position]
    events: list[SimEvent]
    equity_checkpoints: list[tuple[int, float]]

    @property
    def closed_positions(self) -> list[Position]:
        return [
            *self.updated_positions,
            *(pos for pos in self.created_positions if pos.status == "closed"),
        ]


def _side_sign(side: Side) -> float:
    return 1.0 if side == "long" else -1.0


def _default_id() -> str:
    return secrets.token_urlsafe(8)


def max_drawdown(equity: Sequence[float], starting_equity: float = STARTING_EQUITY) -> float:
    peak, worst = starting_equity, 0.0
    for value in equity:
        peak = max(peak, value)
        if peak > 0:
            worst = min(worst, value / peak - 1.0)
    return worst


def validate_direction(
    symbol: str,
    side: Side,
    open_positions: Sequence[Position],
    pending_orders: Sequence[Order],
) -> None:
    """Reject opening or staging a trade opposite to an active position or limit on ``symbol``."""

    for pos in open_positions:
        if pos.status == "open" and pos.symbol == symbol and pos.side != side:
            raise ValueError(f"Cannot open {side} on {symbol} while a {pos.side} position is open.")
    for order in pending_orders:
        if order.status == "pending" and order.symbol == symbol and order.side != side:
            raise ValueError(
                f"Cannot open {side} on {symbol} while a {order.side} limit order is pending."
            )


def _require_finite(value: float, label: str) -> None:
    if not math.isfinite(value):
        raise ValueError(f"{label} must be a finite number.")


def validate_tp_sl(
    side: Side,
    ref_price: float,
    tp_price: float | None,
    sl_price: float | None,
) -> None:
    _require_finite(ref_price, "Reference price")
    if ref_price <= 0:
        raise ValueError("Reference price must be positive.")
    if tp_price is not None:
        _require_finite(tp_price, "Take profit price")
        if tp_price <= 0:
            raise ValueError("Take profit price must be positive.")
        if side == "long" and tp_price <= ref_price:
            raise ValueError("Long take profit must be above the reference price.")
        if side == "short" and tp_price >= ref_price:
            raise ValueError("Short take profit must be below the reference price.")
    if sl_price is not None:
        _require_finite(sl_price, "Stop loss price")
        if sl_price <= 0:
            raise ValueError("Stop loss price must be positive.")
        if side == "long" and sl_price >= ref_price:
            raise ValueError("Long stop loss must be below the reference price.")
        if side == "short" and sl_price <= ref_price:
            raise ValueError("Short stop loss must be above the reference price.")


def _validate_sizing(margin: float, leverage: float) -> None:
    _require_finite(margin, "Margin")
    _require_finite(leverage, "Leverage")
    if margin < SMALLEST_ORDER:
        raise ValueError(f"Margin must be at least ${SMALLEST_ORDER:.2f}.")
    if leverage < MIN_LEVERAGE or leverage > MAX_LEVERAGE:
        raise ValueError(f"Leverage must be between {MIN_LEVERAGE:g}x and {MAX_LEVERAGE:g}x.")


def compute_liquidation(side: Side, entry_price: float, leverage: float) -> float:
    _require_finite(entry_price, "Entry price")
    _require_finite(leverage, "Leverage")
    if entry_price <= 0:
        raise ValueError("Entry price must be positive.")
    if leverage < MIN_LEVERAGE or leverage > MAX_LEVERAGE:
        raise ValueError(f"Leverage must be between {MIN_LEVERAGE:g}x and {MAX_LEVERAGE:g}x.")
    if side == "long":
        liq = max(0.0, entry_price * (1.0 - (1.0 / leverage) + MAINTENANCE_RATE))
    else:
        liq = entry_price * (1.0 + (1.0 / leverage) - MAINTENANCE_RATE)
    _require_finite(liq, "Liquidation price")
    return liq


def unrealized_pnl(pos: Position, mark_price: float) -> float:
    sign = _side_sign(pos.side)
    return max(-pos.margin, sign * pos.qty * (mark_price - pos.entry_price))


def est_close_fee(pos: Position, mark_price: float, costs: Costs) -> float:
    return pos.qty * mark_price * costs.taker_fee


def open_market_position(
    *,
    symbol: str,
    side: Side,
    margin: float,
    leverage: float,
    mark_price: float,
    opened_min: int,
    free_cash: float,
    costs: Costs,
    tp_price: float | None = None,
    sl_price: float | None = None,
    note: str = "",
    order_id: str | None = None,
    position_id: str | None = None,
) -> tuple[Order, Position, float]:
    """Fill a market order immediately at ``mark_price`` with slippage and taker fee."""

    _validate_sizing(margin, leverage)
    _require_finite(free_cash, "Free cash")
    _require_finite(mark_price, "Mark price")
    if mark_price <= 0:
        raise ValueError("Mark price must be positive.")

    fill = mark_price * (1.0 + costs.slippage if side == "long" else 1.0 - costs.slippage)
    _require_finite(fill, "Fill price")
    if fill <= 0:
        raise ValueError("Fill price must be positive.")
    validate_tp_sl(side, mark_price, tp_price, sl_price)
    validate_tp_sl(side, fill, tp_price, sl_price)

    if free_cash < margin:
        raise ValueError(f"Insufficient free cash: need ${margin:.2f}, have ${free_cash:.2f}.")

    notional = margin * leverage
    _require_finite(notional, "Notional")
    qty = notional / fill
    _require_finite(qty, "Position size")
    if qty <= 0:
        raise ValueError("Position size must be positive.")
    entry_fee = notional * costs.taker_fee
    _require_finite(entry_fee, "Entry fee")
    entry_slippage = abs(fill - mark_price) * qty
    _require_finite(entry_slippage, "Entry slippage")
    required = margin + entry_fee
    _require_finite(required, "Required cash")
    if free_cash < required:
        raise ValueError(
            f"Insufficient free cash: need ${required:.2f} (margin + fee), have ${free_cash:.2f}."
        )

    oid = order_id or _default_id()
    pid = position_id or _default_id()
    order = Order(
        id=oid,
        symbol=symbol,
        side=side,
        order_type="market",
        status="filled",
        margin=margin,
        leverage=leverage,
        limit_price=None,
        tp_price=tp_price,
        sl_price=sl_price,
        created_min=opened_min,
        filled_min=opened_min,
        note=note,
    )
    position = Position(
        id=pid,
        order_id=oid,
        symbol=symbol,
        side=side,
        status="open",
        margin=margin,
        leverage=leverage,
        qty=qty,
        entry_price=fill,
        entry_fee=entry_fee,
        entry_slippage=entry_slippage,
        liq_price=compute_liquidation(side, fill, leverage),
        tp_price=tp_price,
        sl_price=sl_price,
        opened_min=opened_min,
        note=note,
    )
    return order, position, free_cash - required


def place_limit_order(
    *,
    symbol: str,
    side: Side,
    margin: float,
    leverage: float,
    limit_price: float,
    created_min: int,
    free_cash: float,
    tp_price: float | None = None,
    sl_price: float | None = None,
    note: str = "",
    order_id: str | None = None,
) -> tuple[Order, float]:
    """Reserve ``margin`` from ``free_cash`` for a pending limit order."""

    _validate_sizing(margin, leverage)
    _require_finite(free_cash, "Free cash")
    _require_finite(limit_price, "Limit price")
    if limit_price <= 0:
        raise ValueError("Limit price must be positive.")
    validate_tp_sl(side, limit_price, tp_price, sl_price)
    if free_cash < margin:
        raise ValueError(f"Insufficient free cash: need ${margin:.2f}, have ${free_cash:.2f}.")
    _require_finite(margin * leverage, "Notional")

    order = Order(
        id=order_id or _default_id(),
        symbol=symbol,
        side=side,
        order_type="limit",
        status="pending",
        margin=margin,
        leverage=leverage,
        limit_price=limit_price,
        tp_price=tp_price,
        sl_price=sl_price,
        created_min=created_min,
        note=note,
    )
    return order, free_cash - margin


def cancel_limit_order(order: Order, free_cash: float) -> tuple[Order, float]:
    _require_finite(free_cash, "Free cash")
    if order.status != "pending":
        raise ValueError("Only pending orders can be cancelled.")
    refunded = free_cash + order.margin
    _require_finite(refunded, "Free cash")
    return replace(order, status="cancelled"), refunded


def close_position(
    pos: Position,
    trigger_price: float,
    *,
    reason: CloseReason,
    closed_min: int,
    costs: Costs,
) -> tuple[Position, float]:
    """Close an open position, returning the closed position and cash credited to ``free_cash``."""

    if pos.status != "open":
        raise ValueError("Position is already closed.")
    _require_finite(trigger_price, "Exit trigger price")
    if trigger_price <= 0:
        raise ValueError("Exit trigger price must be positive.")

    if reason == "liquidation":
        closed = replace(
            pos,
            status="closed",
            closed_min=closed_min,
            exit_price=trigger_price,
            exit_fee=0.0,
            exit_slippage=0.0,
            gross_pnl=-pos.margin,
            realized_pnl=-pos.margin - pos.entry_fee,
            close_reason="liquidation",
        )
        return closed, 0.0

    sign = _side_sign(pos.side)
    if reason == "tp":
        exit_fill = trigger_price
        exit_slippage = 0.0
        fee_rate = costs.maker_fee
    else:
        exit_fill = trigger_price * (
            1.0 - costs.slippage if pos.side == "long" else 1.0 + costs.slippage
        )
        _require_finite(exit_fill, "Exit fill price")
        if exit_fill <= 0:
            raise ValueError("Exit fill price must be positive.")
        exit_slippage = abs(exit_fill - trigger_price) * pos.qty
        fee_rate = costs.taker_fee

    _require_finite(exit_fill, "Exit fill price")
    _require_finite(exit_slippage, "Exit slippage")
    gross_pnl = sign * pos.qty * (exit_fill - pos.entry_price)
    _require_finite(gross_pnl, "Gross PnL")
    exit_fee = pos.qty * exit_fill * fee_rate
    _require_finite(exit_fee, "Exit fee")
    returned_cash = max(0.0, pos.margin + gross_pnl - exit_fee)
    realized_pnl = returned_cash - pos.margin - pos.entry_fee

    closed = replace(
        pos,
        status="closed",
        closed_min=closed_min,
        exit_price=exit_fill,
        exit_fee=exit_fee,
        exit_slippage=exit_slippage,
        gross_pnl=gross_pnl,
        realized_pnl=realized_pnl,
        close_reason=reason,
    )
    return closed, returned_cash


def pre_tax_equity(
    free_cash: float,
    open_positions: Sequence[Position],
    pending_orders: Sequence[Order],
    marks: Mapping[str, float],
) -> float:
    open_val = sum(pos.margin + unrealized_pnl(pos, marks[pos.symbol]) for pos in open_positions)
    reserved = sum(order.margin for order in pending_orders)
    return free_cash + open_val + reserved


def account_summary(
    *,
    starting_equity: float,
    free_cash: float,
    open_positions: Sequence[Position],
    closed_positions: Sequence[Position],
    pending_orders: Sequence[Order],
    marks: Mapping[str, float],
    costs: Costs,
) -> AccountSummary:
    open_margin = sum(pos.margin for pos in open_positions)
    reserved_margin = sum(order.margin for order in pending_orders)
    total_unrealized = sum(unrealized_pnl(pos, marks[pos.symbol]) for pos in open_positions)
    equity = free_cash + open_margin + total_unrealized + reserved_margin
    net_realized = sum(pos.realized_pnl or 0.0 for pos in closed_positions)
    tax_owed = max(0.0, net_realized) * costs.tax_rate
    gross_pnl = sum(pos.gross_pnl or 0.0 for pos in closed_positions)
    total_fees = sum(pos.entry_fee + (pos.exit_fee or 0.0) for pos in closed_positions) + sum(
        pos.entry_fee for pos in open_positions
    )
    total_slippage = sum(
        pos.entry_slippage + (pos.exit_slippage or 0.0) for pos in closed_positions
    ) + sum(pos.entry_slippage for pos in open_positions)

    return AccountSummary(
        starting_equity=starting_equity,
        free_cash=free_cash,
        open_margin=open_margin,
        reserved_margin=reserved_margin,
        unrealized_pnl=total_unrealized,
        pre_tax_equity=equity,
        net_realized_pnl=net_realized,
        tax_owed=tax_owed,
        after_tax_equity=equity - tax_owed,
        gross_pnl=gross_pnl,
        total_fees=total_fees,
        total_slippage=total_slippage,
    )


def _fill_pending_limit(
    order: Order,
    fill_price: float,
    at_min: int,
    free_cash: float,
    costs: Costs,
    id_factory: Callable[[], str],
) -> tuple[Order, Position, float]:
    """Activate a pending limit order with maker fee while preserving exact cash conservation."""

    desired_fee = order.margin * order.leverage * costs.maker_fee
    if free_cash >= desired_fee:
        eff_margin = order.margin
        entry_fee = desired_fee
        new_free_cash = free_cash - entry_fee
    else:
        available = order.margin + free_cash
        eff_margin = available / (1.0 + order.leverage * costs.maker_fee)
        entry_fee = available - eff_margin
        new_free_cash = 0.0

    qty = (eff_margin * order.leverage) / fill_price
    filled_order = replace(order, status="filled", filled_min=at_min)
    position = Position(
        id=id_factory(),
        order_id=order.id,
        symbol=order.symbol,
        side=order.side,
        status="open",
        margin=eff_margin,
        leverage=order.leverage,
        qty=qty,
        entry_price=fill_price,
        entry_fee=entry_fee,
        entry_slippage=0.0,
        liq_price=compute_liquidation(order.side, fill_price, order.leverage),
        tp_price=order.tp_price,
        sl_price=order.sl_price,
        opened_min=at_min,
        note=order.note,
    )
    return filled_order, position, new_free_cash


def _check_position_exit(
    pos: Position,
    bar_open: float,
    bar_high: float,
    bar_low: float,
    *,
    allow_tp: bool,
) -> tuple[CloseReason, float] | None:
    """Check open-gap triggers first, then conservative intrabar priority Liq -> SL -> TP."""

    if pos.side == "long":
        if bar_open <= pos.liq_price:
            return "liquidation", bar_open
        if pos.sl_price is not None and bar_open <= pos.sl_price:
            return "sl", bar_open
        if allow_tp and pos.tp_price is not None and bar_open >= pos.tp_price:
            return "tp", bar_open
        if bar_low <= pos.liq_price:
            return "liquidation", pos.liq_price
        if pos.sl_price is not None and bar_low <= pos.sl_price:
            return "sl", pos.sl_price
        if allow_tp and pos.tp_price is not None and bar_high >= pos.tp_price:
            return "tp", pos.tp_price
        return None

    if bar_open >= pos.liq_price:
        return "liquidation", bar_open
    if pos.sl_price is not None and bar_open >= pos.sl_price:
        return "sl", bar_open
    if allow_tp and pos.tp_price is not None and bar_open <= pos.tp_price:
        return "tp", bar_open
    if bar_high >= pos.liq_price:
        return "liquidation", pos.liq_price
    if pos.sl_price is not None and bar_high >= pos.sl_price:
        return "sl", pos.sl_price
    if allow_tp and pos.tp_price is not None and bar_low <= pos.tp_price:
        return "tp", pos.tp_price
    return None


def _check_limit_trigger(
    order: Order, bar_open: float, bar_high: float, bar_low: float
) -> float | None:
    limit = order.limit_price
    if limit is None:
        return None
    if order.side == "long" and bar_low <= limit:
        return min(bar_open, limit)
    if order.side == "short" and bar_high >= limit:
        return max(bar_open, limit)
    return None


def _merge_bars(
    symbols: set[str],
    prev_ts: int,
    new_ts: int,
    bars_by_symbol: BarsBySymbol | None,
) -> list[tuple[int, list[tuple[str, float, float, float, float]]]]:
    """Merge 5m bars across active symbols grouped by ``ts_min`` in deterministic order."""

    streams: list[tuple[str, np.ndarray, np.ndarray]] = []
    for symbol in sorted(symbols):
        if bars_by_symbol is not None:
            ts_arr, ohlcv = bars_by_symbol.get(
                symbol,
                (np.empty(0, dtype=np.int64), np.empty((0, 5), dtype=np.float64)),
            )
            if len(ts_arr):
                lo = int(np.searchsorted(ts_arr, prev_ts - 5, side="right"))
                hi = int(np.searchsorted(ts_arr, new_ts - 5, side="right"))
                ts_arr, ohlcv = ts_arr[lo:hi], ohlcv[lo:hi]
        else:
            ts_arr, ohlcv = data.slice_5m_range(symbol, prev_ts, new_ts)
        if len(ts_arr):
            streams.append((symbol, ts_arr, ohlcv))

    if not streams:
        return []

    heap: list[tuple[int, str, int, int]] = []
    for stream_idx, (symbol, ts_arr, _) in enumerate(streams):
        heapq.heappush(heap, (int(ts_arr[0]), symbol, stream_idx, 0))

    grouped: list[tuple[int, list[tuple[str, float, float, float, float]]]] = []
    while heap:
        ts_min, symbol, stream_idx, row_idx = heapq.heappop(heap)
        _, ts_arr, ohlcv = streams[stream_idx]
        o, h, l, c = (
            float(ohlcv[row_idx, 0]),
            float(ohlcv[row_idx, 1]),
            float(ohlcv[row_idx, 2]),
            float(ohlcv[row_idx, 3]),
        )
        if grouped and grouped[-1][0] == ts_min:
            grouped[-1][1].append((symbol, o, h, l, c))
        else:
            grouped.append((ts_min, [(symbol, o, h, l, c)]))
        next_idx = row_idx + 1
        if next_idx < len(ts_arr):
            heapq.heappush(heap, (int(ts_arr[next_idx]), symbol, stream_idx, next_idx))
    return grouped


def step_range(
    *,
    start_ts: int,
    prev_ts: int,
    new_ts: int,
    free_cash: float,
    open_positions: Sequence[Position],
    pending_orders: Sequence[Order],
    costs: Costs,
    marks: Mapping[str, float],
    bars_by_symbol: BarsBySymbol | None = None,
    id_factory: Callable[[], str] = _default_id,
) -> StepResult:
    """Step every 5m bar in ``(prev_ts, new_ts]`` across active symbols chronologically."""

    if new_ts <= prev_ts:
        return StepResult(
            free_cash=free_cash,
            open_positions=list(open_positions),
            pending_orders=list(pending_orders),
            filled_orders=[],
            created_positions=[],
            updated_positions=[],
            events=[],
            equity_checkpoints=[],
        )

    cur_open = list(open_positions)
    cur_pending = sorted(pending_orders, key=lambda o: (o.created_min, o.id))
    cur_marks = dict(marks)
    filled_orders: list[Order] = []
    created_by_id: dict[str, Position] = {}
    closed_existing: list[Position] = []
    events: list[SimEvent] = []
    checkpoints: dict[int, float] = {}

    active_symbols = {p.symbol for p in cur_open} | {o.symbol for o in cur_pending}
    grouped = _merge_bars(active_symbols, prev_ts, new_ts, bars_by_symbol) if active_symbols else []

    prev_cursor = prev_ts - start_ts
    next_daily_ts = start_ts + ((prev_cursor // 1440) + 1) * 1440

    def emit_daily_up_to(limit_ts: int) -> None:
        nonlocal next_daily_ts
        while next_daily_ts < limit_ts and next_daily_ts <= new_ts:
            checkpoints[next_daily_ts - start_ts] = pre_tax_equity(
                free_cash, cur_open, cur_pending, cur_marks
            )
            next_daily_ts += 1440

    for ts_min, bar_group in grouped:
        bar_end_ts = ts_min + 5
        at_min = bar_end_ts - start_ts
        emit_daily_up_to(bar_end_ts)

        closed_this_step = False
        for symbol, bar_open, bar_high, bar_low, bar_close in bar_group:
            cur_marks[symbol] = bar_close

            # 1. Pending limits on this symbol (FIFO by created_min); conservative same-bar SL/Liq.
            next_pending: list[Order] = []
            newly_opened: list[Position] = []
            for order in cur_pending:
                if order.symbol != symbol:
                    next_pending.append(order)
                    continue
                fill_price = _check_limit_trigger(order, bar_open, bar_high, bar_low)
                if fill_price is None:
                    next_pending.append(order)
                    continue
                filled_order, new_pos, free_cash = _fill_pending_limit(
                    order, fill_price, at_min, free_cash, costs, id_factory
                )
                filled_orders.append(filled_order)
                created_by_id[new_pos.id] = new_pos
                events.append(
                    SimEvent(
                        kind="fill",
                        symbol=symbol,
                        at_min=at_min,
                        price=new_pos.entry_price,
                        position_id=new_pos.id,
                        order_id=filled_order.id,
                    )
                )
                hit = _check_position_exit(new_pos, bar_open, bar_high, bar_low, allow_tp=False)
                if hit is None:
                    newly_opened.append(new_pos)
                    continue
                reason, trigger_price = hit
                closed_pos, returned = close_position(
                    new_pos, trigger_price, reason=reason, closed_min=at_min, costs=costs
                )
                free_cash += returned
                created_by_id[closed_pos.id] = closed_pos
                events.append(
                    SimEvent(
                        kind=reason,  # type: ignore[arg-type]
                        symbol=symbol,
                        at_min=at_min,
                        price=closed_pos.exit_price or trigger_price,
                        position_id=closed_pos.id,
                        order_id=closed_pos.order_id,
                        realized_pnl=closed_pos.realized_pnl,
                    )
                )
                closed_this_step = True
            cur_pending = next_pending

            # 2. Existing open positions on this symbol (open-gap first, then Liq -> SL -> TP).
            next_open: list[Position] = []
            for pos in cur_open:
                if pos.symbol != symbol:
                    next_open.append(pos)
                    continue
                hit = _check_position_exit(pos, bar_open, bar_high, bar_low, allow_tp=True)
                if hit is None:
                    next_open.append(pos)
                    continue
                reason, trigger_price = hit
                closed_pos, returned = close_position(
                    pos, trigger_price, reason=reason, closed_min=at_min, costs=costs
                )
                free_cash += returned
                if closed_pos.id in created_by_id:
                    created_by_id[closed_pos.id] = closed_pos
                else:
                    closed_existing.append(closed_pos)
                events.append(
                    SimEvent(
                        kind=reason,  # type: ignore[arg-type]
                        symbol=symbol,
                        at_min=at_min,
                        price=closed_pos.exit_price or trigger_price,
                        position_id=closed_pos.id,
                        order_id=closed_pos.order_id,
                        realized_pnl=closed_pos.realized_pnl,
                    )
                )
                closed_this_step = True
            cur_open = next_open + newly_opened

        if closed_this_step or bar_end_ts == next_daily_ts:
            checkpoints[at_min] = pre_tax_equity(free_cash, cur_open, cur_pending, cur_marks)
            while next_daily_ts <= bar_end_ts:
                next_daily_ts += 1440

    emit_daily_up_to(new_ts + 1)

    return StepResult(
        free_cash=free_cash,
        open_positions=cur_open,
        pending_orders=cur_pending,
        filled_orders=filled_orders,
        created_positions=list(created_by_id.values()),
        updated_positions=closed_existing,
        events=events,
        equity_checkpoints=sorted(checkpoints.items()),
    )
