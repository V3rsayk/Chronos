"""Opt in with CHRONOS_TEST_MARKETS pointing at the five synced 5m parquet files."""

import os
import shutil
from pathlib import Path

import pandas as pd
import pytest
from fastapi.testclient import TestClient

from chronos import app, data, sessions, store

SYMBOLS = ("BTCUSDT", "ETHUSDT", "XAUUSD", "SPXUSD", "NSXUSD")
SOURCE = os.environ.get("CHRONOS_TEST_MARKETS")
pytestmark = pytest.mark.skipif(not SOURCE, reason="set CHRONOS_TEST_MARKETS to run real markets")


@pytest.fixture(scope="module")
def markets(tmp_path_factory):
    target = tmp_path_factory.mktemp("real_markets")
    for symbol in SYMBOLS:
        shutil.copyfile(Path(SOURCE) / f"{symbol}_5m.parquet", target / f"{symbol}_5m.parquet")
    return target


@pytest.fixture
def api(markets, tmp_path, monkeypatch):
    monkeypatch.setattr(data, "DATA_DIR", markets)
    monkeypatch.setattr(store, "DATA_DIR", tmp_path)
    data.clear_caches()
    try:
        with TestClient(app.app) as client:
            yield client
    finally:
        data.clear_caches()


START = pd.Timestamp("2024-06-10 12:00", tz="UTC")
TS = int(START.timestamp() // 60)


def post(api, url, **body):
    response = api.post(url, json=body)
    assert response.status_code == 200, response.text
    return response.json()


def order(symbol="BTCUSDT", side="long", leverage=2, **params):
    return {
        "symbol": symbol,
        "side": side,
        "leverage": leverage,
        "margin": 500,
        "orderType": "market",
    } | params


def test_practice_hidden_bars_and_reveal(api, markets, monkeypatch):
    # Fix only the random start so the oracle includes an open session on every exchange.
    monkeypatch.setattr(sessions, "pick_practice_start", lambda _: TS)
    state = post(api, "/api/sessions", mode="practice", symbol="BTCUSDT")
    url = f"/api/sessions/{state['id']}"
    assert set(state["markets"]) == set(SYMBOLS)
    assert all(m["mark"] == pytest.approx(100) for m in state["markets"].values())
    assert api.get(url + "/reveal").status_code == 409
    assert api.post(url + "/cut", json={"startTs": TS}).status_code == 409
    drawing = post(
        api, url + "/drawings", symbol="BTCUSDT", tool="horizontal", points=[{"price": 101.5}]
    )
    position = post(api, url + "/orders", **order())["position"]
    assert position["entryPrice"] == pytest.approx(100.05)
    assert position["qty"] * position["entryPrice"] == pytest.approx(1000)
    current = post(api, url + "/advance", toMin=15)
    for payload in (state, current, api.get(url).json(), api.get("/api/sessions").json()[0]):
        for key in ("startTs", "nowTs", "startDate", "endDate", "priceScales"):
            assert payload.get(key) is None

    bases = {}
    for symbol in SYMBOLS:
        frame = pd.read_parquet(markets / f"{symbol}_5m.parquet")
        base = bases[symbol] = frame.at[START - pd.Timedelta(minutes=5), "close"]
        visible = frame.loc[START.normalize() : START + pd.Timedelta(minutes=10)]
        for tf, offset in (("5m", 10), ("30m", 0), ("1h", 0), ("1d", -720)):
            params = {"symbol": symbol, "tf": tf, "limit": 10}
            capped = api.get(url + "/candles", params=params | {"before": -130 * 1440}).json()
            assert capped["candles"] == [] and not capped["hasMoreBefore"]
            # Even a future pagination bound must exclude the rest of the forming bar.
            result = api.get(url + "/candles", params=params | {"before": 1440}).json()
            rows = visible.loc[START + pd.Timedelta(minutes=offset) :]
            bar = result["candles"][-1]
            assert all(-130 * 1440 <= b[0] < 15 for b in result["candles"])
            assert bar[0] == offset
            prices = [rows.open.iloc[0], rows.high.max(), rows.low.min(), rows.close.iloc[-1]]
            assert bar[1:5] == pytest.approx([p * 100 / base for p in prices], abs=1e-7)
            assert bar[5] == pytest.approx(rows.volume.sum(), abs=0.0001)
            assert result["mark"] == pytest.approx(bar[4])
            assert current["markets"][symbol]["mark"] == pytest.approx(bar[4])

    post(api, url + f"/positions/{position['id']}/close")
    later = post(api, url + "/advance", toMin=100 * 1440)
    assert later["cursorMin"] == 100 * 1440 and later["hasMore"]
    assert later["nowTs"] is None
    assert api.get(url + "/drawings").json() == [drawing]
    revealed = post(api, url + "/end")
    assert revealed["startTs"] == TS and revealed["endTs"] == TS + 100 * 1440
    assert revealed["priceScales"] == pytest.approx({s: 100 / p for s, p in bases.items()})
    assert api.get(url + "/reveal").json()["summary"] == revealed["summary"]
    restored = api.get(url + "/drawings").json()[0]
    assert restored["id"] == drawing["id"]
    assert restored["points"][0]["price"] == pytest.approx(bases["BTCUSDT"] * 1.015)


def test_replay_cut_and_common_bounds(api, markets):
    state = post(api, "/api/sessions", mode="replay", startTs=TS, symbol="BTCUSDT")
    url = f"/api/sessions/{state['id']}"
    drawing = post(
        api,
        url + "/drawings",
        symbol="XAUUSD",
        tool="trendline",
        points=[{"time": -60, "price": 2300}, {"time": -5, "price": 2305}],
    )
    post(api, url + "/orders", **order())
    post(api, url + "/advance", toMin=60)
    cut = post(api, url + "/cut", startTs=TS + 62)
    assert cut["startTs"] == TS + 60 and cut["cursorMin"] == 0
    assert cut["orders"] == cut["positions"] == []
    assert cut["account"]["freeCash"] == state["account"]["startingEquity"]
    saved = api.get(url + "/drawings").json()[0]
    assert saved["id"] == drawing["id"]
    assert saved["points"] == [{"time": -120, "price": 2300}, {"time": -65, "price": 2305}]

    indexes = [pd.read_parquet(path, columns=[]).index for path in markets.glob("*.parquet")]
    earliest = int(max(i[0] for i in indexes).timestamp() // 60) + 5
    latest = int(min(i[-1] for i in indexes).timestamp() // 60)
    assert post(api, url + "/cut", startTs=0)["startTs"] == earliest
    assert post(api, url + "/cut", startTs=10**9)["startTs"] == latest
    end = post(api, url + "/advance", toMin=1000)
    assert end["nowTs"] == latest + 5 and not end["hasMore"]


def test_replay_stacked_longs_gold_limit_and_settlement(api):
    state = post(api, "/api/sessions", mode="replay", startTs=TS, symbol="BTCUSDT", taxRate=0.25)
    url = f"/api/sessions/{state['id']}"
    orders = url + "/orders"
    # BTC dips below 69,400 before rallying past 70,000 in this real session.
    winner = post(api, orders, **order(leverage=5, tpPrice=70000))["position"]
    loser = post(api, orders, **order(leverage=2, slPrice=69400))["position"]
    assert winner["id"] != loser["id"]
    assert api.post(orders, json=order(side="short")).status_code == 409
    short = post(api, orders, **order("XAUUSD", "short"))["position"]
    assert short["entryPrice"] == pytest.approx(state["markets"]["XAUUSD"]["mark"] * 0.9995)
    live = api.get(url).json()["positions"]
    assert sorted((p["symbol"], p["side"], p["leverage"]) for p in live) == [
        ("BTCUSDT", "long", 2),
        ("BTCUSDT", "long", 5),
        ("XAUUSD", "short", 2),
    ]
    post(api, url + f"/positions/{short['id']}/close")
    pending = post(api, orders, **order(orderType="limit", limitPrice=69400, tpPrice=70000))[
        "order"
    ]
    assert pending["status"] == "pending"
    settled = post(api, url + "/advance", toMin=720)
    (fill,) = [e for e in settled["events"] if e["kind"] == "fill"]
    assert fill["orderId"] == pending["id"] and fill["price"] == 69400
    positions = {p["id"]: p for p in settled["positions"]}
    assert positions[fill["positionId"]]["entryFee"] == pytest.approx(1000 * 0.0002)
    assert positions[winner["id"]]["entryFee"] == pytest.approx(2500 * 0.0005)
    assert positions[loser["id"]]["closeReason"] == "sl"
    assert positions[loser["id"]]["exitPrice"] == pytest.approx(69400 * 0.9995)
    for pid in (winner["id"], fill["positionId"]):
        assert positions[pid]["closeReason"] == "tp"
        assert positions[pid]["exitPrice"] == 70000
    fees = gross = 0
    for p in positions.values():
        rate = 0.0002 if p["closeReason"] == "tp" else 0.0005
        qty = p["margin"] * p["leverage"] / p["entryPrice"]
        exit_fee = qty * p["exitPrice"] * rate
        assert p["exitFee"] == pytest.approx(exit_fee, abs=1e-6)
        fees += p["entryFee"] + exit_fee
        gross += qty * (p["exitPrice"] - p["entryPrice"]) * (1 if p["side"] == "long" else -1)
    net = gross - fees
    assert net > 0
    acct = settled["account"]
    assert acct["totalFees"] == pytest.approx(fees)
    assert acct["netRealizedPnl"] == pytest.approx(net)
    assert acct["taxOwed"] == pytest.approx(net * 0.25)
    assert acct["afterTaxEquity"] == pytest.approx(10000 + net * 0.75, abs=1e-5)
    summary = post(api, url + "/end")["summary"]
    assert summary["totalTrades"] == 4 and summary["openPositions"] == 0
    assert summary["afterTaxEquity"] == acct["afterTaxEquity"]
