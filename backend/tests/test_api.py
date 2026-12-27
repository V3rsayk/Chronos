import json
import threading
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import numpy as np
import pandas as pd
import pytest
from fastapi.testclient import TestClient

from chronos import app as app_module
from chronos import data, sessions, store
from chronos.sessions import CONTEXT_MIN, MAX_BENCHMARK_POINTS, ConflictError
from tests.conftest import build_synthetic_markets


def _utc_min(ts: str) -> int:
    return int(pd.Timestamp(ts, tz="UTC").timestamp()) // 60


def test_health_markets_preview_history_and_data_status(client: TestClient) -> None:
    assert client.get("/api/health").json() == {"status": "ok"}

    status = client.get("/api/data/status").json()
    assert status["ready"] is True
    assert set(status["readySymbols"]) == set(data.ASSETS)

    # Triggering sync when already ready is a clean no-op; unknown symbol returns 404.
    assert client.post("/api/data/sync").status_code == 200
    assert client.post("/api/data/sync", json={"symbols": ["NOPE"]}).status_code == 404

    markets = client.get("/api/markets").json()
    assert [m["symbol"] for m in markets] == list(data.ASSETS)
    assert all(m["ready"] and m["firstTs"] < m["lastTs"] for m in markets)

    preview = client.get("/api/markets/BTCUSDT/preview", params={"tf": "1h", "limit": 50}).json()
    assert preview["symbol"] == "BTCUSDT"
    assert len(preview["candles"]) == 50
    assert preview["hasMoreBefore"] is True
    assert preview["candles"][0][0] >= preview["firstTs"]
    assert client.get("/api/markets/UNKNOWN/preview").status_code == 404

    history = client.get("/api/history").json()
    assert len(history) == len(data.ASSETS)
    assert all(len(item["closes"]) > 10 for item in history)


def test_practice_anti_leak_lookback_cap_and_zero_future_partial_bars(client: TestClient) -> None:
    created = client.post("/api/sessions", json={"mode": "practice", "symbol": "BTCUSDT"}).json()
    sid = created["id"]
    url = f"/api/sessions/{sid}"

    # All 5 markets start rescaled to 100.00 and real timestamps/dates are hidden.
    assert created["mode"] == "practice"
    assert created["startTs"] is None
    assert created["nowTs"] is None
    assert created["minOffsetMin"] == -CONTEXT_MIN
    assert isinstance(created["hasMore"], bool)
    for sym, info in created["markets"].items():
        assert info["mark"] == pytest.approx(100.0, rel=1e-5), sym

    # Opening a market order must scale entryPrice and qty so raw market price never leaks.
    opened = client.post(
        f"{url}/orders",
        json={
            "symbol": "BTCUSDT",
            "side": "long",
            "orderType": "market",
            "margin": 1000,
            "leverage": 2,
        },
    ).json()
    pos = opened["position"]
    assert 99.0 < pos["entryPrice"] < 101.0
    assert pos["qty"] * pos["entryPrice"] == pytest.approx(2000.0, rel=1e-4)

    # Anti-leak check across session state, session list, and candles: no year or raw prices.
    candles_5m = client.get(
        f"{url}/candles", params={"symbol": "BTCUSDT", "tf": "5m", "limit": 10}
    ).json()
    assert candles_5m["candles"][-1][4] == pytest.approx(100.0, rel=1e-5)
    assert candles_5m["candles"][-1][0] == -5
    for payload in (opened, client.get("/api/sessions").json(), candles_5m):
        blob = json.dumps(payload)
        assert "2024" not in blob
        assert "42000" not in blob

    # Server-side 130-day lookback cap blocks panning before -CONTEXT_MIN.
    before_cap = client.get(
        f"{url}/candles",
        params={"symbol": "BTCUSDT", "tf": "1d", "before": -CONTEXT_MIN, "limit": 100},
    ).json()
    assert before_cap["candles"] == []
    assert before_cap["hasMoreBefore"] is False

    # Reveal and Cut are blocked (409) while Practice session is active.
    assert client.get(f"{url}/reveal").status_code == 409
    assert (
        client.post(f"{url}/cut", json={"startTs": _utc_min("2024-06-01 00:00")}).status_code == 409
    )
    assert (
        client.put(f"{url}/positions/{pos['id']}/review", json={"again": True}).status_code == 409
    )

    # Zero future leakage on 30m/1h/1d partial bars: advance 15m and verify partial bar equals
    # the exact aggregation of only the revealed 5m bars inside that bucket.
    client.post(f"{url}/advance", json={"toMin": 15})
    c5 = client.get(f"{url}/candles", params={"symbol": "BTCUSDT", "tf": "5m", "limit": 5}).json()[
        "candles"
    ]
    recent_3 = [bar for bar in c5 if bar[0] >= 0]
    assert len(recent_3) == 3

    for tf in ("30m", "1h"):
        higher = client.get(
            f"{url}/candles", params={"symbol": "BTCUSDT", "tf": tf, "limit": 3}
        ).json()["candles"]
        forming = higher[-1]
        assert forming[0] == 0
        assert forming[1] == pytest.approx(recent_3[0][1], rel=1e-6)
        assert forming[2] == pytest.approx(max(b[2] for b in recent_3), rel=1e-6)
        assert forming[3] == pytest.approx(min(b[3] for b in recent_3), rel=1e-6)
        assert forming[4] == pytest.approx(recent_3[-1][4], rel=1e-6)
        assert forming[5] == pytest.approx(sum(b[5] for b in recent_3), rel=1e-4)

    # For 1d partial bar: aggregate all revealed 5m bars from the forming day bucket up to now.
    daily_bars = client.get(
        f"{url}/candles", params={"symbol": "BTCUSDT", "tf": "1d", "limit": 3}
    ).json()["candles"]
    forming_day = daily_bars[-1]
    c5_day = client.get(
        f"{url}/candles", params={"symbol": "BTCUSDT", "tf": "5m", "limit": 400}
    ).json()["candles"]
    day_5m = [bar for bar in c5_day if bar[0] >= forming_day[0]]
    assert len(day_5m) >= 3
    assert forming_day[1] == pytest.approx(day_5m[0][1], rel=1e-6)
    assert forming_day[2] == pytest.approx(max(b[2] for b in day_5m), rel=1e-6)
    assert forming_day[3] == pytest.approx(min(b[3] for b in day_5m), rel=1e-6)
    assert forming_day[4] == pytest.approx(day_5m[-1][4], rel=1e-6)
    assert forming_day[5] == pytest.approx(sum(b[5] for b in day_5m), rel=1e-4)


