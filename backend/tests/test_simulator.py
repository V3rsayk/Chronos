from collections.abc import Mapping, Sequence
from pathlib import Path

import numpy as np
import pytest

from chronos import data
from chronos.simulator import (
    MAINTENANCE_RATE,
    STARTING_EQUITY,
    Costs,
    Order,
    Position,
    account_summary,
    cancel_limit_order,
    close_position,
    compute_liquidation,
    max_drawdown,
    open_market_position,
    place_limit_order,
    pre_tax_equity,
    step_range,
    unrealized_pnl,
    validate_direction,
    validate_tp_sl,
)
from tests.conftest import build_synthetic_markets

FREE = Costs(maker_fee=0.0, taker_fee=0.0, slippage=0.0, tax_rate=0.0)
REALISTIC = Costs(maker_fee=0.0002, taker_fee=0.0005, slippage=0.0005, tax_rate=0.25)


def _bars(rows: list[tuple[int, float, float, float, float]]) -> tuple[np.ndarray, np.ndarray]:
    ts = np.array([r[0] for r in rows], dtype=np.int64)
    ohlcv = np.array([[r[1], r[2], r[3], r[4], 10.0] for r in rows], dtype=np.float64)
    return ts, ohlcv


def assert_conservation(
    *,
    starting_equity: float,
    free_cash: float,
    open_positions: Sequence[Position],
    closed_positions: Sequence[Position],
    pending_orders: Sequence[Order],
    marks: Mapping[str, float],
    costs: Costs,
) -> None:
    assert free_cash >= -1e-9
    summary = account_summary(
        starting_equity=starting_equity,
        free_cash=free_cash,
        open_positions=open_positions,
        closed_positions=closed_positions,
        pending_orders=pending_orders,
        marks=marks,
        costs=costs,
    )
    direct = pre_tax_equity(free_cash, open_positions, pending_orders, marks)
    assert summary.pre_tax_equity == pytest.approx(direct, abs=1e-6)

    reconstructed = (
        starting_equity
        + sum(p.realized_pnl or 0.0 for p in closed_positions)
        + sum(unrealized_pnl(p, marks[p.symbol]) - p.entry_fee for p in open_positions)
    )
    assert summary.pre_tax_equity == pytest.approx(reconstructed, abs=1e-6)
    expected_tax = max(0.0, summary.net_realized_pnl) * costs.tax_rate
    assert summary.tax_owed == pytest.approx(expected_tax, abs=1e-6)
    assert summary.after_tax_equity == pytest.approx(
        summary.pre_tax_equity - expected_tax, abs=1e-6
    )


def test_max_drawdown() -> None:
    assert max_drawdown([11_000, 5_500, 12_000]) == pytest.approx(-0.5)


def test_liquidation_tp_sl_and_direction_validation() -> None:
    assert compute_liquidation("long", 100.0, 10.0) == pytest.approx(
        100.0 * (1.0 - 0.1 + MAINTENANCE_RATE)
    )
    assert compute_liquidation("short", 100.0, 10.0) == pytest.approx(
        100.0 * (1.0 + 0.1 - MAINTENANCE_RATE)
    )
    assert compute_liquidation("long", 100.0, 1.0) == pytest.approx(100.0 * MAINTENANCE_RATE)
    assert compute_liquidation("short", 100.0, 50.0) == pytest.approx(
        100.0 * (1.0 + 0.02 - MAINTENANCE_RATE)
    )

    validate_tp_sl("long", 100.0, 110.0, 95.0)
    validate_tp_sl("short", 100.0, 90.0, 105.0)
    for args in [
        ("long", 100.0, 100.0, None),
        ("long", 100.0, None, 100.0),
        ("short", 100.0, 100.0, None),
        ("short", 100.0, None, 100.0),
        ("long", 100.0, -10.0, None),
        ("long", 0.0, 110.0, 90.0),
    ]:
        with pytest.raises(ValueError):
            validate_tp_sl(*args)  # type: ignore[arg-type]

    _, long_pos, cash = open_market_position(
        symbol="BTCUSDT",
        side="long",
        margin=1000.0,
        leverage=5.0,
        mark_price=100.0,
        opened_min=0,
        free_cash=STARTING_EQUITY,
        costs=FREE,
    )
    short_limit, _ = place_limit_order(
        symbol="XAUUSD",
        side="short",
        margin=500.0,
        leverage=2.0,
        limit_price=2000.0,
        created_min=0,
        free_cash=cash,
    )

    # Same direction stacking & opposite direction on different markets are allowed.
    validate_direction("BTCUSDT", "long", [long_pos], [short_limit])
    validate_direction("XAUUSD", "short", [long_pos], [short_limit])
    validate_direction("ETHUSDT", "short", [long_pos], [short_limit])

    # Opposite direction against open position or pending limit on same market is rejected.
    with pytest.raises(ValueError, match="position"):
        validate_direction("BTCUSDT", "short", [long_pos], [short_limit])
    with pytest.raises(ValueError, match="limit"):
        validate_direction("XAUUSD", "long", [long_pos], [short_limit])


