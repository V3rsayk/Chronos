"""Synchronized Practice (blind) and Replay (cut) sessions, trading ops, drawings, and reveal."""

import json
import math
import random
import secrets
import sqlite3
from collections.abc import Sequence
from typing import Any, Literal

import numpy as np
import pandas as pd

from chronos import data, simulator
from chronos.data import Timeframe
from chronos.simulator import (
    STARTING_EQUITY,
    Costs,
    Order,
    OrderType,
    Position,
    Side,
    SimEvent,
)

SessionMode = Literal["practice", "replay"]

CONTEXT_DAYS = 130
CONTEXT_MIN = CONTEXT_DAYS * 1440
MIN_RUNWAY_DAYS = 30
MIN_RUNWAY_MIN = MIN_RUNWAY_DAYS * 1440
DEFAULT_REPLAY_LOOKBACK_DAYS = 30
HIDDEN_START_PRICE = 100.0
MAX_BENCHMARK_POINTS = 500
# HistData lacks about six whole hours of every trading day between these two weekends.
HISTDATA_HOLES_START = int(pd.Timestamp("2023-02-19", tz="UTC").timestamp()) // 60
HISTDATA_HOLES_END = int(pd.Timestamp("2023-07-29", tz="UTC").timestamp()) // 60


class NotFoundError(Exception):
    """Requested resource (session, market, order, position, drawing) was not found."""


class ConflictError(Exception):
    """Request violates session or trading domain rules."""