def test_unlimited_duration_past_90_days_and_monotonic_clock(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    # Verify Practice mode has NO 90-day cap (advancing 110 days past start succeeds cleanly).
    practice_start = _utc_min("2024-05-13 12:00")  # Monday, >130d after Jan 1, >135d runway left
    monkeypatch.setattr(sessions, "pick_practice_start", lambda _: practice_start)
    prac = client.post("/api/sessions", json={"mode": "practice", "symbol": "BTCUSDT"}).json()
    pu = f"/api/sessions/{prac['id']}"

    past_90d = client.post(f"{pu}/advance", json={"toMin": 110 * 1440}).json()
    assert past_90d["cursorMin"] == 110 * 1440
    assert past_90d["hasMore"] is True

    # Clock never moves backward.
    back = client.post(f"{pu}/advance", json={"toMin": 500}).json()
    assert back["cursorMin"] == 110 * 1440

    # Advancing past dataset end clamps cleanly and sets hasMore=False.
    at_end = client.post(f"{pu}/advance", json={"toMin": 10**9}).json()
    assert at_end["hasMore"] is False
    assert at_end["cursorMin"] > 110 * 1440


def test_replay_mode_unbounded_scroll_cut_and_drawing_preservation(client: TestClient) -> None:
    start_ts = _utc_min("2024-06-10 12:00")
    sess = client.post(
        "/api/sessions",
        json={"mode": "replay", "symbol": "XAUUSD", "startTs": start_ts, "tf": "1h"},
    ).json()
    url = f"/api/sessions/{sess['id']}"

    assert sess["startTs"] == start_ts
    assert sess["nowTs"] == start_ts
    assert sess["minOffsetMin"] is None
    assert sess["markets"]["BTCUSDT"]["mark"] > 10_000
    assert sess["markets"]["XAUUSD"]["mark"] > 1_000

    # Unbounded scroll back past 130 days to Jan 2024 works in Replay.
    old_bars = client.get(
        f"{url}/candles",
        params={"symbol": "BTCUSDT", "tf": "1d", "before": -CONTEXT_MIN, "limit": 50},
    ).json()
    assert len(old_bars["candles"]) > 0

    # Place a drawing on candle at offset -120 (real ts = start_ts - 120) and an open trade.
    drawing = client.post(
        f"{url}/drawings",
        json={
            "symbol": "XAUUSD",
            "tool": "trendline",
            "points": [{"time": -120, "price": 2050.0}, {"time": -60, "price": 2060.0}],
            "style": {"color": "#f0be52", "width": 2},
        },
    ).json()
    client.post(
        f"{url}/orders",
        json={
            "symbol": "BTCUSDT",
            "side": "long",
            "orderType": "market",
            "margin": 1000,
            "leverage": 2,
        },
    )
    client.post(f"{url}/advance", json={"stepCandles": 5, "tf": "1h"})

    # Moving the cut resets trades/cursor/cash, but preserves drawings pinned to their real candles!
    new_start = start_ts + 300
    after_cut = client.post(f"{url}/cut", json={"startTs": new_start}).json()
    assert after_cut["startTs"] == new_start
    assert after_cut["cursorMin"] == 0
    assert after_cut["positions"] == []
    assert after_cut["orders"] == []
    assert after_cut["account"]["freeCash"] == pytest.approx(10_000.0)

    drawings = client.get(f"{url}/drawings", params={"symbol": "XAUUSD"}).json()
    assert len(drawings) == 1
    assert drawings[0]["id"] == drawing["id"]
    assert drawings[0]["points"][0]["time"] == -420  # (start_ts - 120) - (start_ts + 300)
    assert drawings[0]["points"][0]["price"] == pytest.approx(2050.0)


def test_smart_weekend_skip_crypto_guard_and_closed_market_rules(client: TestClient) -> None:
    # Friday 2024-06-07 22:00 UTC: XAUUSD last bar was 21:55, reopens Sunday 2024-06-09 23:00 UTC.
    fri_close = _utc_min("2024-06-07 22:00")
    sun_first_close = _utc_min("2024-06-09 23:05")

    # 1. Without crypto exposure, stepping 5m on XAUUSD auto-skips straight to Sun 23:05!
    s1 = client.post(
        "/api/sessions",
        json={"mode": "replay", "symbol": "XAUUSD", "startTs": fri_close, "tf": "5m"},
    ).json()
    adv1 = client.post(f"/api/sessions/{s1['id']}/advance", json={"stepCandles": 1}).json()
    assert adv1["skippedClosed"] is True
    assert adv1["nowTs"] == sun_first_close
    assert adv1["markets"]["XAUUSD"]["isOpen"] is True

    # 2. With an active BTCUSDT position, stepping 5m on XAUUSD does NOT auto-skip.
    s2 = client.post(
        "/api/sessions",
        json={"mode": "replay", "symbol": "XAUUSD", "startTs": fri_close, "tf": "5m"},
    ).json()
    u2 = f"/api/sessions/{s2['id']}"
    # Open a Gold position right at Friday 22:00 (still open at close) + a BTC position.
    xau_open = client.post(
        f"{u2}/orders",
        json={
            "symbol": "XAUUSD",
            "side": "long",
            "orderType": "market",
            "margin": 1000,
            "leverage": 2,
        },
    )
    assert xau_open.status_code == 200
    xau_pos_id = xau_open.json()["position"]["id"]
    xau_mark = xau_open.json()["markets"]["XAUUSD"]["mark"]

    btc_open = client.post(
        f"{u2}/orders",
        json={
            "symbol": "BTCUSDT",
            "side": "long",
            "orderType": "market",
            "margin": 1000,
            "leverage": 2,
        },
    )
    assert btc_open.status_code == 200

    # Step 1 candle -> advances to Fri 22:05 (XAUUSD is now closed, BTC stays live).
    stepped = client.post(f"{u2}/advance", json={"stepCandles": 1}).json()
    assert stepped["skippedClosed"] is False
    assert stepped["nowTs"] == fri_close + 5
    assert stepped["markets"]["XAUUSD"]["isOpen"] is False
    assert stepped["markets"]["BTCUSDT"]["isOpen"] is True

    # While XAUUSD is closed: market order & manual close return 409.
    assert (
        client.post(
            f"{u2}/orders",
            json={
                "symbol": "XAUUSD",
                "side": "long",
                "orderType": "market",
                "margin": 500,
                "leverage": 2,
            },
        ).status_code
        == 409
    )
    assert client.post(f"{u2}/positions/{xau_pos_id}/close").status_code == 409

    # While XAUUSD is closed: staging/editing a limit order & editing TP/SL SUCCEED!
    staged = client.post(
        f"{u2}/orders",
        json={
            "symbol": "XAUUSD",
            "side": "long",
            "orderType": "limit",
            "margin": 500,
            "leverage": 2,
            "limitPrice": xau_mark * 0.98,
        },
    )
    assert staged.status_code == 200
    limit_id = staged.json()["order"]["id"]

    assert (
        client.patch(f"{u2}/orders/{limit_id}", json={"limitPrice": xau_mark * 0.97}).status_code
        == 200
    )
    assert (
        client.patch(
            f"{u2}/positions/{xau_pos_id}",
            json={"tpPrice": xau_mark * 1.15, "slPrice": xau_mark * 0.85},
        ).status_code
        == 200
    )
    assert client.delete(f"{u2}/orders/{limit_id}").status_code == 200

    # Explicit skipClosed=True overrides crypto guard and jumps cleanly to Sun 23:05.
    jumped = client.post(f"{u2}/advance", json={"skipClosed": True}).json()
    assert jumped["skippedClosed"] is True
    assert jumped["nowTs"] == sun_first_close
    assert jumped["markets"]["XAUUSD"]["isOpen"] is True


def test_full_order_position_lifecycle_hedging_fees_tax_and_errors(client: TestClient) -> None:
    start_ts = _utc_min("2024-06-10 12:00")
    sess = client.post(
        "/api/sessions",
        json={
            "mode": "replay",
            "symbol": "BTCUSDT",
            "startTs": start_ts,
            "tf": "5m",
            "taxRate": 0.25,
        },
    ).json()
    url = f"/api/sessions/{sess['id']}"
    btc_mark = sess["markets"]["BTCUSDT"]["mark"]
    eth_mark = sess["markets"]["ETHUSDT"]["mark"]

    # Validation errors -> 422.
    assert (
        client.post(
            f"{url}/orders",
            json={
                "symbol": "BTCUSDT",
                "side": "long",
                "orderType": "market",
                "margin": 1,
                "leverage": 2,
            },
        ).status_code
        == 422
    )
    assert (
        client.post(
            f"{url}/orders",
            json={
                "symbol": "BTCUSDT",
                "side": "long",
                "orderType": "market",
                "margin": 100,
                "leverage": 99,
            },
        ).status_code
        == 422
    )
    assert (
        client.post(
            f"{url}/orders",
            json={
                "symbol": "BTCUSDT",
                "side": "long",
                "orderType": "limit",
                "margin": 100,
                "leverage": 2,
            },
        ).status_code
        == 422
    )

    # Not found -> 404.
    assert client.get("/api/sessions/nonexistent").status_code == 404
    assert client.delete(f"{url}/orders/nonexistent").status_code == 404
    assert client.post(f"{url}/positions/nonexistent/close").status_code == 404

    # Open two stacked BTC longs + one ETH short simultaneously.
    o1 = client.post(
        f"{url}/orders",
        json={
            "symbol": "BTCUSDT",
            "side": "long",
            "orderType": "market",
            "margin": 1000,
            "leverage": 5,
            "tpPrice": btc_mark * 1.2,
            "slPrice": btc_mark * 0.85,
            "note": "  breakout  ",
        },
    ).json()
    p1_id = o1["position"]["id"]
    assert o1["position"]["note"] == "breakout"

    o2 = client.post(
        f"{url}/orders",
        json={
            "symbol": "BTCUSDT",
            "side": "long",
            "orderType": "market",
            "margin": 500,
            "leverage": 10,
        },
    )
    assert o2.status_code == 200
    p2_id = o2.json()["position"]["id"]

    # Same-market hedge is rejected (409); opposite direction on ETH succeeds (200).
    assert (
        client.post(
            f"{url}/orders",
            json={
                "symbol": "BTCUSDT",
                "side": "short",
                "orderType": "market",
                "margin": 500,
                "leverage": 2,
            },
        ).status_code
        == 409
    )
    eth_short = client.post(
        f"{url}/orders",
        json={
            "symbol": "ETHUSDT",
            "side": "short",
            "orderType": "limit",
            "margin": 500,
            "leverage": 2,
            "limitPrice": eth_mark * 1.05,
        },
    )
    assert eth_short.status_code == 200
    eth_limit_id = eth_short.json()["order"]["id"]

    # Opposite direction against pending ETH limit is ALSO rejected (409).
    assert (
        client.post(
            f"{url}/orders",
            json={
                "symbol": "ETHUSDT",
                "side": "long",
                "orderType": "market",
                "margin": 500,
                "leverage": 2,
            },
        ).status_code
        == 409
    )

    # Insufficient free cash -> 409; invalid TP/SL -> 409.
    assert (
        client.post(
            f"{url}/orders",
            json={
                "symbol": "BTCUSDT",
                "side": "long",
                "orderType": "market",
                "margin": 9500,
                "leverage": 2,
            },
        ).status_code
        == 409
    )
    assert (
        client.patch(f"{url}/positions/{p1_id}", json={"tpPrice": btc_mark * 0.5}).status_code
        == 409
    )

    # Edit & clear TP/SL on open position, cancel pending ETH limit (refunds margin).
    edited = client.patch(
        f"{url}/positions/{p1_id}", json={"clearTp": True, "note": "updated"}
    ).json()
    assert edited["position"]["tpPrice"] is None
    assert edited["position"]["note"] == "updated"

    cash_before_cancel = edited["account"]["freeCash"]
    after_cancel = client.delete(f"{url}/orders/{eth_limit_id}").json()
    assert after_cancel["account"]["freeCash"] == pytest.approx(cash_before_cancel + 500.0)

    # Advance 1 hour and manually close both BTC positions; verify fee/tax update via /view.
    client.post(f"{url}/advance", json={"stepCandles": 1, "tf": "1h"})
    client.post(f"{url}/positions/{p1_id}/close")
    closed_state = client.post(f"{url}/positions/{p2_id}/close").json()
    assert closed_state["account"]["totalFees"] > 0
    assert closed_state["account"]["totalSlippage"] > 0

    updated_view = client.patch(
        f"{url}/view",
        json={"activeSymbol": "ETHUSDT", "activeTf": "1h", "taxRate": 0.4, "makerFee": 0.0001},
    ).json()
    assert updated_view["activeSymbol"] == "ETHUSDT"
    assert updated_view["activeTf"] == "1h"
    assert updated_view["costs"]["taxRate"] == pytest.approx(0.4)
    assert updated_view["costs"]["makerFee"] == pytest.approx(0.0001)
    expected_tax = max(0.0, updated_view["account"]["netRealizedPnl"]) * 0.4
    assert updated_view["account"]["taxOwed"] == pytest.approx(expected_tax, abs=1e-5)
    assert updated_view["account"]["afterTaxEquity"] == pytest.approx(
        updated_view["account"]["preTaxEquity"] - expected_tax, abs=1e-5
    )


def test_drawings_crud_and_practice_price_rescaling_on_reveal(client: TestClient) -> None:
    sess = client.post("/api/sessions", json={"mode": "practice", "symbol": "BTCUSDT"}).json()
    url = f"/api/sessions/{sess['id']}"

    d1 = client.post(
        f"{url}/drawings",
        json={
            "symbol": "BTCUSDT",
            "tool": "rectangle",
            "points": [{"time": -100, "price": 98.0}, {"time": -20, "price": 104.0}],
            "style": {"fillOpacity": 0.2},
        },
    ).json()
    d2 = client.post(
        f"{url}/drawings",
        json={
            "symbol": "XAUUSD",
            "tool": "horizontal",
            "points": [{"price": 102.5}],
            "style": {"color": "#36c79a"},
        },
    ).json()

    assert len(client.get(f"{url}/drawings").json()) == 2
    assert len(client.get(f"{url}/drawings", params={"symbol": "BTCUSDT"}).json()) == 1

    patched = client.patch(
        f"{url}/drawings/{d1['id']}",
        json={"points": [{"time": -100, "price": 99.0}, {"time": -20, "price": 105.0}]},
    ).json()
    assert patched["points"][1]["price"] == pytest.approx(105.0)

    # Clear XAUUSD drawings, verify BTCUSDT remains.
    cleared = client.delete(f"{url}/drawings", params={"symbol": "XAUUSD"}).json()
    assert cleared["deleted"] == 1
    assert client.delete(f"{url}/drawings/{d2['id']}").status_code == 404

    # End & Reveal -> drawing now returns EXACT unscaled real BTC prices!
    revealed = client.post(f"{url}/end").json()
    btc_scale = revealed["priceScales"]["BTCUSDT"]
    after_reveal = client.get(f"{url}/drawings", params={"symbol": "BTCUSDT"}).json()
    assert after_reveal[0]["points"][0]["price"] == pytest.approx(99.0 / btc_scale, rel=1e-5)
    assert after_reveal[0]["points"][1]["price"] == pytest.approx(105.0 / btc_scale, rel=1e-5)
    assert after_reveal[0]["points"][0]["price"] > 10_000


def test_crash_proof_reveal_subday_multiday_replay_and_review(client: TestClient) -> None:
    # 1. Sub-day Practice (30 min -> Hold works).
    sub = client.post("/api/sessions", json={"mode": "practice", "symbol": "BTCUSDT"}).json()
    client.post(f"/api/sessions/{sub['id']}/advance", json={"toMin": 30})
    sub_rev = client.post(f"/api/sessions/{sub['id']}/end").json()
    assert sub_rev["benchmarks"]["hold"] is not None
    assert set(sub_rev["benchmarks"]) == {"hold"}

    # 2. Multi-day Practice (5 days) with a closed trade -> Hold + Position Review!
    multi = client.post("/api/sessions", json={"mode": "practice", "symbol": "BTCUSDT"}).json()
    mu = f"/api/sessions/{multi['id']}"
    pos_id = client.post(
        f"{mu}/orders",
        json={
            "symbol": "BTCUSDT",
            "side": "long",
            "orderType": "market",
            "margin": 2000,
            "leverage": 3,
        },
    ).json()["position"]["id"]
    client.post(f"{mu}/advance", json={"toMin": 5 * 1440})
    client.post(f"{mu}/positions/{pos_id}/close")

    rev = client.post(f"{mu}/end").json()
    assert rev["summary"]["totalTrades"] == 1
    assert rev["benchmarks"]["hold"]["symbol"] == "BTCUSDT"
    assert set(rev["history"]) == set(data.ASSETS)
    assert rev["positions"][0]["entryPrice"] > 10_000  # real unscaled price on reveal!

    # Ended session rejects further trading/advancing; GET /reveal and PUT /review succeed.
    assert client.post(f"{mu}/advance", json={"stepCandles": 1}).status_code == 409
    assert client.get(f"{mu}/reveal").status_code == 200
    assert client.put(f"{mu}/positions/{pos_id}/review", json={"again": True}).json() == {
        "id": pos_id,
        "again": True,
    }
    assert client.get(mu).json()["positions"][0]["again"] is True

    # 3. Replay near dataset start (< 130 days prior history) still compares against Hold.
    early = client.post(
        "/api/sessions",
        json={"mode": "replay", "symbol": "ETHUSDT", "startTs": _utc_min("2024-01-10 00:00")},
    ).json()
    client.post(f"/api/sessions/{early['id']}/advance", json={"stepCandles": 4, "tf": "1d"})
    early_rev = client.post(f"/api/sessions/{early['id']}/end").json()
    assert early_rev["benchmarks"]["hold"]["symbol"] == "ETHUSDT"

    # 4. ETH-only trade selects ETH Hold, and zero-duration Reveal (cursorMin == 0) is crash-proof.
    eth_sess = client.post("/api/sessions", json={"mode": "practice", "symbol": "ETHUSDT"}).json()
    eu = f"/api/sessions/{eth_sess['id']}"
    client.post(
        f"{eu}/orders",
        json={
            "symbol": "ETHUSDT",
            "side": "long",
            "orderType": "market",
            "margin": 1000,
            "leverage": 2,
        },
    )
    client.post(f"{eu}/advance", json={"toMin": 3 * 1440})
    eth_rev = client.post(f"{eu}/end").json()
    assert eth_rev["benchmarks"]["hold"]["symbol"] == "ETHUSDT"

    zero_sess = client.post("/api/sessions", json={"mode": "practice"}).json()
    zero_rev = client.post(f"/api/sessions/{zero_sess['id']}/end").json()
    assert zero_rev["summary"]["preTaxEquity"] == pytest.approx(10_000.0)
    assert zero_rev["benchmarks"]["hold"]["preTaxReturn"] == 0.0


def test_limit_order_fills_via_advance_and_emits_events(client: TestClient) -> None:
    start_ts = _utc_min("2024-06-10 12:00")
    sess = client.post(
        "/api/sessions",
        json={"mode": "replay", "symbol": "BTCUSDT", "startTs": start_ts, "tf": "5m"},
    ).json()
    url = f"/api/sessions/{sess['id']}"
    btc_mark = sess["markets"]["BTCUSDT"]["mark"]

    # Place a long limit well above mark so the very next bar opens below limit and fills immediately!
    placed = client.post(
        f"{url}/orders",
        json={
            "symbol": "BTCUSDT",
            "side": "long",
            "orderType": "limit",
            "margin": 1000,
            "leverage": 5,
            "limitPrice": btc_mark * 1.05,
            "tpPrice": btc_mark * 1.2,
            "slPrice": btc_mark * 0.8,
        },
    ).json()
    order_id = placed["order"]["id"]
    assert placed["order"]["status"] == "pending"

    # Edit order TP/SL before fill.
    patched = client.patch(f"{url}/orders/{order_id}", json={"clearTp": True}).json()
    assert patched["order"]["tpPrice"] is None

    # Advance 1 bar -> limit fills at open with maker fee and emits a 'fill' event.
    adv = client.post(f"{url}/advance", json={"stepCandles": 1}).json()
    assert len(adv["events"]) == 1
    assert adv["events"][0]["kind"] == "fill"
    assert adv["events"][0]["orderId"] == order_id
    assert len(adv["positions"]) == 1
    assert adv["positions"][0]["entrySlippage"] == 0.0
    assert adv["positions"][0]["entryFee"] == pytest.approx(1000.0 * 5.0 * 0.0002)

    # All 5 markets stay synchronized on the exact same clock.
    for sym in data.ASSETS:
        c = client.get(f"{url}/candles", params={"symbol": sym, "tf": "5m", "limit": 5}).json()
        assert c["mark"] == pytest.approx(adv["markets"][sym]["mark"], rel=1e-6)


def test_crash_proof_tradfi_only_session_reveal(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    market_dir = tmp_path / "markets"
    db_dir = tmp_path / "db"
    market_dir.mkdir()
    db_dir.mkdir()
    build_synthetic_markets(market_dir, symbols=["XAUUSD"], days=200)

    monkeypatch.setattr(data, "DATA_DIR", market_dir)
    monkeypatch.setattr(store, "DATA_DIR", db_dir)
    data.clear_caches()

    with TestClient(app_module.app) as tradfi_client:
        sess = tradfi_client.post("/api/sessions", json={"mode": "practice"}).json()
        assert sess["activeSymbol"] == "XAUUSD"
        url = f"/api/sessions/{sess['id']}"
        tradfi_client.post(
            f"{url}/orders",
            json={
                "symbol": "XAUUSD",
                "side": "short",
                "orderType": "market",
                "margin": 1000,
                "leverage": 5,
            },
        )
        tradfi_client.post(f"{url}/advance", json={"stepCandles": 3, "tf": "1d"})
        rev = tradfi_client.post(f"{url}/end").json()
        assert rev["primarySymbol"] == "XAUUSD"
        assert rev["benchmarks"]["hold"]["symbol"] == "XAUUSD"
        expected_real_entry = (100.0 / rev["priceScales"]["XAUUSD"]) * (1.0 - 0.0005)
        assert rev["positions"][0]["entryPrice"] == pytest.approx(expected_real_entry, rel=1e-5)

    data.clear_caches()


def test_multithreaded_concurrency_atomicity_orders_close_and_advance(
    client: TestClient,
) -> None:
    start_ts = _utc_min("2024-06-10 12:00")
    sess = client.post(
        "/api/sessions",
        json={"mode": "replay", "symbol": "BTCUSDT", "startTs": start_ts, "tf": "5m"},
    ).json()
    sid = sess["id"]
    url = f"/api/sessions/{sid}"

    # 1. Double-spend guard: 6 colliding $6,000 market orders -> exactly 1 succeeds, 5 get 409.
    workers = 6
    barrier_spend = threading.Barrier(workers)

    def try_big_order() -> int:
        with TestClient(app_module.app) as c:
            barrier_spend.wait()
            resp = c.post(
                f"{url}/orders",
                json={
                    "symbol": "BTCUSDT",
                    "side": "long",
                    "orderType": "market",
                    "margin": 6000,
                    "leverage": 1,
                },
            )
            return resp.status_code

    with ThreadPoolExecutor(max_workers=workers) as pool:
        spend_codes = list(pool.map(lambda _: try_big_order(), range(workers)))
    assert spend_codes.count(200) == 1
    assert spend_codes.count(409) == workers - 1
    state_after_spend = client.get(url).json()
    assert state_after_spend["account"]["freeCash"] >= 0
    btc_pos_id = state_after_spend["positions"][0]["id"]

    # 2. Hedge-lock race guard: 3 longs + 3 shorts collide on ETHUSDT -> only one side succeeds!
    barrier_hedge = threading.Barrier(workers)
    sides = ["long", "short", "long", "short", "long", "short"]

    def try_hedge(side: str) -> int:
        with TestClient(app_module.app) as c:
            barrier_hedge.wait()
            resp = c.post(
                f"{url}/orders",
                json={
                    "symbol": "ETHUSDT",
                    "side": side,
                    "orderType": "market",
                    "margin": 200,
                    "leverage": 2,
                },
            )
            return resp.status_code

    with ThreadPoolExecutor(max_workers=workers) as pool:
        hedge_codes = list(pool.map(try_hedge, sides))
    assert all(code in (200, 409) for code in hedge_codes)
    eth_positions = [p for p in client.get(url).json()["positions"] if p["symbol"] == "ETHUSDT"]
    assert len(eth_positions) >= 1
    assert len({p["side"] for p in eth_positions}) == 1

    # 3. Double-close guard: 6 colliding closes on the same BTC position -> exactly 1 returns 200.
    barrier_close = threading.Barrier(workers)

    def try_close() -> int:
        with TestClient(app_module.app) as c:
            barrier_close.wait()
            return c.post(f"{url}/positions/{btc_pos_id}/close").status_code

    with ThreadPoolExecutor(max_workers=workers) as pool:
        close_codes = list(pool.map(lambda _: try_close(), range(workers)))
    assert close_codes.count(200) == 1
    assert close_codes.count(409) == workers - 1

    # 4. Concurrent advance with pending limit: limit fills exactly once, zero duplicate positions!
    btc_mark = client.get(url).json()["markets"]["BTCUSDT"]["mark"]
    limit_resp = client.post(
        f"{url}/orders",
        json={
            "symbol": "BTCUSDT",
            "side": "long",
            "orderType": "limit",
            "margin": 500,
            "leverage": 2,
            "limitPrice": btc_mark * 1.1,
        },
    ).json()
    limit_order_id = limit_resp["order"]["id"]
    barrier_adv = threading.Barrier(workers)

    def try_advance() -> int:
        with TestClient(app_module.app) as c:
            barrier_adv.wait()
            return c.post(f"{url}/advance", json={"toMin": 15}).status_code

    with ThreadPoolExecutor(max_workers=workers) as pool:
        adv_codes = list(pool.map(lambda _: try_advance(), range(workers)))
    assert all(code == 200 for code in adv_codes)
    final_state = client.get(url).json()
    assert final_state["cursorMin"] == 15
    filled_from_limit = [p for p in final_state["positions"] if p["orderId"] == limit_order_id]
    assert len(filled_from_limit) == 1


def test_pending_crypto_limit_blocks_tradfi_skip_and_skip_closed_near_dataset_end(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    fri_close = _utc_min("2024-06-07 22:00")
    sess = client.post(
        "/api/sessions",
        json={"mode": "replay", "symbol": "XAUUSD", "startTs": fri_close, "tf": "5m"},
    ).json()
    url = f"/api/sessions/{sess['id']}"
    eth_mark = sess["markets"]["ETHUSDT"]["mark"]

    # Stage ONLY a pending ETHUSDT limit order (no open crypto positions).
    staged = client.post(
        f"{url}/orders",
        json={
            "symbol": "ETHUSDT",
            "side": "long",
            "orderType": "limit",
            "margin": 500,
            "leverage": 2,
            "limitPrice": eth_mark * 0.5,
        },
    )
    assert staged.status_code == 200

    # Pending 24/7 crypto limit order blocks TradFi weekend auto-skip!
    adv = client.post(f"{url}/advance", json={"stepCandles": 1}).json()
    assert adv["skippedClosed"] is False
    assert adv["nowTs"] == fri_close + 5

    # When next_open_ts returns None (near end of dataset), skipClosed clamps cleanly to max_ts.
    _, max_ts = data.common_bounds(data.ready_symbols())
    monkeypatch.setattr(data, "next_open_ts", lambda _sym, _after: None)
    clamped = client.post(f"{url}/advance", json={"skipClosed": True}).json()
    assert clamped["skippedClosed"] is True
    assert clamped["nowTs"] == max_ts
    assert clamped["hasMore"] is False


def test_practice_never_starts_in_the_2023_histdata_holes(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    symbols = ["BTCUSDT", "XAUUSD"]
    build_synthetic_markets(tmp_path, symbols, start="2023-01-02 00:00", days=240)
    monkeypatch.setattr(data, "DATA_DIR", tmp_path)
    data.clear_caches()

    hours = range(_utc_min("2023-01-02 01:00"), _utc_min("2023-08-28 00:00"), 60)
    valid = [ts for ts in hours if sessions._is_valid_practice_start(ts, symbols)]
    before = [ts for ts in valid if ts < _utc_min("2023-04-01 00:00")]
    after = [ts for ts in valid if ts > _utc_min("2023-04-01 00:00")]
    # The 30 days every session is guaranteed must not reach the holes either.
    assert before[-1] == _utc_min("2023-01-20 00:00")
    assert after[0] == _utc_min("2023-07-31 00:00")
    assert sessions._is_valid_practice_start(_utc_min("2023-04-05 12:00"), ["BTCUSDT"])
    data.clear_caches()


def test_session_stops_where_the_first_market_runs_out_of_bars(
    client: TestClient, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    fri_close = _utc_min("2024-06-07 22:00")
    for symbol in ("BTCUSDT", "XAUUSD"):
        frame = data.bars_5m(symbol)
        if symbol == "XAUUSD":
            frame = frame[frame.index < pd.Timestamp("2024-06-07 22:00", tz="UTC")]
        frame.to_parquet(tmp_path / f"{symbol}_5m.parquet")
    monkeypatch.setattr(data, "DATA_DIR", tmp_path)
    data.clear_caches()

    body = {"mode": "replay", "symbol": "BTCUSDT", "startTs": fri_close - 60}
    url = f"/api/sessions/{client.post('/api/sessions', json=body).json()['id']}"
    for symbol in ("BTCUSDT", "XAUUSD"):
        order = {
            "symbol": symbol,
            "side": "long",
            "orderType": "market",
            "margin": 100,
            "leverage": 1,
        }
        assert client.post(f"{url}/orders", json=order).status_code == 200

    # Bitcoin has bars after Friday, gold does not: the shared clock stops for both.
    for symbol in ("BTCUSDT", "XAUUSD"):
        client.patch(f"{url}/view", json={"activeSymbol": symbol})
        for step in ({"stepCandles": 1, "tf": "1d"}, {"skipClosed": True}):
            state = client.post(f"{url}/advance", json=step).json()
            assert state["nowTs"] == fri_close
            assert state["hasMore"] is False
            assert state["skippedClosed"] is False

    # Both positions can still be closed at their last real price.
    for pos in state["positions"]:
        closed = client.post(f"{url}/positions/{pos['id']}/close")
        assert closed.status_code == 200
    assert client.post(f"{url}/end").status_code == 200


def test_order_position_edit_409_states_clear_sl_and_note_edit_past_untouched_tp(
    client: TestClient,
) -> None:
    start_ts = _utc_min("2024-06-10 12:00")
    sess = client.post(
        "/api/sessions",
        json={"mode": "replay", "symbol": "BTCUSDT", "startTs": start_ts, "tf": "5m"},
    ).json()
    url = f"/api/sessions/{sess['id']}"
    btc_mark = sess["markets"]["BTCUSDT"]["mark"]

    # 1. Cancel a pending limit order, verify clearSl beforehand and 409 after cancel.
    lim = client.post(
        f"{url}/orders",
        json={
            "symbol": "BTCUSDT",
            "side": "long",
            "orderType": "limit",
            "margin": 500,
            "leverage": 2,
            "limitPrice": btc_mark * 0.8,
            "slPrice": btc_mark * 0.7,
        },
    ).json()["order"]
    cleared_ord = client.patch(f"{url}/orders/{lim['id']}", json={"clearSl": True}).json()
    assert cleared_ord["order"]["slPrice"] is None
    client.delete(f"{url}/orders/{lim['id']}")
    assert client.patch(f"{url}/orders/{lim['id']}", json={"note": "too late"}).status_code == 409

    # 2. Filled market order cannot be edited (409); closed position cannot be edited (409).
    mkt = client.post(
        f"{url}/orders",
        json={
            "symbol": "BTCUSDT",
            "side": "long",
            "orderType": "market",
            "margin": 500,
            "leverage": 2,
            "slPrice": btc_mark * 0.9,
        },
    ).json()
    assert client.patch(f"{url}/orders/{mkt['order']['id']}", json={"note": "x"}).status_code == 409
    cleared_pos = client.patch(
        f"{url}/positions/{mkt['position']['id']}", json={"clearSl": True}
    ).json()
    assert cleared_pos["position"]["slPrice"] is None
    client.post(f"{url}/positions/{mkt['position']['id']}/close")
    assert (
        client.patch(
            f"{url}/positions/{mkt['position']['id']}", json={"note": "closed"}
        ).status_code
        == 409
    )

    # 3. Limit fills on a bar whose close is ALREADY past untouched TP (conservative same-bar rule
    # keeps position open): editing note AND tightening SL without touching TP must both succeed!
    ts_next, ohlcv_next = data.slice_5m_range("BTCUSDT", start_ts, start_ts + 5)
    assert len(ts_next) == 1
    next_open = float(ohlcv_next[0, 0])
    next_close = float(ohlcv_next[0, 3])
    # Pick a long limit above next_open so it fills at next_open, and TP strictly below next_close
    # if next_close > next_open (or use short if next_close <= next_open)!
    if next_close > next_open:
        side = "long"
        lim_px = next_open + (next_close - next_open) * 0.2
        tp_px = next_open + (next_close - next_open) * 0.5
        sl_px = next_open * 0.95
        tight_sl = next_close * 0.99
    else:
        side = "short"
        lim_px = next_open - (next_open - next_close) * 0.2
        tp_px = next_open - (next_open - next_close) * 0.5
        sl_px = next_open * 1.05
        tight_sl = next_close * 1.01

    fill_ord = client.post(
        f"{url}/orders",
        json={
            "symbol": "BTCUSDT",
            "side": side,
            "orderType": "limit",
            "margin": 500,
            "leverage": 2,
            "limitPrice": lim_px,
            "tpPrice": tp_px,
            "slPrice": sl_px,
        },
    ).json()["order"]
    adv = client.post(f"{url}/advance", json={"stepCandles": 1}).json()
    open_pos = next(p for p in adv["positions"] if p["orderId"] == fill_ord["id"])
    assert open_pos["status"] == "open"

    # Note update and SL update both succeed even though mark has already passed untouched TP!
    note_upd = client.patch(f"{url}/positions/{open_pos['id']}", json={"note": "trailing"})
    assert note_upd.status_code == 200
    sl_upd = client.patch(f"{url}/positions/{open_pos['id']}", json={"slPrice": tight_sl})
    assert sl_upd.status_code == 200
    assert sl_upd.json()["position"]["slPrice"] == pytest.approx(tight_sl, rel=1e-6)


def test_drawings_on_unsynced_symbol_return_409_not_500(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    market_dir = tmp_path / "markets"
    db_dir = tmp_path / "db"
    market_dir.mkdir()
    db_dir.mkdir()
    build_synthetic_markets(market_dir, symbols=["XAUUSD"], days=200)

    monkeypatch.setattr(data, "DATA_DIR", market_dir)
    monkeypatch.setattr(store, "DATA_DIR", db_dir)
    data.clear_caches()

    with TestClient(app_module.app) as c:
        sess = c.post("/api/sessions", json={"mode": "practice"}).json()
        url = f"/api/sessions/{sess['id']}"

        # Known but unsynced BTCUSDT must return 409 (never 500 FileNotFoundError!).
        resp_post = c.post(
            f"{url}/drawings",
            json={"symbol": "BTCUSDT", "tool": "horizontal", "points": [{"price": 100.0}]},
        )
        assert resp_post.status_code == 409
        assert c.get(f"{url}/drawings", params={"symbol": "BTCUSDT"}).status_code == 409
        # Unknown symbol still returns 404.
        assert (
            c.post(
                f"{url}/drawings",
                json={"symbol": "DOGEUSDT", "tool": "horizontal", "points": [{"price": 100.0}]},
            ).status_code
            == 404
        )
        assert c.get(f"{url}/drawings").status_code == 200

    data.clear_caches()


def test_practice_unscale_overflow_and_non_finite_drawing_return_409(client: TestClient) -> None:
    sess = client.post("/api/sessions", json={"mode": "practice", "symbol": "BTCUSDT"}).json()
    sid = sess["id"]
    url = f"/api/sessions/{sid}"

    # Practice scale for BTC (~100/42000 ~ 0.00238) makes 1e307 / scale overflow to inf -> 409!
    overflow_order = client.post(
        f"{url}/orders",
        json={
            "symbol": "BTCUSDT",
            "side": "long",
            "orderType": "market",
            "margin": 1000,
            "leverage": 2,
            "tpPrice": 1e307,
        },
    )
    assert overflow_order.status_code == 409

    overflow_drawing = client.post(
        f"{url}/drawings",
        json={
            "symbol": "BTCUSDT",
            "tool": "horizontal",
            "points": [{"time": -5, "price": 1e307}],
        },
    )
    assert overflow_drawing.status_code == 409

    with store.connect(write=True) as db, pytest.raises(ConflictError, match="finite"):
        sessions.create_drawing(
            db,
            sid,
            symbol="BTCUSDT",
            tool="horizontal",
            points=[{"time": -5, "price": float("nan")}],
            style={},
        )


def test_tradfi_sunday_reopening_stale_close_blocked_at_2300_allowed_at_2305(
    client: TestClient,
) -> None:
    fri_open = _utc_min("2024-06-07 21:55")
    sun_2300 = _utc_min("2024-06-09 23:00")
    sun_2305 = _utc_min("2024-06-09 23:05")

    sess = client.post(
        "/api/sessions",
        json={"mode": "replay", "symbol": "XAUUSD", "startTs": fri_open, "tf": "5m"},
    ).json()
    url = f"/api/sessions/{sess['id']}"

    # Open a Gold position while open on Friday, then advance explicitly to Sun 23:00.
    opened = client.post(
        f"{url}/orders",
        json={
            "symbol": "XAUUSD",
            "side": "long",
            "orderType": "market",
            "margin": 1000,
            "leverage": 2,
        },
    ).json()
    pos_id = opened["position"]["id"]

    at_2300 = client.post(f"{url}/advance", json={"toMin": sun_2300 - fri_open}).json()
    assert at_2300["nowTs"] == sun_2300
    assert at_2300["markets"]["XAUUSD"]["isOpen"] is False

    # At Sun 23:00 (bar 23:00 not completed; close is Friday's stale price): market order & manual close -> 409!
    assert (
        client.post(
            f"{url}/orders",
            json={
                "symbol": "XAUUSD",
                "side": "long",
                "orderType": "market",
                "margin": 500,
                "leverage": 2,
            },
        ).status_code
        == 409
    )
    assert client.post(f"{url}/positions/{pos_id}/close").status_code == 409

    # skipClosed=True from Sun 23:00 lands cleanly on Sun 23:05 (does NOT skip the opening bar!).
    at_2305 = client.post(f"{url}/advance", json={"skipClosed": True}).json()
    assert at_2305["skippedClosed"] is True
    assert at_2305["nowTs"] == sun_2305
    assert at_2305["markets"]["XAUUSD"]["isOpen"] is True

    # At Sun 23:05 (first Sunday bar completed): market order & manual close succeed!
    assert (
        client.post(
            f"{url}/orders",
            json={
                "symbol": "XAUUSD",
                "side": "long",
                "orderType": "market",
                "margin": 500,
                "leverage": 2,
            },
        ).status_code
        == 200
    )
    assert client.post(f"{url}/positions/{pos_id}/close").status_code == 200


def test_preview_last_ts_accuracy_and_reveal_open_position_tax_hold_5m_and_downsampling(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    market_dir = tmp_path / "markets"
    db_dir = tmp_path / "db"
    market_dir.mkdir()
    db_dir.mkdir()

    # Deterministic monotonic uptrend on BTCUSDT (15 days) so open-position profit & tax are guaranteed > 0.
    idx = pd.date_range("2024-06-01 00:00", periods=15 * 288, freq="5min", tz="UTC")
    step = np.arange(len(idx), dtype=np.float64)
    opens = 10_000.0 + step * 2.0
    closes = opens + 1.5
    frame = pd.DataFrame(
        {
            "open": opens,
            "high": closes + 0.5,
            "low": opens - 0.5,
            "close": closes,
            "volume": 10.0,
            "missing": False,
        },
        index=idx,
    )
    frame.to_parquet(market_dir / "BTCUSDT_5m.parquet")

    monkeypatch.setattr(data, "DATA_DIR", market_dir)
    monkeypatch.setattr(store, "DATA_DIR", db_dir)
    data.clear_caches()

    with TestClient(app_module.app) as c:
        # 1. preview_market() on 1d returns exact 5m firstTs/lastTs matching list_markets().
        mkt = next(m for m in c.get("/api/markets").json() if m["symbol"] == "BTCUSDT")
        prev_1d = c.get("/api/markets/BTCUSDT/preview", params={"tf": "1d"}).json()
        assert prev_1d["firstTs"] == mkt["firstTs"]
        assert prev_1d["lastTs"] == mkt["lastTs"]

        # 2. Non-hour-aligned start (12:15) and >7-day span (10d + 20m -> 12:35) with an OPEN position.
        start_ts = _utc_min("2024-06-02 12:15")
        sess = c.post(
            "/api/sessions",
            json={"mode": "replay", "symbol": "BTCUSDT", "startTs": start_ts, "taxRate": 0.25},
        ).json()
        sid = sess["id"]
        url = f"/api/sessions/{sid}"
        c.post(
            f"{url}/orders",
            json={
                "symbol": "BTCUSDT",
                "side": "long",
                "orderType": "market",
                "margin": 5000,
                "leverage": 2,
            },
        )
        span_min = 10 * 1440 + 20
        c.post(f"{url}/advance", json={"toMin": span_min})

        # Inject 600 synthetic equity points with an interior drawdown dip to verify downsampling
        # caps equityCurve at 500 while maxDrawdown is computed on the full un-downsampled series.
        with store.connect(write=True) as db:
            for k in range(1, 601):
                eq_val = 5000.0 if k == 300 else 10_000.0 + k
                db.execute(
                    "INSERT OR REPLACE INTO equity_points (session_id, at_min, equity) VALUES (?, ?, ?)",
                    (sid, k * 5, eq_val),
                )

        rev = c.post(f"{url}/end").json()
        summary = rev["summary"]
        assert summary["openPositions"] == 1
        assert summary["unrealizedPnl"] > 0
        assert summary["realizedTaxOwed"] == 0.0
        expected_mtm_tax = (summary["preTaxEquity"] - 10_000.0) * 0.25
        assert summary["taxOwed"] == pytest.approx(expected_mtm_tax, abs=1e-4)
        assert summary["afterTaxEquity"] == pytest.approx(
            summary["preTaxEquity"] - expected_mtm_tax, abs=1e-4
        )
        assert len(rev["equityCurve"]) <= MAX_BENCHMARK_POINTS
        assert summary["maxDrawdown"] <= -0.5

        # Ended session list summary matches Reveal after-tax equity.
        listed = next(item for item in c.get("/api/sessions").json() if item["id"] == sid)
        assert listed["afterTaxEquity"] == pytest.approx(summary["afterTaxEquity"], abs=1e-4)

        # Hold benchmark covers the EXACT 5m [start_ts, end_ts] window (not dropped to 1h!).
        hold = rev["benchmarks"]["hold"]
        _, ohlcv_5m = data.slice_5m_range("BTCUSDT", start_ts, start_ts + span_min)
        paid = float(ohlcv_5m[0, 0]) * (1.0 + 0.0005)
        qty = 10_000.0 / (paid * (1.0 + 0.0005))
        expected_hold_pre = qty * float(ohlcv_5m[-1, 3])
        assert hold["preTaxEquity"] == pytest.approx(expected_hold_pre, rel=1e-6)
        assert hold["equityCurve"][-1]["atMin"] == span_min
        assert len(hold["equityCurve"]) <= MAX_BENCHMARK_POINTS

        # 3. When all positions are closed, Reveal taxOwed == realizedTaxOwed identically.
        s2 = c.post(
            "/api/sessions",
            json={"mode": "replay", "symbol": "BTCUSDT", "startTs": start_ts, "taxRate": 0.25},
        ).json()
        u2 = f"/api/sessions/{s2['id']}"
        p2 = c.post(
            f"{u2}/orders",
            json={
                "symbol": "BTCUSDT",
                "side": "long",
                "orderType": "market",
                "margin": 5000,
                "leverage": 2,
            },
        ).json()["position"]["id"]
        c.post(f"{u2}/advance", json={"toMin": 1440})
        c.post(f"{u2}/positions/{p2}/close")
        rev2 = c.post(f"{u2}/end").json()
        assert rev2["summary"]["openPositions"] == 0
        assert rev2["summary"]["unrealizedPnl"] == 0.0
        assert rev2["summary"]["taxOwed"] == pytest.approx(
            rev2["summary"]["realizedTaxOwed"], abs=1e-4
        )

    data.clear_caches()


def test_multithreaded_reader_writer_snapshot_consistency(client: TestClient) -> None:
    start_ts = _utc_min("2024-06-10 12:00")
    sess = client.post(
        "/api/sessions",
        json={"mode": "replay", "symbol": "BTCUSDT", "startTs": start_ts, "tf": "5m"},
    ).json()
    url = f"/api/sessions/{sess['id']}"
    stop = threading.Event()
    snapshots: list[dict] = []
    lock = threading.Lock()
    errors: list[BaseException] = []

    def writer() -> None:
        try:
            with TestClient(app_module.app) as c:
                for step in range(25):
                    c.post(
                        f"{url}/orders",
                        json={
                            "symbol": "BTCUSDT",
                            "side": "long",
                            "orderType": "market",
                            "margin": 3000,
                            "leverage": 2,
                        },
                    )
                    c.post(f"{url}/cut", json={"startTs": start_ts + (step % 4) * 5})
        except BaseException as exc:  # noqa: BLE001
            errors.append(exc)
        finally:
            stop.set()

    def reader() -> None:
        try:
            with TestClient(app_module.app) as c:
                while not stop.is_set():
                    resp = c.get(url)
                    assert resp.status_code == 200
                    with lock:
                        snapshots.append(resp.json())
        except BaseException as exc:  # noqa: BLE001
            errors.append(exc)

    with ThreadPoolExecutor(max_workers=4) as pool:
        futures = [pool.submit(writer), *(pool.submit(reader) for _ in range(3))]
        for f in futures:
            f.result()

    assert not errors
    assert len(snapshots) >= 10
    for snap in snapshots:
        acct = snap["account"]
        open_pos = [p for p in snap["positions"] if p["status"] == "open"]
        closed_pos = [p for p in snap["positions"] if p["status"] == "closed"]
        pending_ord = [o for o in snap["orders"] if o["status"] == "pending"]
        assert acct["freeCash"] >= 0
        direct = (
            acct["freeCash"]
            + sum(p["margin"] + p["unrealizedPnl"] for p in open_pos)
            + sum(o["margin"] for o in pending_ord)
        )
        reconstructed = (
            acct["startingEquity"]
            + sum(p["realizedPnl"] for p in closed_pos)
            + sum(p["unrealizedPnl"] - p["entryFee"] for p in open_pos)
        )
        assert acct["preTaxEquity"] == pytest.approx(direct, abs=1e-3)
        assert acct["preTaxEquity"] == pytest.approx(reconstructed, abs=1e-3)
        if not open_pos and not closed_pos and not pending_ord:
            assert acct["freeCash"] == pytest.approx(acct["startingEquity"], abs=1e-4)


def test_zero_taker_fee_huge_margin_overflow_and_nested_non_finite_drawing_return_409(
    client: TestClient,
) -> None:
    start_ts = _utc_min("2024-06-10 12:00")
    sess = client.post(
        "/api/sessions",
        json={"mode": "replay", "symbol": "BTCUSDT", "startTs": start_ts, "takerFee": 0.0},
    ).json()
    sid = sess["id"]
    url = f"/api/sessions/{sid}"

    # Huge margin (1e308) with leverage=50 and takerFee=0.0 must return 409 (never 500 or bypass!).
    overflow_resp = client.post(
        f"{url}/orders",
        json={
            "symbol": "BTCUSDT",
            "side": "long",
            "orderType": "market",
            "margin": 1e308,
            "leverage": 50,
        },
    )
    assert overflow_resp.status_code == 409
    assert client.get(url).json()["positions"] == []

    # Nested Inf in drawing points (via raw JSON literal 1e309 -> Infinity) must return 409!
    nested_inf = client.post(
        f"{url}/drawings",
        content=(
            '{"symbol":"BTCUSDT","tool":"path",'
            '"points":[{"time":-5,"price":42000.0,"meta":{"levels":[1.0, 1e309]}}],"style":{}}'
        ),
        headers={"Content-Type": "application/json"},
    )
    assert nested_inf.status_code == 409

    # Nested NaN inside drawing points raises ConflictError (409) and never enters SQLite.
    with store.connect(write=True) as db, pytest.raises(ConflictError, match="finite"):
        sessions.create_drawing(
            db,
            sid,
            symbol="BTCUSDT",
            tool="path",
            points=[{"time": -5, "price": 42000.0, "meta": {"levels": [float("nan")]}}],
            style={},
        )