def test_market_long_and_short_pnl_roe_loss_cap_and_conservation() -> None:
    cash = STARTING_EQUITY
    closed: list[Position] = []

    _, long_pos, cash = open_market_position(
        symbol="BTCUSDT",
        side="long",
        margin=1000.0,
        leverage=10.0,
        mark_price=100.0,
        opened_min=0,
        free_cash=cash,
        costs=REALISTIC,
    )
    assert long_pos.entry_price == pytest.approx(100.05)
    assert long_pos.entry_fee == pytest.approx(10_000.0 * 0.0005)
    assert long_pos.entry_slippage == pytest.approx(0.05 * long_pos.qty)
    assert cash == pytest.approx(STARTING_EQUITY - 1000.0 - 5.0)
    assert_conservation(
        starting_equity=STARTING_EQUITY,
        free_cash=cash,
        open_positions=[long_pos],
        closed_positions=closed,
        pending_orders=[],
        marks={"BTCUSDT": 100.0},
        costs=REALISTIC,
    )

    # Loss cap prevents unrealized PnL from going below -margin.
    assert unrealized_pnl(long_pos, 50.0) == pytest.approx(-1000.0)

    # Open a short on another market simultaneously.
    _, short_pos, cash = open_market_position(
        symbol="XAUUSD",
        side="short",
        margin=2000.0,
        leverage=5.0,
        mark_price=2000.0,
        opened_min=5,
        free_cash=cash,
        costs=REALISTIC,
    )
    assert short_pos.entry_price == pytest.approx(2000.0 * 0.9995)
    marks = {"BTCUSDT": 110.0, "XAUUSD": 1900.0}
    assert unrealized_pnl(long_pos, 110.0) > 900.0
    assert unrealized_pnl(short_pos, 1900.0) > 490.0
    assert_conservation(
        starting_equity=STARTING_EQUITY,
        free_cash=cash,
        open_positions=[long_pos, short_pos],
        closed_positions=closed,
        pending_orders=[],
        marks=marks,
        costs=REALISTIC,
    )

    # Insufficient free cash for margin + entry fee is rejected cleanly.
    with pytest.raises(ValueError, match="Insufficient free cash"):
        open_market_position(
            symbol="BTCUSDT",
            side="long",
            margin=cash,
            leverage=5.0,
            mark_price=110.0,
            opened_min=10,
            free_cash=cash,
            costs=REALISTIC,
        )

    # Close long via TP (maker fee, zero slippage) and short manually (taker fee + slippage).
    closed_long, ret_long = close_position(
        long_pos, 110.0, reason="tp", closed_min=15, costs=REALISTIC
    )
    cash += ret_long
    closed.append(closed_long)
    assert closed_long.exit_price == pytest.approx(110.0)
    assert closed_long.exit_slippage == 0.0
    assert closed_long.exit_fee == pytest.approx(long_pos.qty * 110.0 * REALISTIC.maker_fee)

    closed_short, ret_short = close_position(
        short_pos, 1900.0, reason="manual", closed_min=20, costs=REALISTIC
    )
    cash += ret_short
    closed.append(closed_short)
    assert closed_short.exit_price == pytest.approx(1900.0 * (1.0 + REALISTIC.slippage))
    assert closed_short.exit_slippage == pytest.approx(
        abs(closed_short.exit_price - 1900.0) * short_pos.qty
    )
    assert closed_short.exit_fee == pytest.approx(
        short_pos.qty * closed_short.exit_price * REALISTIC.taker_fee
    )

    assert_conservation(
        starting_equity=STARTING_EQUITY,
        free_cash=cash,
        open_positions=[],
        closed_positions=closed,
        pending_orders=[],
        marks=marks,
        costs=REALISTIC,
    )


