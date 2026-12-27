import hashlib
import io
import threading
import zipfile
from pathlib import Path
from unittest.mock import MagicMock

import httpx
import numpy as np
import pandas as pd
import pytest

from chronos import data
from chronos.data import (
    ASSETS,
    COLUMNS,
    FIRST_MONTH,
    FIRST_YEAR,
    TF_MINUTES,
    SyncManager,
    _fetch_binance_month,
    _fetch_histdata_period,
    _parse_histdata_form,
    _write_parquet_atomic,
    clear_caches,
    common_bounds,
    daily,
    fill_gaps,
    hourly,
    is_market_open,
    is_ready,
    last_close_before,
    market_bars,
    next_open_ts,
    parquet_path,
    parse_histdata_zip,
    parse_month,
    ready_symbols,
    revealed_bars,
    slice_5m_range,
)


def _zip_bytes(files: dict[str, str]) -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as zipped:
        for name, content in files.items():
            zipped.writestr(name, content)
    return buf.getvalue()


def _utc_min(ts: str) -> int:
    return int(pd.Timestamp(ts, tz="UTC").timestamp()) // 60


def _http_404(url: str = "https://example.test/missing") -> httpx.HTTPStatusError:
    req = httpx.Request("GET", url)
    resp = httpx.Response(404, request=req)
    return httpx.HTTPStatusError("404 Not Found", request=req, response=resp)


def _make_5m_frame(index: pd.DatetimeIndex, base: float = 100.0) -> pd.DataFrame:
    n = len(index)
    step = np.arange(n, dtype=np.float64)
    opens = base + step * 0.5
    closes = opens + 0.25
    highs = closes + 0.4
    lows = opens - 0.3
    volumes = 10.0 + (step % 7)
    return pd.DataFrame(
        {
            "open": opens,
            "high": highs,
            "low": lows,
            "close": closes,
            "volume": volumes,
            "missing": False,
        },
        index=index,
    )