def _is_utc_weekday(ts_min: int) -> bool:
    # Unix epoch 1970-01-01 was Thursday (weekday index 3 where Monday=0 .. Sunday=6).
    return ((ts_min // 1440) + 3) % 7 < 5


def _is_market_tradable(symbol: str, now_ts: int) -> bool:
    """True when ``symbol`` has a fresh completed close at ``now_ts`` (or is 24/7)."""

    if data.ASSETS[symbol].is_24_7:
        return True
    return len(data.slice_5m_range(symbol, now_ts - 5, now_ts)[0]) > 0


def _is_valid_practice_start(ts_min: int, symbols: Sequence[str]) -> bool:
    if not _is_utc_weekday(ts_min):
        return False
    runway_has_holes = HISTDATA_HOLES_START - MIN_RUNWAY_MIN < ts_min < HISTDATA_HOLES_END
    if runway_has_holes and any(data.ASSETS[sym].source == "histdata" for sym in symbols):
        return False
    return all(
        _is_market_tradable(sym, ts_min) and data.last_close_before(sym, ts_min) is not None
        for sym in symbols
    )


def pick_practice_start(ready_symbols: Sequence[str]) -> int:
    """Choose a random UTC weekday hour where all ready markets are open with full runway."""

    symbols = list(ready_symbols)
    if not symbols:
        raise ValueError("No ready market datasets available.")
    first_ts, last_ts_end = data.common_bounds(symbols)
    lo_hr = ((first_ts + CONTEXT_MIN + 59) // 60) * 60
    hi_hr = ((last_ts_end - MIN_RUNWAY_MIN) // 60) * 60
    if lo_hr > hi_hr:
        raise ValueError(
            f"Not enough overlapping history for Practice mode "
            f"(need at least {CONTEXT_DAYS + MIN_RUNWAY_DAYS} days)."
        )

    total_hours = (hi_hr - lo_hr) // 60 + 1
    for _ in range(min(256, total_hours * 2)):
        candidate = lo_hr + random.randrange(total_hours) * 60
        if _is_valid_practice_start(candidate, symbols):
            return candidate

    valid = [ts for ts in range(lo_hr, hi_hr + 1, 60) if _is_valid_practice_start(ts, symbols)]
    if not valid:
        raise ValueError("No valid weekday UTC hour where all ready markets are open.")
    return random.choice(valid)


def _clamp_replay_start(requested_ts: int | None, symbols: Sequence[str]) -> int:
    first_ts, last_ts_end = data.common_bounds(symbols)
    min_valid = ((first_ts + 5 + 4) // 5) * 5
    max_valid = max(min_valid, ((last_ts_end - 5) // 5) * 5)
    raw = (
        (last_ts_end - DEFAULT_REPLAY_LOOKBACK_DAYS * 1440)
        if requested_ts is None
        else requested_ts
    )
    aligned = (raw // 5) * 5
    return max(min_valid, min(max_valid, aligned))


def _require_known_symbol(symbol: str) -> None:
    if symbol not in data.ASSETS:
        raise NotFoundError(f"Unknown market symbol: {symbol}")


def _require_ready_symbol(symbol: str) -> None:
    _require_known_symbol(symbol)
    if not data.is_ready(symbol):
        raise ConflictError(f"Market {symbol} is not synced yet.")


def _row_to_order(row: sqlite3.Row) -> Order:
    return Order(
        id=str(row["id"]),
        symbol=str(row["symbol"]),
        side=row["side"],
        order_type=row["order_type"],
        status=row["status"],
        margin=float(row["margin"]),
        leverage=float(row["leverage"]),
        limit_price=None if row["limit_price"] is None else float(row["limit_price"]),
        tp_price=None if row["tp_price"] is None else float(row["tp_price"]),
        sl_price=None if row["sl_price"] is None else float(row["sl_price"]),
        created_min=int(row["created_min"]),
        filled_min=None if row["filled_min"] is None else int(row["filled_min"]),
        note=str(row["note"]),
    )


def _row_to_position(row: sqlite3.Row) -> Position:
    return Position(
        id=str(row["id"]),
        order_id=None if row["order_id"] is None else str(row["order_id"]),
        symbol=str(row["symbol"]),
        side=row["side"],
        status=row["status"],
        margin=float(row["margin"]),
        leverage=float(row["leverage"]),
        qty=float(row["qty"]),
        entry_price=float(row["entry_price"]),
        entry_fee=float(row["entry_fee"]),
        entry_slippage=float(row["entry_slippage"]),
        liq_price=float(row["liq_price"]),
        tp_price=None if row["tp_price"] is None else float(row["tp_price"]),
        sl_price=None if row["sl_price"] is None else float(row["sl_price"]),
        opened_min=int(row["opened_min"]),
        closed_min=None if row["closed_min"] is None else int(row["closed_min"]),
        exit_price=None if row["exit_price"] is None else float(row["exit_price"]),
        exit_fee=None if row["exit_fee"] is None else float(row["exit_fee"]),
        exit_slippage=None if row["exit_slippage"] is None else float(row["exit_slippage"]),
        gross_pnl=None if row["gross_pnl"] is None else float(row["gross_pnl"]),
        realized_pnl=None if row["realized_pnl"] is None else float(row["realized_pnl"]),
        close_reason=row["close_reason"],
        note=str(row["note"]),
        again=None if row["again"] is None else int(row["again"]),
    )


def _insert_order(db: sqlite3.Connection, session_id: str, order: Order) -> None:
    db.execute(
        """
        INSERT INTO orders (
            id, session_id, symbol, side, order_type, status,
            margin, leverage, limit_price, tp_price, sl_price,
            created_min, filled_min, note
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        """,
        (
            order.id,
            session_id,
            order.symbol,
            order.side,
            order.order_type,
            order.status,
            order.margin,
            order.leverage,
            order.limit_price,
            order.tp_price,
            order.sl_price,
            order.created_min,
            order.filled_min,
            order.note,
        ),
    )


def _insert_position(db: sqlite3.Connection, session_id: str, pos: Position) -> None:
    db.execute(
        """
        INSERT INTO positions (
            id, session_id, order_id, symbol, side, status,
            margin, leverage, qty, entry_price, entry_fee, entry_slippage,
            liq_price, tp_price, sl_price, opened_min, closed_min,
            exit_price, exit_fee, exit_slippage, gross_pnl, realized_pnl,
            close_reason, note, again
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        """,
        (
            pos.id,
            session_id,
            pos.order_id,
            pos.symbol,
            pos.side,
            pos.status,
            pos.margin,
            pos.leverage,
            pos.qty,
            pos.entry_price,
            pos.entry_fee,
            pos.entry_slippage,
            pos.liq_price,
            pos.tp_price,
            pos.sl_price,
            pos.opened_min,
            pos.closed_min,
            pos.exit_price,
            pos.exit_fee,
            pos.exit_slippage,
            pos.gross_pnl,
            pos.realized_pnl,
            pos.close_reason,
            pos.note,
            pos.again,
        ),
    )


def _update_closed_position(db: sqlite3.Connection, pos: Position) -> None:
    db.execute(
        """
        UPDATE positions
        SET status = ?, closed_min = ?, exit_price = ?, exit_fee = ?,
            exit_slippage = ?, gross_pnl = ?, realized_pnl = ?, close_reason = ?
        WHERE id = ?
        """,
        (
            pos.status,
            pos.closed_min,
            pos.exit_price,
            pos.exit_fee,
            pos.exit_slippage,
            pos.gross_pnl,
            pos.realized_pnl,
            pos.close_reason,
            pos.id,
        ),
    )


def _upsert_equity_point(
    db: sqlite3.Connection, session_id: str, at_min: int, equity: float
) -> None:
    db.execute(
        """
        INSERT INTO equity_points (session_id, at_min, equity)
        VALUES (?, ?, ?)
        ON CONFLICT(session_id, at_min) DO UPDATE SET equity = excluded.equity
        """,
        (session_id, at_min, equity),
    )


def _downsample_curve(
    points: list[dict[str, Any]], max_points: int = MAX_BENCHMARK_POINTS
) -> list[dict[str, Any]]:
    if len(points) <= max_points:
        return points
    indices = np.linspace(0, len(points) - 1, max_points, dtype=int)
    return [points[int(idx)] for idx in dict.fromkeys(indices.tolist())]


class Session:
    def __init__(
        self,
        row: sqlite3.Row,
        orders: list[Order],
        positions: list[Position],
        equity_points: list[tuple[int, float]] | None = None,
    ) -> None:
        self.id: str = str(row["id"])
        self.mode: SessionMode = row["mode"]
        self.start_ts: int = int(row["start_ts"])
        self.cursor_min: int = int(row["cursor_min"])
        self.active_symbol: str = str(row["active_symbol"])
        self.active_tf: Timeframe = row["active_tf"]
        self.costs = Costs(
            maker_fee=float(row["maker_fee"]),
            taker_fee=float(row["taker_fee"]),
            slippage=float(row["slippage"]),
            tax_rate=float(row["tax_rate"]),
        )
        self.starting_equity: float = float(row["starting_equity"])
        self.free_cash: float = float(row["free_cash"])
        self.created: str = str(row["created"])
        self.ended: bool = row["ended"] is not None
        self.orders = orders
        self.positions = positions
        self.equity_points = equity_points or []
        self._scale_cache: dict[str, float] = {}

    @property
    def is_blind(self) -> bool:
        return self.mode == "practice" and not self.ended

    @property
    def now_ts(self) -> int:
        return self.start_ts + self.cursor_min

    @property
    def open_positions(self) -> list[Position]:
        return [p for p in self.positions if p.status == "open"]

    @property
    def closed_positions(self) -> list[Position]:
        return [p for p in self.positions if p.status == "closed"]

    @property
    def pending_orders(self) -> list[Order]:
        return [o for o in self.orders if o.status == "pending"]

    def raw_practice_scale(self, symbol: str) -> float:
        if self.mode != "practice" or not data.is_ready(symbol):
            return 1.0
        base = data.last_close_before(symbol, self.start_ts)
        if base is None or base <= 0:
            return 1.0
        return HIDDEN_START_PRICE / base

    def price_scale(self, symbol: str) -> float:
        if not self.is_blind:
            return 1.0
        if symbol not in self._scale_cache:
            self._scale_cache[symbol] = self.raw_practice_scale(symbol)
        return self._scale_cache[symbol]

    def current_marks(self, symbols: Sequence[str] | None = None) -> dict[str, float]:
        target = list(symbols) if symbols is not None else data.ready_symbols()
        marks: dict[str, float] = {}
        for symbol in target:
            if not data.is_ready(symbol):
                continue
            price = data.last_close_before(symbol, self.now_ts)
            if price is not None:
                marks[symbol] = price
        for pos in self.open_positions:
            marks.setdefault(pos.symbol, pos.entry_price)
        return marks

    def account(self, marks: dict[str, float] | None = None) -> simulator.AccountSummary:
        mark_map = marks if marks is not None else self.current_marks()
        return simulator.account_summary(
            starting_equity=self.starting_equity,
            free_cash=self.free_cash,
            open_positions=self.open_positions,
            closed_positions=self.closed_positions,
            pending_orders=self.pending_orders,
            marks=mark_map,
            costs=self.costs,
        )

    def _serialize_order(self, order: Order, *, unscaled: bool = False) -> dict[str, Any]:
        scale = 1.0 if unscaled else self.price_scale(order.symbol)
        return {
            "id": order.id,
            "symbol": order.symbol,
            "side": order.side,
            "orderType": order.order_type,
            "status": order.status,
            "margin": round(order.margin, 6),
            "leverage": order.leverage,
            "limitPrice": None
            if order.limit_price is None
            else round(order.limit_price * scale, 8),
            "tpPrice": None if order.tp_price is None else round(order.tp_price * scale, 8),
            "slPrice": None if order.sl_price is None else round(order.sl_price * scale, 8),
            "createdMin": order.created_min,
            "filledMin": order.filled_min,
            "note": order.note,
        }

    def _serialize_position(
        self, pos: Position, marks: dict[str, float], *, unscaled: bool = False
    ) -> dict[str, Any]:
        scale = 1.0 if unscaled else self.price_scale(pos.symbol)
        scaled_qty = pos.qty / scale
        mark = marks.get(pos.symbol)
        upnl: float | None = None
        roe: float | None = None
        close_fee: float | None = None
        if pos.status == "open" and mark is not None:
            upnl = simulator.unrealized_pnl(pos, mark)
            roe = upnl / pos.margin
            close_fee = simulator.est_close_fee(pos, mark, self.costs)
        return {
            "id": pos.id,
            "orderId": pos.order_id,
            "symbol": pos.symbol,
            "side": pos.side,
            "status": pos.status,
            "margin": round(pos.margin, 6),
            "leverage": pos.leverage,
            "notional": round(pos.margin * pos.leverage, 6),
            "qty": round(scaled_qty, 8),
            "entryPrice": round(pos.entry_price * scale, 8),
            "entryFee": round(pos.entry_fee, 6),
            "entrySlippage": round(pos.entry_slippage, 6),
            "liqPrice": round(pos.liq_price * scale, 8),
            "tpPrice": None if pos.tp_price is None else round(pos.tp_price * scale, 8),
            "slPrice": None if pos.sl_price is None else round(pos.sl_price * scale, 8),
            "openedMin": pos.opened_min,
            "closedMin": pos.closed_min,
            "exitPrice": None if pos.exit_price is None else round(pos.exit_price * scale, 8),
            "exitFee": None if pos.exit_fee is None else round(pos.exit_fee, 6),
            "exitSlippage": None if pos.exit_slippage is None else round(pos.exit_slippage, 6),
            "grossPnl": None if pos.gross_pnl is None else round(pos.gross_pnl, 6),
            "realizedPnl": None if pos.realized_pnl is None else round(pos.realized_pnl, 6),
            "closeReason": pos.close_reason,
            "note": pos.note,
            "again": None if pos.again is None else bool(pos.again),
            "markPrice": None if mark is None else round(mark * scale, 8),
            "unrealizedPnl": None if upnl is None else round(upnl, 6),
            "roe": None if roe is None else round(roe, 6),
            "estCloseFee": None if close_fee is None else round(close_fee, 6),
        }

    def _serialize_event(self, event: SimEvent) -> dict[str, Any]:
        scale = self.price_scale(event.symbol)
        return {
            "kind": event.kind,
            "symbol": event.symbol,
            "atMin": event.at_min,
            "price": round(event.price * scale, 8),
            "positionId": event.position_id,
            "orderId": event.order_id,
            "realizedPnl": None if event.realized_pnl is None else round(event.realized_pnl, 6),
        }

    def state(
        self,
        *,
        events: Sequence[SimEvent] | None = None,
        skipped_closed: bool | None = None,
    ) -> dict[str, Any]:
        ready = data.ready_symbols()
        marks = self.current_marks(ready)
        acct = self.account(marks)
        _, max_ts = data.common_bounds(ready) if ready else (0, self.now_ts)

        payload: dict[str, Any] = {
            "id": self.id,
            "mode": self.mode,
            "ended": self.ended,
            "cursorMin": self.cursor_min,
            "startTs": None if self.is_blind else self.start_ts,
            "nowTs": None if self.is_blind else self.now_ts,
            "activeSymbol": self.active_symbol,
            "activeTf": self.active_tf,
            "hasMore": self.now_ts < max_ts,
            "minOffsetMin": -CONTEXT_MIN if self.is_blind else None,
            "costs": {
                "makerFee": self.costs.maker_fee,
                "takerFee": self.costs.taker_fee,
                "slippage": self.costs.slippage,
                "taxRate": self.costs.tax_rate,
            },
            "account": {
                "startingEquity": round(acct.starting_equity, 6),
                "freeCash": round(acct.free_cash, 6),
                "openMargin": round(acct.open_margin, 6),
                "reservedMargin": round(acct.reserved_margin, 6),
                "unrealizedPnl": round(acct.unrealized_pnl, 6),
                "preTaxEquity": round(acct.pre_tax_equity, 6),
                "netRealizedPnl": round(acct.net_realized_pnl, 6),
                "taxOwed": round(acct.tax_owed, 6),
                "afterTaxEquity": round(acct.after_tax_equity, 6),
                "grossPnl": round(acct.gross_pnl, 6),
                "totalFees": round(acct.total_fees, 6),
                "totalSlippage": round(acct.total_slippage, 6),
            },
            "markets": {
                sym: {
                    "symbol": data.ASSETS[sym].symbol,
                    "name": data.ASSETS[sym].name,
                    "short": data.ASSETS[sym].short,
                    "decimals": data.ASSETS[sym].decimals,
                    "is24_7": data.ASSETS[sym].is_24_7,
                    "isOpen": _is_market_tradable(sym, self.now_ts),
                    "mark": (
                        round(marks[sym] * self.price_scale(sym), 8) if sym in marks else None
                    ),
                }
                for sym in ready
            },
            "orders": [self._serialize_order(o) for o in self.orders],
            "positions": [self._serialize_position(p, marks) for p in self.positions],
        }
        if events is not None:
            payload["events"] = [self._serialize_event(e) for e in events]
        if skipped_closed is not None:
            payload["skippedClosed"] = skipped_closed
        return payload

    def candles(
        self,
        symbol: str,
        tf: Timeframe,
        before: int | None = None,
        limit: int = 600,
    ) -> dict[str, Any]:
        _require_ready_symbol(symbol)
        min_ts = (self.start_ts - CONTEXT_MIN) if self.is_blind else None
        before_ts = (self.start_ts + before) if before is not None else None
        ts_arr, ohlcv = data.revealed_bars(
            symbol, tf, self.now_ts, min_ts=min_ts, before_ts=before_ts, limit=limit + 1
        )
        has_more_before = len(ts_arr) > limit
        if has_more_before:
            ts_arr = ts_arr[1:]
            ohlcv = ohlcv[1:]

        scale = self.price_scale(symbol)
        offsets = (ts_arr - self.start_ts).tolist()
        prices = np.round(ohlcv[:, :4] * scale, 8).tolist() if len(ohlcv) else []
        volumes = np.round(ohlcv[:, 4], 4).tolist() if len(ohlcv) else []
        bars = [
            [int(off), p[0], p[1], p[2], p[3], v]
            for off, p, v in zip(offsets, prices, volumes, strict=True)
        ]
        mark = data.last_close_before(symbol, self.now_ts)
        return {
            "symbol": symbol,
            "tf": tf,
            "candles": bars,
            "hasMoreBefore": has_more_before,
            "isOpen": _is_market_tradable(symbol, self.now_ts),
            "mark": None if mark is None else round(mark * scale, 8),
        }

    def summary(self) -> dict[str, Any]:
        ready = data.ready_symbols()
        marks = self.current_marks(ready)
        acct = self.account(marks)
        if self.ended:
            mtm_tax = max(0.0, acct.pre_tax_equity - self.starting_equity) * self.costs.tax_rate
            after_tax_equity = acct.pre_tax_equity - mtm_tax
        else:
            after_tax_equity = acct.after_tax_equity
        base: dict[str, Any] = {
            "id": self.id,
            "mode": self.mode,
            "ended": self.ended,
            "cursorMin": self.cursor_min,
            "activeSymbol": self.active_symbol,
            "activeTf": self.active_tf,
            "created": self.created,
            "preTaxEquity": round(acct.pre_tax_equity, 6),
            "afterTaxEquity": round(after_tax_equity, 6),
            "preTaxReturn": (acct.pre_tax_equity / self.starting_equity) - 1.0,
            "afterTaxReturn": (after_tax_equity / self.starting_equity) - 1.0,
            "totalTrades": len(self.closed_positions),
        }
        if not self.is_blind:
            base["startTs"] = self.start_ts
            base["nowTs"] = self.now_ts
            base["startDate"] = pd.Timestamp(self.start_ts, unit="m", tz="UTC").isoformat()
            base["endDate"] = pd.Timestamp(self.now_ts, unit="m", tz="UTC").isoformat()
        return base

    def _primary_symbol(self, ready: Sequence[str]) -> str:
        counts: dict[str, int] = {}
        for pos in self.positions:
            if pos.symbol in ready:
                counts[pos.symbol] = counts.get(pos.symbol, 0) + 1
        if counts:
            max_count = max(counts.values())
            tied = [sym for sym, cnt in counts.items() if cnt == max_count]
            if self.active_symbol in tied:
                return self.active_symbol
            for sym in ready:
                if sym in tied:
                    return sym
        if self.active_symbol in ready:
            return self.active_symbol
        return ready[0]

    def _hold_benchmark(self, symbol: str) -> dict[str, Any]:
        end_ts = self.now_ts
        name = data.ASSETS[symbol].name
        ts_arr, ohlcv = data.slice_5m_range(symbol, self.start_ts, end_ts)

        if len(ts_arr) == 0:
            flat_curve = [{"atMin": 0, "equity": round(self.starting_equity, 2)}]
            if self.cursor_min > 0:
                flat_curve.append(
                    {"atMin": self.cursor_min, "equity": round(self.starting_equity, 2)}
                )
            return {
                "symbol": symbol,
                "name": name,
                "preTaxEquity": round(self.starting_equity, 6),
                "afterTaxEquity": round(self.starting_equity, 6),
                "preTaxReturn": 0.0,
                "afterTaxReturn": 0.0,
                "maxDrawdown": 0.0,
                "costs": 0.0,
                "taxOwed": 0.0,
                "equityCurve": flat_curve,
            }

        open0 = float(ohlcv[0, 0])
        paid = open0 * (1.0 + self.costs.slippage)
        qty = min(
            self.starting_equity / open0,
            self.starting_equity / (paid * (1.0 + self.costs.taker_fee)),
        )
        fee = qty * paid * self.costs.taker_fee
        slippage = qty * abs(paid - open0)
        rem_cash = self.starting_equity - (qty * paid + fee)

        equities = rem_cash + qty * ohlcv[:, 3]
        peaks = np.maximum.accumulate(np.maximum(equities, self.starting_equity))
        drawdown = min(0.0, float(np.min(equities / peaks - 1.0)))

        end_pre_tax = float(equities[-1])
        tax_owed = max(0.0, end_pre_tax - self.starting_equity) * self.costs.tax_rate
        end_after_tax = end_pre_tax - tax_owed

        n = len(ts_arr)
        if n <= MAX_BENCHMARK_POINTS - 1:
            sample_idx = np.arange(n, dtype=int)
        else:
            sample_idx = np.unique(np.linspace(0, n - 1, MAX_BENCHMARK_POINTS - 1, dtype=int))
        curve = [{"atMin": 0, "equity": round(self.starting_equity, 2)}]
        for idx in sample_idx.tolist():
            at_min = min(self.cursor_min, int(ts_arr[idx]) + 5 - self.start_ts)
            if at_min > 0:
                curve.append({"atMin": at_min, "equity": round(float(equities[idx]), 2)})

        return {
            "symbol": symbol,
            "name": name,
            "preTaxEquity": round(end_pre_tax, 6),
            "afterTaxEquity": round(end_after_tax, 6),
            "preTaxReturn": (end_pre_tax / self.starting_equity) - 1.0,
            "afterTaxReturn": (end_after_tax / self.starting_equity) - 1.0,
            "maxDrawdown": drawdown,
            "costs": round(fee + slippage, 6),
            "taxOwed": round(tax_owed, 6),
            "equityCurve": curve,
        }

    def reveal(self) -> dict[str, Any]:
        ready = data.ready_symbols()
        marks = self.current_marks(ready)
        acct = self.account(marks)

        curve_map = {at: eq for at, eq in self.equity_points}
        curve_map.setdefault(0, self.starting_equity)
        curve_map[self.cursor_min] = acct.pre_tax_equity
        sorted_curve = sorted(curve_map.items())
        max_dd = simulator.max_drawdown([eq for _, eq in sorted_curve], self.starting_equity)
        equity_curve = _downsample_curve(
            [{"atMin": at, "equity": round(eq, 2)} for at, eq in sorted_curve]
        )

        # Align Reveal after-tax basis apples-to-apples with Buy-and-Hold (mark-to-market).
        mtm_tax_owed = max(0.0, acct.pre_tax_equity - self.starting_equity) * self.costs.tax_rate
        mtm_after_tax_equity = acct.pre_tax_equity - mtm_tax_owed

        closed = self.closed_positions
        total_trades = len(closed)
        wins = sum(1 for p in closed if (p.realized_pnl or 0.0) > 0)
        losses = sum(1 for p in closed if (p.realized_pnl or 0.0) < 0)
        win_rate = (wins / total_trades) if total_trades else 0.0
        gross_wins = sum((p.realized_pnl or 0.0) for p in closed if (p.realized_pnl or 0.0) > 0)
        gross_losses = abs(
            sum((p.realized_pnl or 0.0) for p in closed if (p.realized_pnl or 0.0) < 0)
        )
        profit_factor = (gross_wins / gross_losses) if gross_losses > 0 else None

        primary_symbol = self._primary_symbol(ready) if ready else self.active_symbol
        hold_bench = self._hold_benchmark(primary_symbol) if primary_symbol in ready else None

        daily_history: dict[str, dict[str, Any]] = {}
        price_scales: dict[str, float] = {}
        for sym in ready:
            spec = data.ASSETS[sym]
            price_scales[sym] = self.raw_practice_scale(sym)
            table = data.market_bars(sym, "1d")
            if len(table.ts_min):
                start_iso = pd.Timestamp(int(table.ts_min[0]), unit="m", tz="UTC").isoformat()
                ts_list = table.ts_min.tolist()
                prices = np.round(table.ohlcv[:, :4], 4).tolist()
                vols = np.round(table.ohlcv[:, 4], 2).tolist()
                candles = [
                    [int(t), p[0], p[1], p[2], p[3], v]
                    for t, p, v in zip(ts_list, prices, vols, strict=True)
                ]
            else:
                start_iso = ""
                candles = []
            daily_history[sym] = {
                "symbol": sym,
                "name": spec.name,
                "short": spec.short,
                "start": start_iso,
                "candles": candles,
            }

        return {
            "id": self.id,
            "mode": self.mode,
            "startTs": self.start_ts,
            "endTs": self.now_ts,
            "cursorMin": self.cursor_min,
            "startDate": pd.Timestamp(self.start_ts, unit="m", tz="UTC").isoformat(),
            "endDate": pd.Timestamp(self.now_ts, unit="m", tz="UTC").isoformat(),
            "primarySymbol": primary_symbol,
            "priceScales": price_scales,
            "costs": {
                "makerFee": self.costs.maker_fee,
                "takerFee": self.costs.taker_fee,
                "slippage": self.costs.slippage,
                "taxRate": self.costs.tax_rate,
            },
            "summary": {
                "startingEquity": round(acct.starting_equity, 6),
                "preTaxEquity": round(acct.pre_tax_equity, 6),
                "afterTaxEquity": round(mtm_after_tax_equity, 6),
                "preTaxReturn": (acct.pre_tax_equity / self.starting_equity) - 1.0,
                "afterTaxReturn": (mtm_after_tax_equity / self.starting_equity) - 1.0,
                "maxDrawdown": max_dd,
                "openPositions": len(self.open_positions),
                "unrealizedPnl": round(acct.unrealized_pnl, 6),
                "totalTrades": total_trades,
                "wins": wins,
                "losses": losses,
                "winRate": win_rate,
                "profitFactor": profit_factor,
                "grossPnl": round(acct.gross_pnl, 6),
                "totalFees": round(acct.total_fees, 6),
                "totalSlippage": round(acct.total_slippage, 6),
                "netRealizedPnl": round(acct.net_realized_pnl, 6),
                "realizedTaxOwed": round(acct.tax_owed, 6),
                "taxOwed": round(mtm_tax_owed, 6),
            },
            "benchmarks": {"hold": hold_bench},
            "equityCurve": equity_curve,
            "history": daily_history,
            "positions": [
                self._serialize_position(p, marks, unscaled=True) for p in self.positions
            ],
            "orders": [self._serialize_order(o, unscaled=True) for o in self.orders],
        }


def load(db: sqlite3.Connection, session_id: str, *, include_equity: bool = False) -> Session:
    row = db.execute("SELECT * FROM sessions WHERE id = ?", (session_id,)).fetchone()
    if row is None:
        raise NotFoundError("This session does not exist.")
    order_rows = db.execute(
        "SELECT * FROM orders WHERE session_id = ? ORDER BY created_min, rowid",
        (session_id,),
    ).fetchall()
    pos_rows = db.execute(
        "SELECT * FROM positions WHERE session_id = ? ORDER BY opened_min, rowid",
        (session_id,),
    ).fetchall()
    eq_points: list[tuple[int, float]] = []
    if include_equity:
        eq_rows = db.execute(
            "SELECT at_min, equity FROM equity_points WHERE session_id = ? ORDER BY at_min",
            (session_id,),
        ).fetchall()
        eq_points = [(int(r["at_min"]), float(r["equity"])) for r in eq_rows]
    return Session(
        row,
        [_row_to_order(r) for r in order_rows],
        [_row_to_position(r) for r in pos_rows],
        eq_points,
    )


def load_open(db: sqlite3.Connection, session_id: str) -> Session:
    session = load(db, session_id)
    if session.ended:
        raise ConflictError("This session has already ended.")
    return session


def list_markets() -> list[dict[str, Any]]:
    items: list[dict[str, Any]] = []
    for symbol, spec in data.ASSETS.items():
        ready = data.is_ready(symbol)
        first_ts: int | None = None
        last_ts: int | None = None
        last_close: float | None = None
        if ready:
            table = data.market_bars(symbol, "5m")
            if len(table.ts_min):
                first_ts = int(table.ts_min[0])
                last_ts = int(table.ts_min[-1]) + 5
                last_close = round(float(table.ohlcv[-1, 3]), 6)
        items.append(
            {
                "symbol": spec.symbol,
                "name": spec.name,
                "short": spec.short,
                "source": spec.source,
                "decimals": spec.decimals,
                "is24_7": spec.is_24_7,
                "ready": ready,
                "firstTs": first_ts,
                "lastTs": last_ts,
                "lastClose": last_close,
            }
        )
    return items


def preview_market(
    symbol: str,
    tf: Timeframe = "1d",
    before: int | None = None,
    limit: int = 600,
) -> dict[str, Any]:
    _require_ready_symbol(symbol)
    table = data.market_bars(symbol, tf)
    end_idx = (
        len(table.ts_min)
        if before is None
        else int(np.searchsorted(table.ts_min, before, side="left"))
    )
    start_idx = max(0, end_idx - limit)
    ts_slice = table.ts_min[start_idx:end_idx]
    ohlcv_slice = table.ohlcv[start_idx:end_idx]
    prices = np.round(ohlcv_slice[:, :4], 8).tolist() if len(ohlcv_slice) else []
    vols = np.round(ohlcv_slice[:, 4], 4).tolist() if len(ohlcv_slice) else []
    candles = [
        [int(t), p[0], p[1], p[2], p[3], v]
        for t, p, v in zip(ts_slice.tolist(), prices, vols, strict=True)
    ]
    base_5m = data.market_bars(symbol, "5m")
    return {
        "symbol": symbol,
        "tf": tf,
        "candles": candles,
        "hasMoreBefore": start_idx > 0,
        "firstTs": int(base_5m.ts_min[0]) if len(base_5m.ts_min) else None,
        "lastTs": (int(base_5m.ts_min[-1]) + 5) if len(base_5m.ts_min) else None,
    }


def market_history() -> list[dict[str, Any]]:
    result: list[dict[str, Any]] = []
    for symbol in data.ready_symbols():
        spec = data.ASSETS[symbol]
        daily_df = data.daily(symbol)
        if daily_df.empty:
            continue
        weekly = daily_df["close"].iloc[::7]
        result.append(
            {
                "symbol": symbol,
                "name": spec.name,
                "short": spec.short,
                "asset": spec.name,
                "start": weekly.index[0].isoformat(),
                "closes": weekly.round(2).tolist(),
            }
        )
    return result


def list_sessions(db: sqlite3.Connection) -> list[dict[str, Any]]:
    rows = db.execute("SELECT id FROM sessions ORDER BY created DESC, rowid DESC").fetchall()
    return [load(db, str(row["id"])).summary() for row in rows]


def create_session(
    db: sqlite3.Connection,
    *,
    mode: SessionMode = "practice",
    symbol: str | None = None,
    start_ts: int | None = None,
    tf: Timeframe | None = None,
    maker_fee: float | None = None,
    taker_fee: float | None = None,
    slippage: float | None = None,
    tax_rate: float | None = None,
) -> dict[str, Any]:
    ready = data.ready_symbols()
    if not ready:
        raise ConflictError("No market datasets are ready yet. Sync market data first.")

    if symbol is not None:
        _require_ready_symbol(symbol)
        active_symbol = symbol
    else:
        active_symbol = ready[0]

    defaults = Costs()
    costs = Costs(
        maker_fee=defaults.maker_fee if maker_fee is None else maker_fee,
        taker_fee=defaults.taker_fee if taker_fee is None else taker_fee,
        slippage=defaults.slippage if slippage is None else slippage,
        tax_rate=defaults.tax_rate if tax_rate is None else tax_rate,
    )

    if mode == "practice":
        try:
            chosen_start = pick_practice_start(ready)
        except ValueError as exc:
            raise ConflictError(str(exc)) from exc
        active_tf: Timeframe = tf or "5m"
    else:
        try:
            chosen_start = _clamp_replay_start(start_ts, ready)
        except ValueError as exc:
            raise ConflictError(str(exc)) from exc
        active_tf = tf or "5m"

    session_id = secrets.token_urlsafe(8)
    db.execute(
        """
        INSERT INTO sessions (
            id, mode, start_ts, cursor_min, active_symbol, active_tf,
            maker_fee, taker_fee, slippage, tax_rate, starting_equity, free_cash
        ) VALUES (?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?)
        """,
        (
            session_id,
            mode,
            chosen_start,
            active_symbol,
            active_tf,
            costs.maker_fee,
            costs.taker_fee,
            costs.slippage,
            costs.tax_rate,
            STARTING_EQUITY,
            STARTING_EQUITY,
        ),
    )
    _upsert_equity_point(db, session_id, 0, STARTING_EQUITY)
    return load(db, session_id).state()


def update_view(
    db: sqlite3.Connection,
    session_id: str,
    *,
    active_symbol: str | None = None,
    active_tf: Timeframe | None = None,
    maker_fee: float | None = None,
    taker_fee: float | None = None,
    slippage: float | None = None,
    tax_rate: float | None = None,
) -> dict[str, Any]:
    session = load_open(db, session_id)
    if active_symbol is not None:
        _require_ready_symbol(active_symbol)
    db.execute(
        """
        UPDATE sessions
        SET active_symbol = ?, active_tf = ?,
            maker_fee = ?, taker_fee = ?, slippage = ?, tax_rate = ?
        WHERE id = ?
        """,
        (
            session.active_symbol if active_symbol is None else active_symbol,
            session.active_tf if active_tf is None else active_tf,
            session.costs.maker_fee if maker_fee is None else maker_fee,
            session.costs.taker_fee if taker_fee is None else taker_fee,
            session.costs.slippage if slippage is None else slippage,
            session.costs.tax_rate if tax_rate is None else tax_rate,
            session_id,
        ),
    )
    return load(db, session_id).state()


def _has_24_7_exposure(session: Session) -> bool:
    for pos in session.open_positions:
        if data.ASSETS[pos.symbol].is_24_7:
            return True
    for order in session.pending_orders:
        if data.ASSETS[order.symbol].is_24_7:
            return True
    return False


def advance(
    db: sqlite3.Connection,
    session_id: str,
    *,
    step_candles: int = 1,
    tf: Timeframe | None = None,
    to_min: int | None = None,
    skip_closed: bool = False,
) -> dict[str, Any]:
    session = load_open(db, session_id)
    ready = data.ready_symbols()
    _, max_ts = data.common_bounds(ready)
    now_ts = session.now_ts

    if now_ts >= max_ts:
        return session.state(events=[], skipped_closed=False)

    if to_min is not None:
        target_ts = max(now_ts, min(max_ts, session.start_ts + to_min))
    else:
        step = data.TF_MINUTES[tf or session.active_tf]
        target_ts = min(max_ts, ((now_ts // step) + step_candles) * step)

    skipped_closed = False
    active_spec = data.ASSETS[session.active_symbol]
    if not active_spec.is_24_7:
        has_bars = len(data.slice_5m_range(session.active_symbol, now_ts, target_ts)[0]) > 0
        explicit_skip = skip_closed and (
            not _is_market_tradable(session.active_symbol, now_ts) or not has_bars
        )
        auto_skip = to_min is None and not has_bars and not _has_24_7_exposure(session)
        if explicit_skip or auto_skip:
            nxt = data.next_open_ts(session.active_symbol, now_ts - 5)
            target_ts = min(max_ts, nxt + 5) if nxt is not None else max_ts
            skipped_closed = target_ts > now_ts

    if target_ts <= now_ts:
        return session.state(events=[], skipped_closed=False)

    initial_marks = session.current_marks(ready)
    result = simulator.step_range(
        start_ts=session.start_ts,
        prev_ts=now_ts,
        new_ts=target_ts,
        free_cash=session.free_cash,
        open_positions=session.open_positions,
        pending_orders=session.pending_orders,
        costs=session.costs,
        marks=initial_marks,
    )

    new_cursor_min = target_ts - session.start_ts
    db.execute(
        "UPDATE sessions SET cursor_min = ?, free_cash = ? WHERE id = ?",
        (new_cursor_min, result.free_cash, session_id),
    )
    for filled in result.filled_orders:
        db.execute(
            "UPDATE orders SET status = 'filled', filled_min = ? WHERE id = ?",
            (filled.filled_min, filled.id),
        )
    for created in result.created_positions:
        _insert_position(db, session_id, created)
    for updated in result.updated_positions:
        _update_closed_position(db, updated)

    for at_min, eq in result.equity_checkpoints:
        _upsert_equity_point(db, session_id, at_min, eq)

    reloaded = load(db, session_id)
    final_acct = reloaded.account()
    _upsert_equity_point(db, session_id, new_cursor_min, final_acct.pre_tax_equity)
    return reloaded.state(events=result.events, skipped_closed=skipped_closed)


def cut(db: sqlite3.Connection, session_id: str, start_ts: int) -> dict[str, Any]:
    session = load_open(db, session_id)
    if session.mode != "replay":
        raise ConflictError("Replay cut is only allowed in Replay mode.")
    ready = data.ready_symbols()
    clamped = _clamp_replay_start(start_ts, ready)

    db.execute(
        "UPDATE sessions SET start_ts = ?, cursor_min = 0, free_cash = starting_equity WHERE id = ?",
        (clamped, session_id),
    )
    db.execute("DELETE FROM positions WHERE session_id = ?", (session_id,))
    db.execute("DELETE FROM orders WHERE session_id = ?", (session_id,))
    db.execute("DELETE FROM equity_points WHERE session_id = ?", (session_id,))
    _upsert_equity_point(db, session_id, 0, session.starting_equity)
    return load(db, session_id).state()


def _unscale_price(value: float | None, scale: float, label: str) -> float | None:
    if value is None:
        return None
    if not math.isfinite(value):
        raise ConflictError(f"{label} must be a finite number.")
    unscaled = value / scale
    if not math.isfinite(unscaled):
        raise ConflictError(f"{label} is out of valid numeric range.")
    return unscaled


def place_order(
    db: sqlite3.Connection,
    session_id: str,
    *,
    symbol: str,
    side: Side,
    order_type: OrderType,
    margin: float,
    leverage: float,
    limit_price: float | None = None,
    tp_price: float | None = None,
    sl_price: float | None = None,
    note: str = "",
) -> dict[str, Any]:
    session = load_open(db, session_id)
    _require_ready_symbol(symbol)

    try:
        simulator.validate_direction(symbol, side, session.open_positions, session.pending_orders)
    except ValueError as exc:
        raise ConflictError(str(exc)) from exc

    scale = session.price_scale(symbol)
    real_limit = _unscale_price(limit_price, scale, "Limit price")
    real_tp = _unscale_price(tp_price, scale, "Take profit price")
    real_sl = _unscale_price(sl_price, scale, "Stop loss price")
    clean_note = note.strip()

    if order_type == "market":
        if not _is_market_tradable(symbol, session.now_ts):
            raise ConflictError(
                f"{data.ASSETS[symbol].name} is currently closed. Place a limit order instead."
            )
        mark = data.last_close_before(symbol, session.now_ts)
        if mark is None:
            raise ConflictError(f"No revealed price available for {symbol}.")
        try:
            order, pos, new_free_cash = simulator.open_market_position(
                symbol=symbol,
                side=side,
                margin=margin,
                leverage=leverage,
                mark_price=mark,
                opened_min=session.cursor_min,
                free_cash=session.free_cash,
                costs=session.costs,
                tp_price=real_tp,
                sl_price=real_sl,
                note=clean_note,
            )
        except ValueError as exc:
            raise ConflictError(str(exc)) from exc

        _insert_order(db, session_id, order)
        _insert_position(db, session_id, pos)
        db.execute("UPDATE sessions SET free_cash = ? WHERE id = ?", (new_free_cash, session_id))
        reloaded = load(db, session_id)
        acct = reloaded.account()
        _upsert_equity_point(db, session_id, reloaded.cursor_min, acct.pre_tax_equity)
        marks = reloaded.current_marks()
        state = reloaded.state()
        state["order"] = reloaded._serialize_order(order)
        state["position"] = reloaded._serialize_position(pos, marks)
        return state

    if real_limit is None:
        raise ConflictError("Limit orders require a limitPrice.")
    try:
        order, new_free_cash = simulator.place_limit_order(
            symbol=symbol,
            side=side,
            margin=margin,
            leverage=leverage,
            limit_price=real_limit,
            created_min=session.cursor_min,
            free_cash=session.free_cash,
            tp_price=real_tp,
            sl_price=real_sl,
            note=clean_note,
        )
    except ValueError as exc:
        raise ConflictError(str(exc)) from exc

    _insert_order(db, session_id, order)
    db.execute("UPDATE sessions SET free_cash = ? WHERE id = ?", (new_free_cash, session_id))
    reloaded = load(db, session_id)
    state = reloaded.state()
    state["order"] = reloaded._serialize_order(order)
    return state


def update_order(
    db: sqlite3.Connection,
    session_id: str,
    order_id: str,
    *,
    limit_price: float | None = None,
    tp_price: float | None = None,
    sl_price: float | None = None,
    clear_tp: bool = False,
    clear_sl: bool = False,
    note: str | None = None,
) -> dict[str, Any]:
    session = load_open(db, session_id)
    target = next((o for o in session.orders if o.id == order_id), None)
    if target is None:
        raise NotFoundError("This order does not exist.")
    if target.status != "pending":
        raise ConflictError("Only pending limit orders can be edited.")

    scale = session.price_scale(target.symbol)
    new_limit = (
        target.limit_price
        if limit_price is None
        else _unscale_price(limit_price, scale, "Limit price")
    )
    if new_limit is None or new_limit <= 0:
        raise ConflictError("Limit price must be positive.")

    new_tp = (
        None
        if clear_tp
        else (
            target.tp_price
            if tp_price is None
            else _unscale_price(tp_price, scale, "Take profit price")
        )
    )
    new_sl = (
        None
        if clear_sl
        else (
            target.sl_price
            if sl_price is None
            else _unscale_price(sl_price, scale, "Stop loss price")
        )
    )
    new_note = target.note if note is None else note.strip()

    try:
        simulator.validate_tp_sl(target.side, new_limit, new_tp, new_sl)
    except ValueError as exc:
        raise ConflictError(str(exc)) from exc

    db.execute(
        "UPDATE orders SET limit_price = ?, tp_price = ?, sl_price = ?, note = ? WHERE id = ?",
        (new_limit, new_tp, new_sl, new_note, order_id),
    )
    reloaded = load(db, session_id)
    updated = next(o for o in reloaded.orders if o.id == order_id)
    state = reloaded.state()
    state["order"] = reloaded._serialize_order(updated)
    return state


def cancel_order(db: sqlite3.Connection, session_id: str, order_id: str) -> dict[str, Any]:
    session = load_open(db, session_id)
    target = next((o for o in session.orders if o.id == order_id), None)
    if target is None:
        raise NotFoundError("This order does not exist.")
    if target.status != "pending":
        raise ConflictError("Only pending orders can be cancelled.")

    _, new_free_cash = simulator.cancel_limit_order(target, session.free_cash)
    db.execute("UPDATE orders SET status = 'cancelled' WHERE id = ?", (order_id,))
    db.execute("UPDATE sessions SET free_cash = ? WHERE id = ?", (new_free_cash, session_id))
    return load(db, session_id).state()


def update_position(
    db: sqlite3.Connection,
    session_id: str,
    position_id: str,
    *,
    tp_price: float | None = None,
    sl_price: float | None = None,
    clear_tp: bool = False,
    clear_sl: bool = False,
    note: str | None = None,
) -> dict[str, Any]:
    session = load_open(db, session_id)
    target = next((p for p in session.positions if p.id == position_id), None)
    if target is None:
        raise NotFoundError("This position does not exist.")
    if target.status != "open":
        raise ConflictError("Only open positions can be edited.")

    scale = session.price_scale(target.symbol)
    new_tp = (
        None
        if clear_tp
        else (
            target.tp_price
            if tp_price is None
            else _unscale_price(tp_price, scale, "Take profit price")
        )
    )
    new_sl = (
        None
        if clear_sl
        else (
            target.sl_price
            if sl_price is None
            else _unscale_price(sl_price, scale, "Stop loss price")
        )
    )
    new_note = target.note if note is None else note.strip()

    check_tp = new_tp if (tp_price is not None and not clear_tp) else None
    check_sl = new_sl if (sl_price is not None and not clear_sl) else None
    if check_tp is not None or check_sl is not None:
        ref_price = data.last_close_before(target.symbol, session.now_ts) or target.entry_price
        try:
            simulator.validate_tp_sl(target.side, ref_price, check_tp, check_sl)
        except ValueError as exc:
            raise ConflictError(str(exc)) from exc

    db.execute(
        "UPDATE positions SET tp_price = ?, sl_price = ?, note = ? WHERE id = ?",
        (new_tp, new_sl, new_note, position_id),
    )
    reloaded = load(db, session_id)
    updated = next(p for p in reloaded.positions if p.id == position_id)
    marks = reloaded.current_marks()
    state = reloaded.state()
    state["position"] = reloaded._serialize_position(updated, marks)
    return state


def close_position_manual(
    db: sqlite3.Connection, session_id: str, position_id: str
) -> dict[str, Any]:
    session = load_open(db, session_id)
    target = next((p for p in session.positions if p.id == position_id), None)
    if target is None:
        raise NotFoundError("This position does not exist.")
    if target.status != "open":
        raise ConflictError("Position is already closed.")
    if not _is_market_tradable(target.symbol, session.now_ts):
        raise ConflictError(
            f"{data.ASSETS[target.symbol].name} is currently closed; cannot close manually."
        )
    mark = data.last_close_before(target.symbol, session.now_ts)
    if mark is None:
        raise ConflictError(f"No revealed price available for {target.symbol}.")

    closed, returned_cash = simulator.close_position(
        target,
        mark,
        reason="manual",
        closed_min=session.cursor_min,
        costs=session.costs,
    )
    _update_closed_position(db, closed)
    db.execute(
        "UPDATE sessions SET free_cash = ? WHERE id = ?",
        (session.free_cash + returned_cash, session_id),
    )
    reloaded = load(db, session_id)
    acct = reloaded.account()
    _upsert_equity_point(db, session_id, reloaded.cursor_min, acct.pre_tax_equity)
    marks = reloaded.current_marks()
    state = reloaded.state()
    state["position"] = reloaded._serialize_position(closed, marks)
    return state


def review_position(
    db: sqlite3.Connection, session_id: str, position_id: str, again: bool
) -> dict[str, Any]:
    session = load(db, session_id)
    if not session.ended:
        raise ConflictError("End the session before reviewing trades.")
    changed = db.execute(
        "UPDATE positions SET again = ? WHERE id = ? AND session_id = ?",
        (1 if again else 0, position_id, session_id),
    ).rowcount
    if not changed:
        raise NotFoundError("This position does not exist.")
    return {"id": position_id, "again": again}


def _is_number(value: Any) -> bool:
    return isinstance(value, int | float) and not isinstance(value, bool)


def _require_finite_json(value: Any, label: str) -> None:
    if _is_number(value):
        if not math.isfinite(value):
            raise ConflictError(f"{label} must contain only finite numbers.")
        return
    if isinstance(value, dict):
        for v in value.values():
            _require_finite_json(v, label)
    elif isinstance(value, list):
        for item in value:
            _require_finite_json(item, label)


def _points_to_storage(
    points: Sequence[dict[str, Any]], start_ts: int, scale: float
) -> list[dict[str, Any]]:
    stored: list[dict[str, Any]] = []
    for pt in points:
        item = dict(pt)
        _require_finite_json(item, "Drawing point")
        if "time" in item and _is_number(item["time"]):
            stored_time = item["time"] + start_ts
            if not math.isfinite(stored_time):
                raise ConflictError("Drawing point time is out of valid numeric range.")
            item["time"] = stored_time
        if "price" in item and _is_number(item["price"]):
            stored_price = item["price"] / scale
            if not math.isfinite(stored_price):
                raise ConflictError("Drawing point price is out of valid numeric range.")
            item["price"] = stored_price
        stored.append(item)
    return stored


def _points_from_storage(
    points: Sequence[dict[str, Any]], start_ts: int, scale: float
) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    for pt in points:
        item = dict(pt)
        if "time" in item and _is_number(item["time"]):
            item["time"] = item["time"] - start_ts
        if "price" in item and _is_number(item["price"]):
            item["price"] = round(item["price"] * scale, 8)
        out.append(item)
    return out


def _serialize_drawing(row: sqlite3.Row, session: Session) -> dict[str, Any]:
    symbol = str(row["symbol"])
    scale = session.price_scale(symbol)
    raw_points = json.loads(str(row["points_json"]))
    style = json.loads(str(row["style_json"]))
    return {
        "id": str(row["id"]),
        "symbol": symbol,
        "tool": str(row["tool"]),
        "points": _points_from_storage(raw_points, session.start_ts, scale),
        "style": style,
        "createdAt": str(row["created_at"]),
        "updatedAt": str(row["updated_at"]),
    }


def list_drawings(
    db: sqlite3.Connection, session_id: str, symbol: str | None = None
) -> list[dict[str, Any]]:
    session = load(db, session_id)
    if symbol is not None:
        _require_ready_symbol(symbol)
        rows = db.execute(
            "SELECT * FROM drawings WHERE session_id = ? AND symbol = ? ORDER BY created_at, rowid",
            (session_id, symbol),
        ).fetchall()
    else:
        rows = db.execute(
            "SELECT * FROM drawings WHERE session_id = ? ORDER BY created_at, rowid",
            (session_id,),
        ).fetchall()
    return [_serialize_drawing(r, session) for r in rows]


def create_drawing(
    db: sqlite3.Connection,
    session_id: str,
    *,
    symbol: str,
    tool: str,
    points: Sequence[dict[str, Any]],
    style: dict[str, Any],
) -> dict[str, Any]:
    session = load_open(db, session_id)
    _require_ready_symbol(symbol)
    scale = session.price_scale(symbol)
    stored_points = _points_to_storage(points, session.start_ts, scale)
    _require_finite_json(style, "Drawing style")
    drawing_id = secrets.token_urlsafe(8)
    db.execute(
        """
        INSERT INTO drawings (id, session_id, symbol, tool, points_json, style_json)
        VALUES (?, ?, ?, ?, ?, ?)
        """,
        (
            drawing_id,
            session_id,
            symbol,
            tool,
            json.dumps(stored_points, allow_nan=False),
            json.dumps(style, allow_nan=False),
        ),
    )
    row = db.execute("SELECT * FROM drawings WHERE id = ?", (drawing_id,)).fetchone()
    return _serialize_drawing(row, session)


def update_drawing(
    db: sqlite3.Connection,
    session_id: str,
    drawing_id: str,
    *,
    tool: str | None = None,
    points: Sequence[dict[str, Any]] | None = None,
    style: dict[str, Any] | None = None,
) -> dict[str, Any]:
    session = load_open(db, session_id)
    row = db.execute(
        "SELECT * FROM drawings WHERE id = ? AND session_id = ?",
        (drawing_id, session_id),
    ).fetchone()
    if row is None:
        raise NotFoundError("This drawing does not exist.")
    symbol = str(row["symbol"])
    _require_ready_symbol(symbol)
    scale = session.price_scale(symbol)
    new_tool = str(row["tool"]) if tool is None else tool
    new_points_json = (
        str(row["points_json"])
        if points is None
        else json.dumps(_points_to_storage(points, session.start_ts, scale), allow_nan=False)
    )
    if style is not None:
        _require_finite_json(style, "Drawing style")
    new_style_json = str(row["style_json"]) if style is None else json.dumps(style, allow_nan=False)
    db.execute(
        """
        UPDATE drawings
        SET tool = ?, points_json = ?, style_json = ?, updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
        """,
        (new_tool, new_points_json, new_style_json, drawing_id),
    )
    updated = db.execute("SELECT * FROM drawings WHERE id = ?", (drawing_id,)).fetchone()
    return _serialize_drawing(updated, session)


def delete_drawing(db: sqlite3.Connection, session_id: str, drawing_id: str) -> dict[str, str]:
    load_open(db, session_id)
    changed = db.execute(
        "DELETE FROM drawings WHERE id = ? AND session_id = ?",
        (drawing_id, session_id),
    ).rowcount
    if not changed:
        raise NotFoundError("This drawing does not exist.")
    return {"deleted": drawing_id}


def clear_drawings(db: sqlite3.Connection, session_id: str, symbol: str) -> dict[str, Any]:
    load_open(db, session_id)
    _require_known_symbol(symbol)
    changed = db.execute(
        "DELETE FROM drawings WHERE session_id = ? AND symbol = ?",
        (session_id, symbol),
    ).rowcount
    return {"deleted": changed, "symbol": symbol}


def end_session(db: sqlite3.Connection, session_id: str) -> dict[str, Any]:
    session = load(db, session_id)
    if not session.ended:
        acct = session.account()
        _upsert_equity_point(db, session_id, session.cursor_min, acct.pre_tax_equity)
        db.execute(
            "UPDATE sessions SET ended = CURRENT_TIMESTAMP WHERE id = ? AND ended IS NULL",
            (session_id,),
        )
    return load(db, session_id, include_equity=True).reveal()


def reveal_session(db: sqlite3.Connection, session_id: str) -> dict[str, Any]:
    session = load(db, session_id, include_equity=True)
    if not session.ended:
        raise ConflictError("End the session before revealing it.")
    return session.reveal()