def test_capital_gains_tax_offset_and_zero_floor() -> None:
    cash = STARTING_EQUITY
    closed: list[Position] = []

    # 1. Winning trade (+1000 gross, 0 fees) -> tax owed = 250, after-tax = 10,750.
    tax_only = Costs(maker_fee=0.0, taker_fee=0.0, slippage=0.0, tax_rate=0.25)
    _, win_pos, cash = open_market_position(
        symbol="BTCUSDT",
        side="long",
        margin=1000.0,
        leverage=10.0,
        mark_price=100.0,
        opened_min=0,
        free_cash=cash,
        costs=tax_only,
    )
    closed_win, ret = close_position(win_pos, 110.0, reason="tp", closed_min=5, costs=tax_only)
    cash += ret
    closed.append(closed_win)

    s1 = account_summary(
        starting_equity=STARTING_EQUITY,
        free_cash=cash,
        open_positions=[],
        closed_positions=closed,
        pending_orders=[],
        marks={"BTCUSDT": 110.0},
        costs=tax_only,
    )
    assert s1.net_realized_pnl == pytest.approx(1000.0)
    assert s1.tax_owed == pytest.approx(250.0)
    assert s1.pre_tax_equity == pytest.approx(11_000.0)
    assert s1.after_tax_equity == pytest.approx(10_750.0)

    # 2. Subsequent losing trade (-600) offsets gain -> net = +400, tax = 100.
    _, loss1, cash = open_market_position(
        symbol="BTCUSDT",
        side="long",
        margin=1000.0,
        leverage=10.0,
        mark_price=100.0,
        opened_min=10,
        free_cash=cash,
        costs=tax_only,
    )
    closed_loss1, ret = close_position(loss1, 94.0, reason="sl", closed_min=15, costs=tax_only)
    cash += ret
    closed.append(closed_loss1)

    s2 = account_summary(
        starting_equity=STARTING_EQUITY,
        free_cash=cash,
        open_positions=[],
        closed_positions=closed,
        pending_orders=[],
        marks={"BTCUSDT": 94.0},
        costs=tax_only,
    )
    assert s2.net_realized_pnl == pytest.approx(400.0)
    assert s2.tax_owed == pytest.approx(100.0)
    assert s2.after_tax_equity == pytest.approx(10_300.0)

    # 3. Another losing trade (-700) makes net negative (-300) -> tax = $0.
    _, loss2, cash = open_market_position(
        symbol="BTCUSDT",
        side="long",
        margin=1000.0,
        leverage=10.0,
        mark_price=100.0,
        opened_min=20,
        free_cash=cash,
        costs=tax_only,
    )
    closed_loss2, ret = close_position(loss2, 93.0, reason="sl", closed_min=25, costs=tax_only)
    cash += ret
    closed.append(closed_loss2)

    s3 = account_summary(
        starting_equity=STARTING_EQUITY,
        free_cash=cash,
        open_positions=[],
        closed_positions=closed,
        pending_orders=[],
        marks={"BTCUSDT": 93.0},
        costs=tax_only,
    )
    assert s3.net_realized_pnl == pytest.approx(-300.0)
    assert s3.tax_owed == 0.0
    assert s3.after_tax_equity == pytest.approx(s3.pre_tax_equity)
    assert_conservation(
        starting_equity=STARTING_EQUITY,
        free_cash=cash,
        open_positions=[],
        closed_positions=closed,
        pending_orders=[],
        marks={"BTCUSDT": 93.0},
        costs=tax_only,
    )