@pytest.fixture
def synthetic_markets(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    monkeypatch.setattr(data, "DATA_DIR", tmp_path)
    clear_caches()

    # 24/7 crypto: Thu 2024-01-04 00:00 through Mon 2024-01-08 23:55 = 5 full days.
    btc_idx = pd.date_range("2024-01-04 00:00", "2024-01-08 23:55", freq="5min", tz="UTC")
    _make_5m_frame(btc_idx, base=40_000.0).to_parquet(parquet_path("BTCUSDT"))

    # TradFi Gold: Thu..Fri 21:55 (with one quiet 1-bar gap at Fri 10:05 and 2-bar gap at
    # Fri 11:05..11:10), closed all weekend, reopens Sun 23:00 through Mon 23:55.
    xau_thu_fri = pd.date_range("2024-01-04 00:00", "2024-01-05 21:55", freq="5min", tz="UTC")
    drop_quiet = pd.DatetimeIndex(
        [
            pd.Timestamp("2024-01-05 10:05", tz="UTC"),
            pd.Timestamp("2024-01-05 11:05", tz="UTC"),
            pd.Timestamp("2024-01-05 11:10", tz="UTC"),
        ]
    )
    xau_thu_fri = xau_thu_fri.difference(drop_quiet)
    xau_sun_mon = pd.date_range("2024-01-07 23:00", "2024-01-08 23:55", freq="5min", tz="UTC")
    xau_idx = xau_thu_fri.append(xau_sun_mon)
    _make_5m_frame(xau_idx, base=2_000.0).to_parquet(parquet_path("XAUUSD"))

    yield tmp_path
    clear_caches()


def test_asset_registry_and_constants() -> None:
    assert list(ASSETS) == ["BTCUSDT", "ETHUSDT", "XAUUSD", "SPXUSD", "NSXUSD"]
    assert ASSETS["BTCUSDT"].source == "binance"
    assert ASSETS["BTCUSDT"].is_24_7 is True
    assert ASSETS["ETHUSDT"].short == "ETH"
    assert ASSETS["XAUUSD"].source == "histdata"
    assert ASSETS["XAUUSD"].source_code == "xauusd"
    assert ASSETS["XAUUSD"].is_24_7 is False
    assert ASSETS["SPXUSD"].name == "S&P 500"
    assert ASSETS["NSXUSD"].short == "NDX"
    assert TF_MINUTES == {"5m": 5, "30m": 30, "1h": 60, "1d": 1440}
    assert FIRST_YEAR == 2018
    assert FIRST_MONTH == "2018-01"
    assert COLUMNS == ["open", "high", "low", "close", "volume"]


@pytest.mark.parametrize("scale", [10**3, 10**6])
def test_binance_archives_in_milliseconds_and_microseconds(scale: int) -> None:
    archive = _zip_bytes(
        {
            "BTCUSDT-5m-2025-01.csv": (
                f"{1735689600 * scale},1,3,0.5,2,9,0,0,0,0,0,0\n"
                f"{1735689900 * scale},2,4,1.5,3,12,0,0,0,0,0,0\n"
            )
        }
    )
    month = parse_month(archive)
    assert month.index[0] == pd.Timestamp("2025-01-01 00:00", tz="UTC")
    assert month.index[1] == pd.Timestamp("2025-01-01 00:05", tz="UTC")
    assert month.iloc[0].tolist() == [1.0, 3.0, 0.5, 2.0, 9.0]
    assert month.iloc[1].tolist() == [2.0, 4.0, 1.5, 3.0, 12.0]


def test_fill_gaps_5m_default_and_hourly_override() -> None:
    times = pd.to_datetime(["2020-01-01 00:00", "2020-01-01 00:15"], utc=True)
    frame = pd.DataFrame([[1.0, 4.0, 1.0, 2.0, 9.0], [3.0, 3.5, 2.5, 3.0, 7.0]], times, COLUMNS)
    filled = fill_gaps(frame)
    assert len(filled) == 4
    assert filled["missing"].tolist() == [False, True, True, False]
    assert filled.iloc[1][COLUMNS].tolist() == [2.0, 2.0, 2.0, 2.0, 0.0]
    assert filled.iloc[2][COLUMNS].tolist() == [2.0, 2.0, 2.0, 2.0, 0.0]

    hours = pd.to_datetime(["2020-01-01 00:00", "2020-01-01 03:00"], utc=True)
    hourly_filled = fill_gaps(
        pd.DataFrame([[1.0, 4.0, 1.0, 2.0, 9.0], [3.0, 3.0, 3.0, 3.0, 9.0]], hours, COLUMNS),
        freq="1h",
    )
    assert hourly_filled["missing"].tolist() == [False, True, True, False]
    assert hourly_filled.iloc[1][COLUMNS].tolist() == [2.0, 2.0, 2.0, 2.0, 0.0]


def test_fetch_binance_month_checksum_verification() -> None:
    archive = _zip_bytes({"m.csv": f"{1735689600 * 1000},10,12,9,11,5,0,0,0,0,0,0\n"})
    digest = hashlib.sha256(archive).hexdigest()

    client = MagicMock(spec=httpx.Client)
    zip_resp = MagicMock(content=archive)
    zip_resp.raise_for_status.return_value = zip_resp
    sum_resp = MagicMock(text=f"{digest}  BTCUSDT-5m-2025-01.zip\n")
    sum_resp.raise_for_status.return_value = sum_resp
    client.get.side_effect = [zip_resp, sum_resp]

    parsed = _fetch_binance_month(client, "BTCUSDT", "2025-01")
    assert len(parsed) == 1
    assert parsed.iloc[0]["close"] == 11.0

    bad_sum = MagicMock(text="0000badchecksum  BTCUSDT-5m-2025-01.zip\n")
    bad_sum.raise_for_status.return_value = bad_sum
    client.get.side_effect = [zip_resp, bad_sum]
    with pytest.raises(ValueError, match="checksum mismatch"):
        _fetch_binance_month(client, "BTCUSDT", "2025-01")


def test_download_binance_skips_last_month_404_and_fails_on_earlier_404(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(data, "DATA_DIR", tmp_path)
    monkeypatch.setattr(data, "_binance_months", lambda: ["2025-01", "2025-02"])

    def fake_last_404(_client: httpx.Client, _symbol: str, month: str) -> pd.DataFrame:
        if month == "2025-02":
            raise _http_404()
        idx = pd.date_range("2025-01-01 00:00", periods=3, freq="5min", tz="UTC")
        return _make_5m_frame(idx, base=90_000.0)[COLUMNS]

    monkeypatch.setattr(data, "_fetch_binance_month", fake_last_404)
    frame = data.download_symbol("BTCUSDT")
    assert len(frame) == 3

    def fake_earlier_404(_client: httpx.Client, _symbol: str, month: str) -> pd.DataFrame:
        if month == "2025-01":
            raise _http_404()
        idx = pd.date_range("2025-02-01 00:00", periods=3, freq="5min", tz="UTC")
        return _make_5m_frame(idx, base=90_000.0)[COLUMNS]

    monkeypatch.setattr(data, "_fetch_binance_month", fake_earlier_404)
    with pytest.raises(httpx.HTTPStatusError):
        data.download_symbol("BTCUSDT")


def test_histdata_zip_to_utc_and_1m_to_5m_gapless() -> None:
    csv_lines = (
        # Friday winter: 2024-01-05 16:55..16:59 (UTC-5) -> 21:55..21:59 UTC (one 5m bar at 21:55)
        "20240105 165500;2040.0;2042.0;2039.5;2041.0;10\n"
        "20240105 165600;2041.0;2045.0;2040.5;2044.0;20\n"
        "20240105 165600;2041.0;2099.0;2000.5;2044.0;90\n"  # conflicting later copy ignored
        "20240105 165900;2044.0;2044.5;2038.0;2043.5;5\n"
        # Sunday evening reopen: 2024-01-07 18:00 (UTC-5) -> 23:00 UTC (weekend gap dropped!)
        "20240107 180000;2045.0;2046.0;2044.5;2045.5;3\n"
        # Summer date: 2024-07-02 12:00 (UTC-4) -> 16:00 UTC
        "20240702 120000;2330.0;2331.0;2329.0;2330.5;8\n"
    )
    archive = _zip_bytes(
        {
            "README.txt": "HistData readme comes first in zip order",
            "DAT_ASCII_XAUUSD_M1_2024.csv": csv_lines,
        }
    )

    frame = parse_histdata_zip(archive)
    assert len(frame) == 3
    assert list(frame.index) == [
        pd.Timestamp("2024-01-05 21:55", tz="UTC"),
        pd.Timestamp("2024-01-07 23:00", tz="UTC"),
        pd.Timestamp("2024-07-02 16:00", tz="UTC"),
    ]
    assert frame.iloc[0][COLUMNS].tolist() == [2040.0, 2045.0, 2038.0, 2043.5, 35.0]
    assert frame.iloc[1][COLUMNS].tolist() == [2045.0, 2046.0, 2044.5, 2045.5, 3.0]
    assert frame.iloc[2][COLUMNS].tolist() == [2330.0, 2331.0, 2329.0, 2330.5, 8.0]
    assert frame["missing"].tolist() == [False, False, False]


def _histdata_bar_starts(*stamps: str) -> list[str]:
    rows = "".join(f"{pd.Timestamp(s):%Y%m%d %H%M%S};100.0;101.0;99.0;100.5;0\n" for s in stamps)
    index = parse_histdata_zip(_zip_bytes({"DAT.csv": rows})).index
    assert index.is_monotonic_increasing and index.is_unique
    return [f"{ts:%Y-%m-%d %H:%M}" for ts in index]


@pytest.mark.parametrize(
    ("raw_open", "utc_open"),
    [
        # 2018 follows the US dates (11 March, 4 November), also between the US and European ones.
        ("2018-03-04 18:00", "2018-03-04 23:00"),
        ("2018-03-11 18:00", "2018-03-11 22:00"),
        ("2018-07-01 18:00", "2018-07-01 22:00"),
        ("2018-10-28 18:00", "2018-10-28 22:00"),
        ("2018-11-04 18:00", "2018-11-04 23:00"),
        # Since 2019 it follows the European dates (31 March, 27 October in 2019).
        ("2019-03-10 17:00", "2019-03-10 22:00"),
        ("2019-03-31 18:00", "2019-03-31 22:00"),
        ("2019-10-27 17:00", "2019-10-27 22:00"),
        ("2019-11-03 18:00", "2019-11-03 23:00"),
        ("2026-03-08 17:00", "2026-03-08 22:00"),
        ("2026-07-05 18:00", "2026-07-05 22:00"),
        ("2026-11-01 18:00", "2026-11-01 23:00"),
    ],
)
def test_histdata_sunday_open_is_18_00_in_new_york_all_year(raw_open: str, utc_open: str) -> None:
    assert _histdata_bar_starts(raw_open) == [utc_open]


@pytest.mark.parametrize(
    ("before", "during", "after", "expected"),
    [
        # Skipped hour, then repeated hour: first the US rule of 2018, then the European one.
        (
            "2018-03-11 01:55",
            "2018-03-11 02:30",
            "2018-03-11 03:00",
            ["2018-03-11 06:55", "2018-03-11 07:00"],
        ),
        (
            "2018-11-04 00:55",
            "2018-11-04 01:30",
            "2018-11-04 02:00",
            ["2018-11-04 04:55", "2018-11-04 07:00"],
        ),
        (
            "2024-03-30 19:55",
            "2024-03-30 20:30",
            "2024-03-30 21:00",
            ["2024-03-31 00:55", "2024-03-31 01:00"],
        ),
        (
            "2024-10-26 19:55",
            "2024-10-26 20:30",
            "2024-10-26 21:00",
            ["2024-10-26 23:55", "2024-10-27 02:00"],
        ),
    ],
)
def test_histdata_stamps_inside_a_clock_change_are_dropped(
    before: str, during: str, after: str, expected: list[str]
) -> None:
    assert _histdata_bar_starts(before, during, after) == expected
    assert _histdata_bar_starts(during) == []


def test_histdata_form_parser_scopes_to_download_form_and_handles_variants() -> None:
    # Duplicate inputs in a preceding search form must NOT pollute the download form.
    html = """
    <form id="search_form" action="/search">
      <input type="hidden" name="tk" value="WRONG_TOKEN" />
      <input type="hidden" name="date" value="1999" />
      <input type="hidden" name="fxpair" value="EURUSD" />
    </form>
    <form action='https://www.histdata.com/get.php' method='POST'>
      <INPUT value='right_tok' type='hidden' id='tk' name='tk' />
      <input value='2024' name='date' type='hidden' />
      <input name='datemonth' value='2024' />
      <input id='platform' value='ASCII' />
      <input value='M1' name='timeframe' />
      <input name='fxpair' value='XAUUSD' />
    </form>
    """
    fields = _parse_histdata_form(html)
    assert fields == {
        "tk": "right_tok",
        "date": "2024",
        "datemonth": "2024",
        "platform": "ASCII",
        "timeframe": "M1",
        "fxpair": "XAUUSD",
    }

    # Missing required field inside download form must NOT fall back to unrelated form.
    incomplete = """
    <form id="other"><input name="tk" value="LEAKED" /></form>
    <form id="file_down" action="/get.php">
      <input name="date" value="2024" />
    </form>
    """
    incomplete_fields = _parse_histdata_form(incomplete)
    assert "tk" not in incomplete_fields

    # Minimal fragment without any <form> tag still parses page-level inputs.
    bare = "<input name='tk' value='bare_tok' /><input name='date' value='2024' />"
    assert _parse_histdata_form(bare) == {"tk": "bare_tok", "date": "2024"}


def test_fetch_histdata_period_posts_form_with_referer_and_checks_zip() -> None:
    html = """
    <form id="file_down" action="/get.php" method="POST">
      <input type="hidden" name="tk" id="tk" value="token123" />
      <input type="hidden" name="date" id="date" value="2026" />
      <input type="hidden" name="datemonth" id="datemonth" value="202601" />
      <input type="hidden" name="platform" id="platform" value="ASCII" />
      <input type="hidden" name="timeframe" id="timeframe" value="M1" />
      <input type="hidden" name="fxpair" id="fxpair" value="XAUUSD" />
    </form>
    """
    valid_zip = _zip_bytes({"xau.csv": "20260102 100000;2600;2602;2599;2601;4\n"})

    client = MagicMock(spec=httpx.Client)
    get_resp = MagicMock(text=html)
    get_resp.raise_for_status.return_value = get_resp
    post_resp = MagicMock(content=valid_zip)
    post_resp.raise_for_status.return_value = post_resp
    client.get.return_value = get_resp
    client.post.return_value = post_resp

    df = _fetch_histdata_period(client, "xauusd", "202601")
    expected_url = (
        "https://www.histdata.com/download-free-forex-historical-data/"
        "?/ascii/1-minute-bar-quotes/xauusd/2026/1"
    )
    client.get.assert_called_once_with(expected_url)
    client.post.assert_called_once_with(
        "https://www.histdata.com/get.php",
        data={
            "tk": "token123",
            "date": "2026",
            "datemonth": "202601",
            "platform": "ASCII",
            "timeframe": "M1",
            "fxpair": "XAUUSD",
        },
        headers={"Referer": expected_url},
    )
    assert len(df) == 1
    assert df.index[0] == pd.Timestamp("2026-01-02 15:00", tz="UTC")

    # Missing required fields raises ValueError.
    missing_resp = MagicMock(text="<form id='file_down'><input name='date' value='2026'/></form>")
    missing_resp.raise_for_status.return_value = missing_resp
    client.get.return_value = missing_resp
    with pytest.raises(ValueError, match="Missing HistData form fields"):
        _fetch_histdata_period(client, "xauusd", "202601")

    # Non-ZIP body (e.g., rate limit / unavailable month HTML) raises ValueError.
    client.get.return_value = get_resp
    html_err = MagicMock(content=b"<html>Not available</html>")
    html_err.raise_for_status.return_value = html_err
    client.post.return_value = html_err
    with pytest.raises(ValueError, match="non-ZIP"):
        _fetch_histdata_period(client, "xauusd", "202601")


def test_download_histdata_strict_earlier_month_and_prior_year_fallback(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(data, "DATA_DIR", tmp_path)
    clear_caches()

    # 1. Earlier monthly error must raise (never silently produce an incomplete dataset).
    monkeypatch.setattr(data, "_histdata_periods", lambda: (["2024"], ["202501", "202502"]))

    def fail_earlier_month(_client: httpx.Client, _code: str, period: str) -> pd.DataFrame:
        if period == "202501":
            raise ValueError("HistData rate limit HTML")
        ts = "2024-01-02 10:00" if period == "2024" else "2025-02-02 10:00"
        return _make_5m_frame(pd.date_range(ts, periods=2, freq="5min", tz="UTC"), base=2000.0)

    monkeypatch.setattr(data, "_fetch_histdata_period", fail_earlier_month)
    with pytest.raises(ValueError, match="rate limit"):
        data.download_symbol("XAUUSD")
    assert not parquet_path("XAUUSD").exists()

    # 2. Prior-year annual ZIP failure falls back cleanly to its 12 monthly archives;
    #    only the just-completed monthly[-1] is allowed to skip.
    monkeypatch.setattr(data, "_histdata_periods", lambda: (["2023", "2024"], ["202501", "202502"]))
    seen_periods: list[str] = []

    def fallback_fetch(_client: httpx.Client, _code: str, period: str) -> pd.DataFrame:
        seen_periods.append(period)
        if period == "2024":
            raise _http_404()
        if period == "202502":
            raise ValueError("not published yet")
        if len(period) == 4:
            ts = f"{period}-06-01 10:00"
        else:
            ts = f"{period[:4]}-{period[4:]}-02 10:00"
        return _make_5m_frame(pd.date_range(ts, periods=2, freq="5min", tz="UTC"), base=2000.0)

    monkeypatch.setattr(data, "_fetch_histdata_period", fallback_fetch)
    progress_events: list[tuple[int, int]] = []
    frame = data.download_symbol("XAUUSD", on_progress=lambda d, t: progress_events.append((d, t)))
    assert seen_periods == [
        "2023",
        "2024",
        *[f"2024{m:02d}" for m in range(1, 13)],
        "202501",
        "202502",
    ]
    # 1 (2023) + 12 (2024 months) + 1 (202501) = 14 periods * 2 bars = 28 bars.
    assert len(frame) == 28
    assert progress_events[-1][0] == progress_events[-1][1]
    assert parquet_path("XAUUSD").is_file()
    assert not parquet_path("XAUUSD").with_suffix(".partial").exists()

    # 3. Older annual year (not prior year) failure must raise instead of falling back.
    def fail_older_year(_client: httpx.Client, _code: str, period: str) -> pd.DataFrame:
        if period == "2023":
            raise _http_404()
        return _make_5m_frame(
            pd.date_range("2024-01-02 10:00", periods=2, freq="5min", tz="UTC"), base=2000.0
        )

    monkeypatch.setattr(data, "_fetch_histdata_period", fail_older_year)
    with pytest.raises(httpx.HTTPStatusError):
        data.download_symbol("XAUUSD")


def test_write_parquet_atomic_cleans_up_partial_on_failure(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    target = tmp_path / "BTCUSDT_5m.parquet"
    partial = target.with_suffix(".partial")
    idx = pd.date_range("2024-01-04 00:00", periods=3, freq="5min", tz="UTC")
    frame = _make_5m_frame(idx, base=100.0)

    def failing_replace(self: Path, _dst: Path) -> Path:
        raise OSError("simulated disk error")

    monkeypatch.setattr(Path, "replace", failing_replace)
    with pytest.raises(OSError, match="simulated disk error"):
        _write_parquet_atomic(frame, target)
    assert not partial.exists()
    assert not target.exists()


def test_revealed_bars_zero_lookahead_across_all_timeframes(synthetic_markets: Path) -> None:
    # Choose an unaligned time: 2024-01-06 14:25 (inside 14:00..14:30 30m, 14:00..15:00 1h, 1d)
    now_ts = _utc_min("2024-01-06 14:25")
    tfs = ("5m", "30m", "1h", "1d")

    before = {tf: revealed_bars("BTCUSDT", tf, now_ts) for tf in tfs}

    # Verify canonical bar open timestamps and partial candle values.
    ts_5m, _ohlcv_5m = before["5m"]
    assert int(ts_5m[-1]) == _utc_min("2024-01-06 14:20")
    assert int(ts_5m[-1]) < now_ts

    for tf, bucket_str in (
        ("30m", "2024-01-06 14:00"),
        ("1h", "2024-01-06 14:00"),
        ("1d", "2024-01-06 00:00"),
    ):
        ts_tf, ohlcv_tf = before[tf]
        bucket = _utc_min(bucket_str)
        assert int(ts_tf[-1]) == bucket
        # Independently aggregate strictly revealed 5m bars in [bucket, now_ts).
        _m5_ts, m5_vals = slice_5m_range("BTCUSDT", bucket, now_ts)
        expected_partial = np.array(
            [
                m5_vals[0, 0],
                m5_vals[:, 1].max(),
                m5_vals[:, 2].min(),
                m5_vals[-1, 3],
                m5_vals[:, 4].sum(),
            ]
        )
        np.testing.assert_allclose(ohlcv_tf[-1], expected_partial)
        assert np.all(np.diff(ts_tf) > 0)

    # Mutate ALL future 5m bars (ts_min >= now_ts) wildly and confirm ZERO leakage!
    raw = pd.read_parquet(parquet_path("BTCUSDT"))
    cutoff = pd.Timestamp("2024-01-06 14:25", tz="UTC")
    mutated = raw.copy()
    mutated.loc[mutated.index >= cutoff, COLUMNS] *= 99.0
    mutated.to_parquet(parquet_path("BTCUSDT"))
    clear_caches()

    for tf in tfs:
        after_ts, after_ohlcv = revealed_bars("BTCUSDT", tf, now_ts)
        np.testing.assert_array_equal(after_ts, before[tf][0])
        np.testing.assert_array_equal(after_ohlcv, before[tf][1])

    # Advancing by 5m to 14:30 MUST reveal the mutated 14:25 bar on every timeframe.
    next_ts = now_ts + 5
    for tf in tfs:
        adv_ts, adv_ohlcv = revealed_bars("BTCUSDT", tf, next_ts)
        assert adv_ohlcv[-1, 3] > 1_000_000.0
        if tf == "5m":
            assert int(adv_ts[-1]) == now_ts


def test_revealed_bars_min_ts_before_ts_limit_and_validation(synthetic_markets: Path) -> None:
    now_ts = _utc_min("2024-01-06 14:25")
    floor = _utc_min("2024-01-06 10:00")

    # Invalid timeframe must raise ValueError even when limit <= 0.
    with pytest.raises(ValueError, match="Unsupported timeframe"):
        revealed_bars("BTCUSDT", "15m", now_ts, limit=0)  # type: ignore[arg-type]

    # Floor min_ts clips older bars while keeping the 14:00 partial hour.
    ts_h, _ = revealed_bars("BTCUSDT", "1h", now_ts, min_ts=floor)
    assert int(ts_h[0]) == floor
    assert int(ts_h[-1]) == _utc_min("2024-01-06 14:00")
    assert len(ts_h) == 5

    # Floor above the partial bucket excludes the partial bar too.
    ts_after_bucket, _ = revealed_bars("BTCUSDT", "1h", now_ts, min_ts=_utc_min("2024-01-06 14:05"))
    assert len(ts_after_bucket) == 0

    # Backward pagination with before_ts == oldest loaded timestamp produces zero overlap.
    page2_ts, _ = revealed_bars("BTCUSDT", "1h", now_ts, limit=3)
    assert list(page2_ts) == [
        _utc_min("2024-01-06 12:00"),
        _utc_min("2024-01-06 13:00"),
        _utc_min("2024-01-06 14:00"),
    ]
    page1_ts, _ = revealed_bars("BTCUSDT", "1h", now_ts, before_ts=int(page2_ts[0]), limit=3)
    assert list(page1_ts) == [
        _utc_min("2024-01-06 09:00"),
        _utc_min("2024-01-06 10:00"),
        _utc_min("2024-01-06 11:00"),
    ]
    assert int(page1_ts[-1]) < int(page2_ts[0])

    # before_ts equal to partial bucket excludes partial bar cleanly.
    no_partial_ts, _ = revealed_bars(
        "BTCUSDT", "1h", now_ts, before_ts=_utc_min("2024-01-06 14:00")
    )
    assert int(no_partial_ts[-1]) == _utc_min("2024-01-06 13:00")

    # limit=1 returns only the newest (partial) bar; limit=0 returns empty.
    one_ts, one_vals = revealed_bars("BTCUSDT", "1h", now_ts, limit=1)
    assert list(one_ts) == [_utc_min("2024-01-06 14:00")]
    assert one_vals.shape == (1, 5)
    zero_ts, zero_vals = revealed_bars("BTCUSDT", "1h", now_ts, limit=0)
    assert len(zero_ts) == 0 and zero_vals.shape == (0, 5)


def test_tradfi_gapless_bars_and_weekend_partial_handling(synthetic_markets: Path) -> None:
    # Saturday has no trading on XAUUSD, so 1d and 1h BarTables must skip Saturday completely.
    day_table = market_bars("XAUUSD", "1d")
    sat_min = _utc_min("2024-01-06 00:00")
    assert sat_min not in set(day_table.ts_min.tolist())

    # During Saturday noon, revealed_bars must not emit a fake Saturday partial candle.
    sat_noon = _utc_min("2024-01-06 12:30")
    ts_1d, _ = revealed_bars("XAUUSD", "1d", sat_noon)
    assert int(ts_1d[-1]) == _utc_min("2024-01-05 00:00")
    ts_1h, _ = revealed_bars("XAUUSD", "1h", sat_noon)
    assert int(ts_1h[-1]) == _utc_min("2024-01-05 21:00")

    # Aligned boundary emits completed bars only (no duplicate/partial bar).
    aligned_ts = _utc_min("2024-01-05 12:00")
    ts_30m, _ = revealed_bars("XAUUSD", "30m", aligned_ts)
    assert int(ts_30m[-1]) == _utc_min("2024-01-05 11:30")
    ts_1h_aligned, _ = revealed_bars("XAUUSD", "1h", aligned_ts)
    assert int(ts_1h_aligned[-1]) == _utc_min("2024-01-05 11:00")

    # TradFi mid-session partial bar must also have zero look-ahead.
    fri_mid = _utc_min("2024-01-05 10:20")
    before_xau = {tf: revealed_bars("XAUUSD", tf, fri_mid) for tf in ("5m", "30m", "1h", "1d")}
    raw_xau = pd.read_parquet(parquet_path("XAUUSD"))
    mutated_xau = raw_xau.copy()
    mutated_xau.loc[mutated_xau.index >= pd.Timestamp("2024-01-05 10:20", tz="UTC"), COLUMNS] *= 50
    mutated_xau.to_parquet(parquet_path("XAUUSD"))
    clear_caches()
    for tf, (expected_ts, expected_vals) in before_xau.items():
        got_ts, got_vals = revealed_bars("XAUUSD", tf, fri_mid)
        np.testing.assert_array_equal(got_ts, expected_ts)
        np.testing.assert_array_equal(got_vals, expected_vals)

    # Compatibility loaders: daily BTCUSDT is continuous calendar days; XAUUSD drops empty Saturday.
    assert len(daily("BTCUSDT")) == 5
    assert len(daily("XAUUSD")) == 4
    assert len(hourly("BTCUSDT")) == 5 * 24
    assert pd.Timestamp("2024-01-06 12:00", tz="UTC") not in hourly("XAUUSD").index


def test_parse_edge_cases_and_disjoint_common_bounds(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    assert parse_month(_zip_bytes({"empty.csv": ""})).empty
    with pytest.raises(ValueError, match="no CSV"):
        parse_histdata_zip(_zip_bytes({"README.txt": "no csv here"}))

    monkeypatch.setattr(data, "DATA_DIR", tmp_path)
    clear_caches()
    with pytest.raises(ValueError, match="No ready market"):
        common_bounds()

    # Disjoint market ranges must raise ValueError.
    btc_idx = pd.date_range("2020-01-01 00:00", periods=5, freq="5min", tz="UTC")
    xau_idx = pd.date_range("2024-01-01 00:00", periods=5, freq="5min", tz="UTC")
    _make_5m_frame(btc_idx).to_parquet(parquet_path("BTCUSDT"))
    _make_5m_frame(xau_idx).to_parquet(parquet_path("XAUUSD"))
    clear_caches()
    with pytest.raises(ValueError, match="no overlapping"):
        common_bounds(["BTCUSDT", "XAUUSD"])


def test_query_helpers_completed_bar_consistency_market_open_next_open_and_bounds(
    synthetic_markets: Path,
) -> None:
    assert is_ready("BTCUSDT") is True
    assert is_ready("XAUUSD") is True
    assert is_ready("ETHUSDT") is False
    assert ready_symbols() == ["BTCUSDT", "XAUUSD"]

    # slice_5m_range: aligned [prev_ts, new_ts) and unaligned disjoint completed-bar steps.
    t0 = _utc_min("2024-01-04 01:00")
    t1 = _utc_min("2024-01-04 01:15")
    sl_ts, sl_vals = slice_5m_range("BTCUSDT", t0, t1)
    assert list(sl_ts) == [t0, t0 + 5, t0 + 10]
    assert sl_vals.shape == (3, 5)
    empty_ts, empty_vals = slice_5m_range("BTCUSDT", t1, t0)
    assert len(empty_ts) == 0 and empty_vals.shape == (0, 5)

    # Unaligned consecutive slices have zero look-ahead, zero overlap, and partition [t0, t1).
    s1_ts, _ = slice_5m_range("BTCUSDT", t0, t0 + 3)
    s2_ts, _ = slice_5m_range("BTCUSDT", t0 + 3, t0 + 8)
    s3_ts, _ = slice_5m_range("BTCUSDT", t0 + 8, t0 + 15)
    assert list(s1_ts) == []
    assert list(s2_ts) == [t0]
    assert list(s3_ts) == [t0 + 5, t0 + 10]

    # last_close_before: completed-bar consistency (bar_ts + 5 <= ts_min) with zero look-ahead.
    start_ts = _utc_min("2024-01-04 00:00")
    btc_table = market_bars("BTCUSDT", "5m")
    assert last_close_before("BTCUSDT", start_ts) is None
    assert last_close_before("BTCUSDT", start_ts + 3) is None  # 00:00 bar not complete at 00:03
    assert last_close_before("BTCUSDT", start_ts + 5) == float(btc_table.ohlcv[0, 3])
    assert last_close_before("BTCUSDT", start_ts + 8) == float(btc_table.ohlcv[0, 3])
    assert last_close_before("BTCUSDT", start_ts + 10) == float(btc_table.ohlcv[1, 3])
    fri_last_close = last_close_before("XAUUSD", _utc_min("2024-01-05 22:00"))
    sun_before_open = last_close_before("XAUUSD", _utc_min("2024-01-07 23:00"))
    assert fri_last_close is not None
    assert sun_before_open == fri_last_close

    # is_market_open: [now_ts - 5, now_ts] window across aligned, mid-bar, close, weekend, gaps.
    sat_mid = _utc_min("2024-01-06 12:00")
    assert is_market_open("BTCUSDT", sat_mid) is True
    assert is_market_open("XAUUSD", _utc_min("2024-01-05 10:00")) is True  # aligned open
    assert is_market_open("XAUUSD", _utc_min("2024-01-05 10:03")) is True  # mid-bar unaligned
    assert is_market_open("XAUUSD", _utc_min("2024-01-05 10:05")) is True  # 1-bar quiet gap open
    assert is_market_open("XAUUSD", _utc_min("2024-01-05 11:10")) is False  # 2-bar gap closed
    assert is_market_open("XAUUSD", _utc_min("2024-01-05 21:55")) is True
    assert is_market_open("XAUUSD", _utc_min("2024-01-05 22:00")) is True  # close boundary
    assert is_market_open("XAUUSD", _utc_min("2024-01-05 22:05")) is False  # past close
    assert is_market_open("XAUUSD", sat_mid) is False  # weekend closed
    assert is_market_open("XAUUSD", _utc_min("2024-01-07 22:55")) is False  # just before reopen
    assert is_market_open("XAUUSD", _utc_min("2024-01-07 23:00")) is True  # Sunday open

    # next_open_ts: strictly > after_ts (never stalls on current bar timestamp!).
    assert next_open_ts("XAUUSD", _utc_min("2024-01-05 21:55")) == _utc_min("2024-01-07 23:00")
    assert next_open_ts("XAUUSD", sat_mid) == _utc_min("2024-01-07 23:00")
    assert next_open_ts("XAUUSD", _utc_min("2024-01-07 23:00")) == _utc_min("2024-01-07 23:05")
    assert next_open_ts("XAUUSD", _utc_min("2024-01-08 23:55")) is None
    assert next_open_ts("BTCUSDT", t0) == t0 + 5

    # common_bounds: (max_first_ts, min_last_ts_end)
    start_bound, end_bound = common_bounds()
    assert start_bound == _utc_min("2024-01-04 00:00")
    assert end_bound == _utc_min("2024-01-09 00:00")


def test_sync_manager_lifecycle_validation_retry_and_explicit_resync(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(data, "DATA_DIR", tmp_path)
    clear_caches()

    manager = SyncManager()
    initial = manager.status()
    assert initial["syncing"] is False
    assert initial["ready"] is False
    assert initial["readySymbols"] == []
    assert initial["markets"]["BTCUSDT"]["state"] == "missing"

    gate = threading.Event()
    calls: list[str] = []
    fail_eth_once = True

    def fake_download_symbol(symbol: str, on_progress=None) -> pd.DataFrame:
        nonlocal fail_eth_once
        calls.append(symbol)
        if on_progress:
            on_progress(1, 3)
        if symbol == "BTCUSDT" and not gate.is_set():
            gate.wait(timeout=2.0)
        if symbol == "ETHUSDT" and fail_eth_once:
            fail_eth_once = False
            raise RuntimeError("simulated network outage")
        idx = pd.date_range("2024-01-04 00:00", periods=12, freq="5min", tz="UTC")
        frame = _make_5m_frame(idx, base=100.0)
        frame.to_parquet(parquet_path(symbol))
        if on_progress:
            on_progress(3, 3)
        return frame

    monkeypatch.setattr(data, "download_symbol", fake_download_symbol)

    started = manager.start(["BTCUSDT", "ETHUSDT", "XAUUSD"])
    assert started["syncing"] is True
    assert started["markets"]["BTCUSDT"]["state"] in ("queued", "downloading")

    # Invalid symbol raises ValueError EVEN WHILE a sync is actively running.
    with pytest.raises(ValueError, match="Unknown market"):
        manager.start(["DOGEUSDT"])

    # Valid duplicate start while already syncing is idempotent (no duplicate work).
    duplicate = manager.start(["BTCUSDT"])
    assert duplicate["syncing"] is True

    gate.set()
    assert manager.wait(timeout=5.0) is True

    done = manager.status()
    assert done["syncing"] is False
    assert calls == ["BTCUSDT", "ETHUSDT", "XAUUSD"]
    assert done["markets"]["BTCUSDT"]["state"] == "ready"
    assert done["markets"]["BTCUSDT"]["done"] == 3
    assert done["markets"]["BTCUSDT"]["total"] == 3
    assert done["markets"]["ETHUSDT"]["state"] == "error"
    assert "simulated network outage" in (done["markets"]["ETHUSDT"]["error"] or "")
    assert done["markets"]["XAUUSD"]["state"] == "ready"
    assert done["readySymbols"] == ["BTCUSDT", "XAUUSD"]

    # Retry recovery via start() (missing markets automatically includes errored ETHUSDT).
    manager.start()
    assert manager.wait(timeout=5.0) is True
    recovered = manager.status()
    assert recovered["ready"] is True
    assert recovered["markets"]["ETHUSDT"]["state"] == "ready"
    assert recovered["markets"]["ETHUSDT"]["error"] is None
    assert recovered["markets"]["ETHUSDT"]["done"] == 3
    assert recovered["markets"]["ETHUSDT"]["total"] == 3

    # Explicit re-sync of an already-ready market runs again cleanly.
    before_count = calls.count("BTCUSDT")
    manager.start(["BTCUSDT"])
    assert manager.wait(timeout=5.0) is True
    assert calls.count("BTCUSDT") == before_count + 1
    assert manager.status()["markets"]["BTCUSDT"]["done"] == 3


def test_histdata_repeated_minute_keeps_first_copy_in_file_order() -> None:
    minutes = [f"20260701 {h:02d}{m:02d}00" for h in range(4) for m in range(60)]
    first = [f"{t};100;100;100;100;0" for t in minutes]
    repeats = [f"{t};200;200;200;200;0" for t in minutes]
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w") as zipped:
        zipped.writestr("m1.csv", "\n".join(first + repeats))
    bars = parse_histdata_zip(buffer.getvalue())
    assert len(bars) == 48
    assert (bars[["open", "high", "low", "close"]] == 100).all().all()