def test_limit_reservation_cancel_open_gap_fill_and_zero_cash_fee_shortfall() -> None:
    # Reserve full starting equity into a limit order so free_cash == 0 when it fills.
    order_a, cash = place_limit_order(
        symbol="BTCUSDT",
        side="long",
        margin=STARTING_EQUITY,
        leverage=10.0,
        limit_price=100.0,
        created_min=0,
        free_cash=STARTING_EQUITY,
        tp_price=120.0,
        sl_price=92.0,
    )
    assert cash == 0.0
    assert_conservation(
        starting_equity=STARTING_EQUITY,
        free_cash=cash,
        open_positions=[],
        closed_positions=[],
        pending_orders=[order_a],
        marks={"BTCUSDT": 105.0},
        costs=REALISTIC,
    )

    # Cancel refunds exact margin.
    cancelled, refunded = cancel_limit_order(order_a, cash)
    assert cancelled.status == "cancelled"
    assert refunded == pytest.approx(STARTING_EQUITY)

    # Re-place full-equity limit order; bar opens BELOW limit (price improvement to 96)
    # and high reaches TP 120 on the fill bar (must NOT trigger optimistic same-bar TP).
    order_b, cash = place_limit_order(
        symbol="BTCUSDT",
        side="long",
        margin=STARTING_EQUITY,
        leverage=10.0,
        limit_price=100.0,
        created_min=0,
        free_cash=STARTING_EQUITY,
        tp_price=120.0,
        sl_price=92.0,
    )
    bars = {"BTCUSDT": _bars([(1000, 96.0, 125.0, 94.0, 110.0)])}
    step = step_range(
        start_ts=1000,
        prev_ts=1000,
        new_ts=1005,
        free_cash=cash,
        open_positions=[],
        pending_orders=[order_b],
        costs=REALISTIC,
        marks={"BTCUSDT": 105.0},
        bars_by_symbol=bars,
    )
    assert len(step.filled_orders) == 1
    assert len(step.open_positions) == 1
    assert [e.kind for e in step.events] == ["fill"]
    assert step.events[0].at_min == 5
    pos = step.open_positions[0]
    assert pos.entry_price == pytest.approx(96.0)
    assert pos.entry_slippage == 0.0
    assert step.free_cash == pytest.approx(0.0)
    assert pos.margin + pos.entry_fee == pytest.approx(STARTING_EQUITY)
    assert pos.entry_fee == pytest.approx(pos.margin * pos.leverage * REALISTIC.maker_fee)
    assert_conservation(
        starting_equity=STARTING_EQUITY,
        free_cash=step.free_cash,
        open_positions=step.open_positions,
        closed_positions=step.closed_positions,
        pending_orders=step.pending_orders,
        marks={"BTCUSDT": 110.0},
        costs=REALISTIC,
    )

    # Next bar hits TP at 120; conservation holds through full lifecycle!
    bars2 = {"BTCUSDT": _bars([(1005, 110.0, 122.0, 108.0, 119.0)])}
    step2 = step_range(
        start_ts=1000,
        prev_ts=1005,
        new_ts=1010,
        free_cash=step.free_cash,
        open_positions=step.open_positions,
        pending_orders=[],
        costs=REALISTIC,
        marks={"BTCUSDT": 110.0},
        bars_by_symbol=bars2,
    )
    assert [e.kind for e in step2.events] == ["tp"]
    assert step2.open_positions == []
    assert_conservation(
        starting_equity=STARTING_EQUITY,
        free_cash=step2.free_cash,
        open_positions=[],
        closed_positions=step2.closed_positions,
        pending_orders=[],
        marks={"BTCUSDT": 119.0},
        costs=REALISTIC,
    )


def test_same_bar_limit_fill_triggers_conservative_sl_and_never_optimistic_tp() -> None:
    order, cash = place_limit_order(
        symbol="BTCUSDT",
        side="short",
        margin=1000.0,
        leverage=5.0,
        limit_price=100.0,
        created_min=0,
        free_cash=STARTING_EQUITY,
        tp_price=85.0,
        sl_price=105.0,
    )
    # Bar opens at 102 (fills short with price improvement at max(102, 100) = 102),
    # then hits high=106 (SL) and low=80 (TP) on the same bar -> SL wins!
    bars = {"BTCUSDT": _bars([(1000, 102.0, 106.0, 80.0, 90.0)])}
    res = step_range(
        start_ts=1000,
        prev_ts=1000,
        new_ts=1005,
        free_cash=cash,
        open_positions=[],
        pending_orders=[order],
        costs=REALISTIC,
        marks={"BTCUSDT": 98.0},
        bars_by_symbol=bars,
    )
    assert [e.kind for e in res.events] == ["fill", "sl"]
    assert res.open_positions == []
    assert len(res.created_positions) == 1
    assert len(res.closed_positions) == 1
    assert res.closed_positions[0].entry_price == pytest.approx(102.0)
    assert res.closed_positions[0].close_reason == "sl"
    assert_conservation(
        starting_equity=STARTING_EQUITY,
        free_cash=res.free_cash,
        open_positions=[],
        closed_positions=res.closed_positions,
        pending_orders=[],
        marks={"BTCUSDT": 90.0},
        costs=REALISTIC,
    )


def test_intrabar_priority_open_gap_first_then_liq_sl_tp() -> None:
    # 1. Open-gap past TP wins over intrabar SL/Liq.
    _, pos_gap_tp, cash1 = open_market_position(
        symbol="BTCUSDT",
        side="long",
        margin=1000.0,
        leverage=10.0,
        mark_price=100.0,
        opened_min=0,
        free_cash=STARTING_EQUITY,
        costs=FREE,
        tp_price=110.0,
        sl_price=95.0,
    )
    res_gap = step_range(
        start_ts=1000,
        prev_ts=1000,
        new_ts=1005,
        free_cash=cash1,
        open_positions=[pos_gap_tp],
        pending_orders=[],
        costs=FREE,
        marks={"BTCUSDT": 100.0},
        bars_by_symbol={"BTCUSDT": _bars([(1000, 115.0, 116.0, 80.0, 90.0)])},
    )
    assert [e.kind for e in res_gap.events] == ["tp"]
    assert res_gap.closed_positions[0].exit_price == pytest.approx(115.0)

    # 2. Intrabar touch of both Liq, SL, and TP -> Liquidation wins conservatively!
    _, pos_liq, cash2 = open_market_position(
        symbol="BTCUSDT",
        side="long",
        margin=1000.0,
        leverage=10.0,
        mark_price=100.0,
        opened_min=0,
        free_cash=STARTING_EQUITY,
        costs=REALISTIC,
        tp_price=110.0,
        sl_price=95.0,
    )
    res_liq = step_range(
        start_ts=1000,
        prev_ts=1000,
        new_ts=1005,
        free_cash=cash2,
        open_positions=[pos_liq],
        pending_orders=[],
        costs=REALISTIC,
        marks={"BTCUSDT": 100.0},
        bars_by_symbol={"BTCUSDT": _bars([(1000, 100.0, 115.0, 85.0, 105.0)])},
    )
    assert [e.kind for e in res_liq.events] == ["liquidation"]
    liq_closed = res_liq.closed_positions[0]
    assert liq_closed.gross_pnl == pytest.approx(-1000.0)
    assert liq_closed.realized_pnl == pytest.approx(-1000.0 - pos_liq.entry_fee)
    assert res_liq.free_cash == pytest.approx(cash2)
    assert_conservation(
        starting_equity=STARTING_EQUITY,
        free_cash=res_liq.free_cash,
        open_positions=[],
        closed_positions=[liq_closed],
        pending_orders=[],
        marks={"BTCUSDT": 105.0},
        costs=REALISTIC,
    )

    # 3. Intrabar touch of SL and TP (above Liq) -> SL wins conservatively!
    _, pos_sl, cash3 = open_market_position(
        symbol="BTCUSDT",
        side="long",
        margin=1000.0,
        leverage=5.0,
        mark_price=100.0,
        opened_min=0,
        free_cash=STARTING_EQUITY,
        costs=REALISTIC,
        tp_price=110.0,
        sl_price=95.0,
    )
    res_sl = step_range(
        start_ts=1000,
        prev_ts=1000,
        new_ts=1005,
        free_cash=cash3,
        open_positions=[pos_sl],
        pending_orders=[],
        costs=REALISTIC,
        marks={"BTCUSDT": 100.0},
        bars_by_symbol={"BTCUSDT": _bars([(1000, 100.0, 115.0, 94.0, 112.0)])},
    )
    assert [e.kind for e in res_sl.events] == ["sl"]
    assert res_sl.closed_positions[0].exit_price == pytest.approx(95.0 * (1.0 - REALISTIC.slippage))
    assert_conservation(
        starting_equity=STARTING_EQUITY,
        free_cash=res_sl.free_cash,
        open_positions=[],
        closed_positions=res_sl.closed_positions,
        pending_orders=[],
        marks={"BTCUSDT": 112.0},
        costs=REALISTIC,
    )


def test_stacked_same_direction_independent_leverages_and_multi_market_stepping() -> None:
    cash = STARTING_EQUITY
    # Two BTC longs with different leverages (5x and 25x) + one XAU short (10x).
    _, btc_safe, cash = open_market_position(
        symbol="BTCUSDT",
        side="long",
        margin=1000.0,
        leverage=5.0,
        mark_price=100.0,
        opened_min=0,
        free_cash=cash,
        costs=REALISTIC,
        tp_price=110.0,
    )
    _, btc_risky, cash = open_market_position(
        symbol="BTCUSDT",
        side="long",
        margin=1000.0,
        leverage=25.0,
        mark_price=100.0,
        opened_min=0,
        free_cash=cash,
        costs=REALISTIC,
        tp_price=110.0,
    )
    _, xau_short, cash = open_market_position(
        symbol="XAUUSD",
        side="short",
        margin=1000.0,
        leverage=10.0,
        mark_price=2000.0,
        opened_min=0,
        free_cash=cash,
        costs=REALISTIC,
        tp_price=1900.0,
    )

    # Bar 1 (ts=1000): BTC dips to 95 (liquidates 25x whose liq ~96.55, 5x survives!).
    # Bar 2 (ts=1005): XAU drops to 1890 (hits short TP at 1900).
    # Bar 3 (ts=2435, completes at 2440 = +1440 = Day 1 boundary): BTC rallies to 112 (hits 5x TP!).
    bars = {
        "BTCUSDT": _bars(
            [
                (1000, 100.0, 101.0, 95.0, 98.0),
                (1005, 98.0, 102.0, 97.5, 101.0),
                (2435, 105.0, 112.0, 104.0, 111.0),
            ]
        ),
        "XAUUSD": _bars(
            [
                (1000, 2000.0, 2010.0, 1980.0, 1990.0),
                (1005, 1990.0, 1995.0, 1890.0, 1910.0),
            ]
        ),
    }
    res = step_range(
        start_ts=1000,
        prev_ts=1000,
        new_ts=2440,
        free_cash=cash,
        open_positions=[btc_safe, btc_risky, xau_short],
        pending_orders=[],
        costs=REALISTIC,
        marks={"BTCUSDT": 100.0, "XAUUSD": 2000.0},
        bars_by_symbol=bars,
    )
    assert [(e.symbol, e.kind, e.at_min) for e in res.events] == [
        ("BTCUSDT", "liquidation", 5),
        ("XAUUSD", "tp", 10),
        ("BTCUSDT", "tp", 1440),
    ]
    assert res.open_positions == []
    assert [at for at, _ in res.equity_checkpoints] == [5, 10, 1440]
    assert_conservation(
        starting_equity=STARTING_EQUITY,
        free_cash=res.free_cash,
        open_positions=[],
        closed_positions=res.closed_positions,
        pending_orders=[],
        marks={"BTCUSDT": 111.0, "XAUUSD": 1910.0},
        costs=REALISTIC,
    )


def test_step_range_reads_parquet_via_slice_5m_range(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(data, "DATA_DIR", tmp_path)
    data.clear_caches()
    build_synthetic_markets(tmp_path, symbols=["BTCUSDT", "XAUUSD"], days=10)

    first_ts, _ = data.common_bounds(["BTCUSDT", "XAUUSD"])
    start_ts = first_ts + 60
    mark = data.last_close_before("BTCUSDT", start_ts)
    assert mark is not None
    _, pos, cash = open_market_position(
        symbol="BTCUSDT",
        side="long",
        margin=1000.0,
        leverage=3.0,
        mark_price=mark,
        opened_min=0,
        free_cash=STARTING_EQUITY,
        costs=REALISTIC,
    )
    res = step_range(
        start_ts=start_ts,
        prev_ts=start_ts,
        new_ts=start_ts + 2 * 1440,
        free_cash=cash,
        open_positions=[pos],
        pending_orders=[],
        costs=REALISTIC,
        marks={"BTCUSDT": mark},
    )
    end_mark = data.last_close_before("BTCUSDT", start_ts + 2 * 1440)
    assert end_mark is not None
    assert [at for at, _ in res.equity_checkpoints][:2] == [1440, 2880]
    assert_conservation(
        starting_equity=STARTING_EQUITY,
        free_cash=res.free_cash,
        open_positions=res.open_positions,
        closed_positions=res.closed_positions,
        pending_orders=[],
        marks={"BTCUSDT": end_mark},
        costs=REALISTIC,
    )
    data.clear_caches()


def test_fifo_limits_short_open_gap_symmetry_and_extreme_slippage_cap() -> None:
    # Two pending limits on BTCUSDT created at different minutes must fill FIFO by created_min.
    o_second, cash = place_limit_order(
        symbol="BTCUSDT",
        side="long",
        margin=1000.0,
        leverage=2.0,
        limit_price=95.0,
        created_min=10,
        free_cash=STARTING_EQUITY,
        order_id="o_second",
    )
    o_first, cash = place_limit_order(
        symbol="BTCUSDT",
        side="long",
        margin=1000.0,
        leverage=2.0,
        limit_price=98.0,
        created_min=5,
        free_cash=cash,
        order_id="o_first",
    )
    res_fifo = step_range(
        start_ts=1000,
        prev_ts=1000,
        new_ts=1005,
        free_cash=cash,
        open_positions=[],
        pending_orders=[o_second, o_first],
        costs=REALISTIC,
        marks={"BTCUSDT": 100.0},
        bars_by_symbol={"BTCUSDT": _bars([(1000, 99.0, 100.0, 94.0, 97.0)])},
    )
    assert [e.order_id for e in res_fifo.events] == ["o_first", "o_second"]
    assert_conservation(
        starting_equity=STARTING_EQUITY,
        free_cash=res_fifo.free_cash,
        open_positions=res_fifo.open_positions,
        closed_positions=[],
        pending_orders=[],
        marks={"BTCUSDT": 97.0},
        costs=REALISTIC,
    )

    # Short open-gap past liquidation liquidates with 0 cash returned; short intrabar SL > TP.
    _, short_liq, cash_s = open_market_position(
        symbol="ETHUSDT",
        side="short",
        margin=1000.0,
        leverage=10.0,
        mark_price=100.0,
        opened_min=0,
        free_cash=STARTING_EQUITY,
        costs=REALISTIC,
        tp_price=90.0,
        sl_price=105.0,
    )
    res_s = step_range(
        start_ts=1000,
        prev_ts=1000,
        new_ts=1005,
        free_cash=cash_s,
        open_positions=[short_liq],
        pending_orders=[],
        costs=REALISTIC,
        marks={"ETHUSDT": 100.0},
        bars_by_symbol={"ETHUSDT": _bars([(1000, 120.0, 125.0, 80.0, 90.0)])},
    )
    assert [e.kind for e in res_s.events] == ["liquidation"]
    assert res_s.free_cash == pytest.approx(cash_s)
    assert_conservation(
        starting_equity=STARTING_EQUITY,
        free_cash=res_s.free_cash,
        open_positions=[],
        closed_positions=res_s.closed_positions,
        pending_orders=[],
        marks={"ETHUSDT": 90.0},
        costs=REALISTIC,
    )

    # Extreme slippage on manual/SL close caps returned cash at 0 while preserving exact conservation.
    harsh = Costs(maker_fee=0.0, taker_fee=0.01, slippage=0.05, tax_rate=0.25)
    _, risky, cash_r = open_market_position(
        symbol="BTCUSDT",
        side="long",
        margin=1000.0,
        leverage=20.0,
        mark_price=100.0,
        opened_min=0,
        free_cash=STARTING_EQUITY,
        costs=harsh,
    )
    closed_r, ret_r = close_position(risky, 99.0, reason="sl", closed_min=5, costs=harsh)
    assert ret_r == 0.0
    assert closed_r.realized_pnl == pytest.approx(-risky.margin - risky.entry_fee)
    assert_conservation(
        starting_equity=STARTING_EQUITY,
        free_cash=cash_r + ret_r,
        open_positions=[],
        closed_positions=[closed_r],
        pending_orders=[],
        marks={"BTCUSDT": 99.0},
        costs=harsh,
    )


def test_market_tp_sl_checks_both_mark_and_fill_and_non_finite_guards() -> None:
    # Long: mark=100.0, fill=100.05 -> SL or TP in [100.0, 100.05] must be rejected.
    with pytest.raises(ValueError, match="stop loss"):
        open_market_position(
            symbol="BTCUSDT",
            side="long",
            margin=1000.0,
            leverage=2.0,
            mark_price=100.0,
            opened_min=0,
            free_cash=STARTING_EQUITY,
            costs=REALISTIC,
            sl_price=100.02,
        )
    with pytest.raises(ValueError, match="take profit"):
        open_market_position(
            symbol="BTCUSDT",
            side="long",
            margin=1000.0,
            leverage=2.0,
            mark_price=100.0,
            opened_min=0,
            free_cash=STARTING_EQUITY,
            costs=REALISTIC,
            tp_price=100.02,
        )

    # Short: mark=100.0, fill=99.95 -> SL or TP in [99.95, 100.0] must be rejected.
    with pytest.raises(ValueError, match="stop loss"):
        open_market_position(
            symbol="BTCUSDT",
            side="short",
            margin=1000.0,
            leverage=2.0,
            mark_price=100.0,
            opened_min=0,
            free_cash=STARTING_EQUITY,
            costs=REALISTIC,
            sl_price=99.98,
        )
    with pytest.raises(ValueError, match="take profit"):
        open_market_position(
            symbol="BTCUSDT",
            side="short",
            margin=1000.0,
            leverage=2.0,
            mark_price=100.0,
            opened_min=0,
            free_cash=STARTING_EQUITY,
            costs=REALISTIC,
            tp_price=99.98,
        )

    # Non-finite values are rejected across validators and order constructors.
    for bad in (float("inf"), float("-inf"), float("nan")):
        with pytest.raises(ValueError, match="finite"):
            validate_tp_sl("long", 100.0, bad, None)
        with pytest.raises(ValueError, match="finite"):
            compute_liquidation("long", bad, 5.0)
        with pytest.raises(ValueError, match="finite"):
            place_limit_order(
                symbol="BTCUSDT",
                side="long",
                margin=100.0,
                leverage=2.0,
                limit_price=bad,
                created_min=0,
                free_cash=STARTING_EQUITY,
            )


def test_short_side_intrabar_sl_beats_tp_conservatively() -> None:
    _, short_pos, cash = open_market_position(
        symbol="BTCUSDT",
        side="short",
        margin=1000.0,
        leverage=5.0,
        mark_price=100.0,
        opened_min=0,
        free_cash=STARTING_EQUITY,
        costs=REALISTIC,
        tp_price=90.0,
        sl_price=105.0,
    )
    # Bar touches both SL (105) and TP (90) without hitting liq (~119.44) -> SL must win!
    res = step_range(
        start_ts=1000,
        prev_ts=1000,
        new_ts=1005,
        free_cash=cash,
        open_positions=[short_pos],
        pending_orders=[],
        costs=REALISTIC,
        marks={"BTCUSDT": 100.0},
        bars_by_symbol={"BTCUSDT": _bars([(1000, 100.0, 106.0, 88.0, 92.0)])},
    )
    assert [e.kind for e in res.events] == ["sl"]
    closed = res.closed_positions[0]
    assert closed.close_reason == "sl"
    assert closed.exit_price == pytest.approx(105.0 * (1.0 + REALISTIC.slippage))
    assert closed.exit_fee == pytest.approx(short_pos.qty * closed.exit_price * REALISTIC.taker_fee)
    assert_conservation(
        starting_equity=STARTING_EQUITY,
        free_cash=res.free_cash,
        open_positions=[],
        closed_positions=[closed],
        pending_orders=[],
        marks={"BTCUSDT": 92.0},
        costs=REALISTIC,
    )


def test_overflow_margin_with_zero_taker_fee_and_non_finite_free_cash_rejected() -> None:
    zero_fee = Costs(maker_fee=0.0, taker_fee=0.0, slippage=0.0, tax_rate=0.0)

    # margin=1e308, leverage=50, taker_fee=0.0 must NEVER bypass cash check via inf * 0.0 = nan!
    with pytest.raises(ValueError, match="Insufficient free cash"):
        open_market_position(
            symbol="BTCUSDT",
            side="long",
            margin=1e308,
            leverage=50.0,
            mark_price=100.0,
            opened_min=0,
            free_cash=STARTING_EQUITY,
            costs=zero_fee,
        )

    # Even with free_cash=1e308, notional=1e308*50 overflows to inf and must raise ValueError!
    with pytest.raises(ValueError, match="Notional"):
        open_market_position(
            symbol="BTCUSDT",
            side="long",
            margin=1e308,
            leverage=50.0,
            mark_price=100.0,
            opened_min=0,
            free_cash=1e308,
            costs=zero_fee,
        )

    with pytest.raises(ValueError, match="Notional"):
        place_limit_order(
            symbol="BTCUSDT",
            side="long",
            margin=1e308,
            leverage=50.0,
            limit_price=100.0,
            created_min=0,
            free_cash=1e308,
        )

    # Non-finite free_cash rejected across open, limit, and cancel.
    sample_order, _ = place_limit_order(
        symbol="BTCUSDT",
        side="long",
        margin=100.0,
        leverage=2.0,
        limit_price=100.0,
        created_min=0,
        free_cash=STARTING_EQUITY,
    )
    for bad in (float("inf"), float("nan")):
        with pytest.raises(ValueError, match="Free cash"):
            open_market_position(
                symbol="BTCUSDT",
                side="long",
                margin=100.0,
                leverage=2.0,
                mark_price=100.0,
                opened_min=0,
                free_cash=bad,
                costs=zero_fee,
            )
        with pytest.raises(ValueError, match="Free cash"):
            place_limit_order(
                symbol="BTCUSDT",
                side="long",
                margin=100.0,
                leverage=2.0,
                limit_price=100.0,
                created_min=0,
                free_cash=bad,
            )
        with pytest.raises(ValueError, match="Free cash"):
            cancel_limit_order(sample_order, bad)

    # Computed liquidation and exit_fill overflows are also rejected.
    with pytest.raises(ValueError, match="Liquidation price"):
        compute_liquidation("short", 1e308, 1.0)

    _, pos, _ = open_market_position(
        symbol="BTCUSDT",
        side="short",
        margin=100.0,
        leverage=2.0,
        mark_price=100.0,
        opened_min=0,
        free_cash=STARTING_EQUITY,
        costs=REALISTIC,
    )
    with pytest.raises(ValueError, match="Exit fill price"):
        close_position(
            pos,
            1.7e308,
            reason="manual",
            closed_min=5,
            costs=Costs(slippage=0.1),
        )
