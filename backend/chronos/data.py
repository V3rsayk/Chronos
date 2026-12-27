"""Multi-market 5m candle data engine: Binance 5m, HistData 1m->5m, and zero-leak queries."""

import hashlib
import io
import os
import threading
import zipfile
from collections.abc import Callable, Sequence
from concurrent.futures import ThreadPoolExecutor, as_completed
from dataclasses import dataclass
from functools import lru_cache
from html.parser import HTMLParser
from pathlib import Path
from typing import Any, Literal
from zoneinfo import ZoneInfo

import httpx
import numpy as np
import pandas as pd

DATA_DIR = Path(os.environ.get("CHRONOS_DATA", Path(__file__).parents[2] / "data"))

Timeframe = Literal["5m", "30m", "1h", "1d"]
TF_MINUTES: dict[Timeframe, int] = {"5m": 5, "30m": 30, "1h": 60, "1d": 1440}
_TF_FREQ: dict[Timeframe, str] = {"5m": "5min", "30m": "30min", "1h": "1h", "1d": "1D"}
COLUMNS = ["open", "high", "low", "close", "volume"]
OHLCV_AGG = {"open": "first", "high": "max", "low": "min", "close": "last", "volume": "sum"}

FIRST_YEAR = 2018
FIRST_MONTH = "2018-01"
BINANCE_ARCHIVE = "https://data.binance.vision/data/spot/monthly/klines/{0}/5m/{0}-5m-{1}.zip"
HISTDATA_PAGE = (
    "https://www.histdata.com/download-free-forex-historical-data/"
    "?/ascii/1-minute-bar-quotes/{0}/{1}"
)
HISTDATA_POST = "https://www.histdata.com/get.php"
_NEW_YORK = ZoneInfo("America/New_York")
_LONDON = ZoneInfo("Europe/London")
_HISTDATA_FIELDS = ("tk", "date", "datemonth", "platform", "timeframe", "fxpair")
_USER_AGENT = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)

ProgressCallback = Callable[[int, int], None]


@dataclass(frozen=True)
class AssetSpec:
    symbol: str
    name: str
    short: str
    source: Literal["binance", "histdata"]
    source_code: str
    decimals: int
    is_24_7: bool


@dataclass(frozen=True)
class BarTable:
    ts_min: np.ndarray
    ohlcv: np.ndarray


ASSETS: dict[str, AssetSpec] = {
    "BTCUSDT": AssetSpec("BTCUSDT", "Bitcoin", "BTC", "binance", "BTCUSDT", 2, True),
    "ETHUSDT": AssetSpec("ETHUSDT", "Ethereum", "ETH", "binance", "ETHUSDT", 2, True),
    "XAUUSD": AssetSpec("XAUUSD", "Gold", "XAU", "histdata", "xauusd", 2, False),
    "SPXUSD": AssetSpec("SPXUSD", "S&P 500", "SPX", "histdata", "spxusd", 2, False),
    "NSXUSD": AssetSpec("NSXUSD", "Nasdaq", "NDX", "histdata", "nsxusd", 2, False),
}


def _empty_frame(*, include_missing: bool = False) -> pd.DataFrame:
    cols = [*COLUMNS, "missing"] if include_missing else COLUMNS
    empty = pd.DataFrame(columns=cols, index=pd.DatetimeIndex([], tz="UTC", name="time"))
    for col in COLUMNS:
        empty[col] = empty[col].astype(float)
    if include_missing:
        empty["missing"] = empty["missing"].astype(bool)
    return empty


def _empty_bars() -> tuple[np.ndarray, np.ndarray]:
    return np.empty(0, dtype=np.int64), np.empty((0, 5), dtype=np.float64)


def _resolve_symbols(symbols: Sequence[str] | None) -> list[str]:
    if symbols is None:
        return list(ASSETS)
    resolved = list(dict.fromkeys(symbols))
    unknown = [s for s in resolved if s not in ASSETS]
    if unknown:
        raise ValueError(f"Unknown market symbols: {', '.join(unknown)}")
    return resolved


def parquet_path(symbol: str) -> Path:
    return DATA_DIR / f"{symbol}_5m.parquet"


def is_ready(symbol: str) -> bool:
    return symbol in ASSETS and parquet_path(symbol).is_file()


def ready_symbols() -> list[str]:
    return [symbol for symbol in ASSETS if is_ready(symbol)]


def parse_month(archive: bytes) -> pd.DataFrame:
    with zipfile.ZipFile(io.BytesIO(archive)) as zipped:
        names = zipped.namelist()
        if not names:
            return _empty_frame()
        raw = zipped.read(names[0])
    if not raw.strip():
        return _empty_frame()
    rows = pd.read_csv(io.BytesIO(raw), header=None, usecols=range(6))
    if rows.empty:
        return _empty_frame()
    rows.columns = ["time", *COLUMNS]
    # Binance switched spot archive timestamps from milliseconds to microseconds in Jan 2025.
    unit = "us" if rows["time"].iloc[0] > 10**14 else "ms"
    rows["time"] = pd.to_datetime(rows["time"], unit=unit, utc=True)
    return rows.set_index("time").astype(float)


def fill_gaps(candles: pd.DataFrame, freq: str = "5min") -> pd.DataFrame:
    """Forward-fill brief exchange outages as flat zero-volume candles marked missing."""

    if candles.empty:
        return _empty_frame(include_missing=True)
    ordered = candles.sort_index()
    deduped = ordered[~ordered.index.duplicated()]
    grid = pd.date_range(deduped.index[0], deduped.index[-1], freq=freq)
    filled = deduped.reindex(grid)
    filled["missing"] = filled["close"].isna()
    filled["close"] = filled["close"].ffill()
    for column in ("open", "high", "low"):
        filled[column] = filled[column].fillna(filled["close"])
    filled["volume"] = filled["volume"].fillna(0.0)
    return filled


def _histdata_to_utc(stamps: pd.Series) -> pd.Series:
    """Convert HistData wall-clock stamps to UTC.

    HistData calls them "EST without daylight saving", but the prices say otherwise: UTC-5 in winter
    and UTC-4 in summer, switching on the US dates in 2018 and on the European dates since 2019.
    Stamps inside a clock change name no single moment and become NaT; the markets are closed then.
    """

    new_york = stamps.dt.tz_localize(_NEW_YORK, ambiguous="NaT", nonexistent="NaT")
    london = (stamps + pd.Timedelta(hours=5)).dt.tz_localize(
        _LONDON, ambiguous="NaT", nonexistent="NaT"
    )
    return new_york.dt.tz_convert("UTC").where(stamps.dt.year < 2019, london.dt.tz_convert("UTC"))


def parse_histdata_zip(archive: bytes) -> pd.DataFrame:
    """Parse a HistData M1 ASCII ZIP and resample to gapless 5m UTC bars."""

    with zipfile.ZipFile(io.BytesIO(archive)) as zipped:
        csv_name = next((n for n in zipped.namelist() if n.lower().endswith(".csv")), None)
        if csv_name is None:
            raise ValueError("HistData ZIP archive contains no CSV file")
        raw = zipped.read(csv_name)
    if not raw.strip():
        return _empty_frame(include_missing=True)
    rows = pd.read_csv(
        io.BytesIO(raw),
        sep=";",
        header=None,
        usecols=range(6),
        names=["time", *COLUMNS],
    )
    if rows.empty:
        return _empty_frame(include_missing=True)
    rows["time"] = _histdata_to_utc(pd.to_datetime(rows["time"], format="%Y%m%d %H%M%S"))
    # Some source files repeat a minute: keep the first copy in file order.
    rows = rows.dropna(subset=["time"]).drop_duplicates("time")
    frame = rows.set_index("time")[COLUMNS].astype(float).sort_index()
    resampled = frame.resample("5min", label="left", closed="left").agg(OHLCV_AGG)
    resampled = resampled.dropna(subset=["close"])
    resampled["missing"] = False
    return resampled


class _HistDataFormParser(HTMLParser):
    def __init__(self) -> None:
        super().__init__()
        self._in_download_form = False
        self._saw_download_form = False
        self._form_fields: dict[str, str] = {}
        self._fallback_fields: dict[str, str] = {}

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        tag_lower = tag.lower()
        attr_map = {k.lower(): (v or "") for k, v in attrs}
        if tag_lower == "form":
            form_id = attr_map.get("id", "").lower()
            form_name = attr_map.get("name", "").lower()
            action = attr_map.get("action", "").lower()
            is_download = form_id == "file_down" or form_name == "file_down" or "get.php" in action
            self._in_download_form = is_download
            if is_download:
                self._saw_download_form = True
            return
        if tag_lower != "input":
            return
        key = (attr_map.get("name") or attr_map.get("id") or "").lower()
        if key not in _HISTDATA_FIELDS:
            return
        value = attr_map.get("value", "")
        if self._in_download_form and (key not in self._form_fields or not self._form_fields[key]):
            self._form_fields[key] = value
        if key not in self._fallback_fields or not self._fallback_fields[key]:
            self._fallback_fields[key] = value

    def handle_endtag(self, tag: str) -> None:
        if tag.lower() == "form":
            self._in_download_form = False

    def fields(self) -> dict[str, str]:
        return self._form_fields if self._saw_download_form else self._fallback_fields


def _parse_histdata_form(html: str) -> dict[str, str]:
    parser = _HistDataFormParser()
    parser.feed(html)
    return parser.fields()


def _histdata_period_path(period: str) -> str:
    if len(period) == 6 and period.isdigit():
        return f"{period[:4]}/{int(period[4:])}"
    return period


def _fetch_binance_month(client: httpx.Client, symbol: str, month: str) -> pd.DataFrame:
    url = BINANCE_ARCHIVE.format(symbol, month)
    archive = client.get(url).raise_for_status().content
    expected = client.get(f"{url}.CHECKSUM").raise_for_status().text.split()[0]
    if hashlib.sha256(archive).hexdigest() != expected:
        raise ValueError(f"checksum mismatch for {symbol} {month}")
    return parse_month(archive)


def _fetch_histdata_period(client: httpx.Client, source_code: str, period: str) -> pd.DataFrame:
    page_url = HISTDATA_PAGE.format(source_code, _histdata_period_path(period))
    page = client.get(page_url).raise_for_status()
    fields = _parse_histdata_form(page.text)
    missing = [key for key in _HISTDATA_FIELDS if not fields.get(key)]
    if missing:
        raise ValueError(f"Missing HistData form fields {missing} for {source_code} {period}")
    response = client.post(
        HISTDATA_POST,
        data=fields,
        headers={"Referer": page_url},
    ).raise_for_status()
    archive = response.content
    if not zipfile.is_zipfile(io.BytesIO(archive)):
        raise ValueError(f"HistData returned non-ZIP content for {source_code} {period}")
    return parse_histdata_zip(archive)


def _binance_months() -> list[str]:
    last_full = pd.Timestamp.now(tz="UTC").tz_localize(None).to_period("M") - 1
    return [str(month) for month in pd.period_range(FIRST_MONTH, last_full, freq="M")]


def _histdata_periods() -> tuple[list[str], list[str]]:
    now = pd.Timestamp.now(tz="UTC")
    annual = [str(year) for year in range(FIRST_YEAR, now.year)]
    monthly = [f"{now.year}{month:02d}" for month in range(1, now.month)]
    return annual, monthly


def _download_binance(spec: AssetSpec, on_progress: ProgressCallback | None = None) -> pd.DataFrame:
    months = _binance_months()
    total = len(months)
    if on_progress:
        on_progress(0, total)
    transport = httpx.HTTPTransport(retries=3)
    parts: dict[str, pd.DataFrame] = {}
    with httpx.Client(timeout=30, transport=transport) as client, ThreadPoolExecutor(8) as pool:
        futures = {
            pool.submit(_fetch_binance_month, client, spec.source_code, month): month
            for month in months
        }
        done = 0
        try:
            for future in as_completed(futures):
                month = futures[future]
                try:
                    frame = future.result()
                except httpx.HTTPStatusError as exc:
                    if exc.response.status_code == 404 and month == months[-1]:
                        done += 1
                        if on_progress:
                            on_progress(done, total)
                        continue
                    raise
                if not frame.empty:
                    parts[month] = frame
                done += 1
                if on_progress:
                    on_progress(done, total)
        except Exception:
            for pending in futures:
                pending.cancel()
            raise
    ordered = [parts[m] for m in months if m in parts]
    if not ordered:
        raise ValueError(f"No Binance 5m archives downloaded for {spec.symbol}")
    return fill_gaps(pd.concat(ordered), freq="5min")


def _fetch_histdata_optional(
    client: httpx.Client, source_code: str, period: str, *, allow_skip: bool
) -> pd.DataFrame | None:
    try:
        return _fetch_histdata_period(client, source_code, period)
    except (httpx.HTTPStatusError, ValueError):
        if allow_skip:
            return None
        raise


def _fetch_histdata_year_months(
    client: httpx.Client,
    source_code: str,
    year: str,
    *,
    allow_last_skip: bool,
    step_done: Callable[[], None],
) -> list[pd.DataFrame]:
    months = [f"{year}{month:02d}" for month in range(1, 13)]
    fetched: list[pd.DataFrame] = []
    for idx, period in enumerate(months):
        frame = _fetch_histdata_optional(
            client, source_code, period, allow_skip=(allow_last_skip and idx == len(months) - 1)
        )
        if frame is not None and not frame.empty:
            fetched.append(frame)
        step_done()
    return fetched


def _download_histdata(
    spec: AssetSpec, on_progress: ProgressCallback | None = None
) -> pd.DataFrame:
    annual, monthly = _histdata_periods()
    total = len(annual) + len(monthly)
    done = 0

    def advance() -> None:
        nonlocal done
        done += 1
        if on_progress:
            on_progress(done, total)

    if on_progress:
        on_progress(0, total)
    transport = httpx.HTTPTransport(retries=3)
    parts: list[pd.DataFrame] = []
    with httpx.Client(
        timeout=60,
        follow_redirects=True,
        transport=transport,
        headers={"User-Agent": _USER_AGENT},
    ) as client:
        for idx, period in enumerate(annual):
            is_prior_year = idx == len(annual) - 1
            try:
                frame = _fetch_histdata_period(client, spec.source_code, period)
            except (httpx.HTTPStatusError, ValueError):
                if not is_prior_year:
                    raise
                total += 11
                parts.extend(
                    _fetch_histdata_year_months(
                        client,
                        spec.source_code,
                        period,
                        allow_last_skip=(not monthly),
                        step_done=advance,
                    )
                )
                continue
            if not frame.empty:
                parts.append(frame)
            advance()

        for idx, period in enumerate(monthly):
            frame = _fetch_histdata_optional(
                client, spec.source_code, period, allow_skip=(idx == len(monthly) - 1)
            )
            if frame is not None and not frame.empty:
                parts.append(frame)
            advance()
    if not parts:
        raise ValueError(f"No HistData archives downloaded for {spec.symbol}")
    combined = pd.concat(parts).sort_index()
    combined = combined[~combined.index.duplicated()]
    combined["missing"] = False
    return combined


def _write_parquet_atomic(frame: pd.DataFrame, target: Path) -> None:
    target.parent.mkdir(parents=True, exist_ok=True)
    partial_path = target.with_suffix(".partial")
    try:
        frame.to_parquet(partial_path)
        partial_path.replace(target)
    except Exception:
        partial_path.unlink(missing_ok=True)
        raise


def download_symbol(symbol: str, on_progress: ProgressCallback | None = None) -> pd.DataFrame:
    if symbol not in ASSETS:
        raise ValueError(f"Unknown market symbol: {symbol}")
    spec = ASSETS[symbol]
    frame = (
        _download_binance(spec, on_progress)
        if spec.source == "binance"
        else _download_histdata(spec, on_progress)
    )
    _write_parquet_atomic(frame, parquet_path(symbol))
    clear_caches()
    return frame


def download(symbols: Sequence[str] | None = None) -> None:
    for symbol in _resolve_symbols(symbols):
        candles = download_symbol(symbol)
        missing = int(candles["missing"].sum()) if "missing" in candles else 0
        print(f"{symbol}: {len(candles)} 5m bars, {missing} missing")


@dataclass
class _SymbolSync:
    state: str
    progress: float = 0.0
    done: int = 0
    total: int = 0
    error: str | None = None


class SyncManager:
    """Thread-safe background sync tracker for all configured markets."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._running = False
        self._thread: threading.Thread | None = None
        self._states: dict[str, _SymbolSync] = {}

    def _snapshot_locked(self) -> dict[str, Any]:
        markets: dict[str, dict[str, Any]] = {}
        ready_list: list[str] = []
        for symbol, spec in ASSETS.items():
            disk_ready = is_ready(symbol)
            if disk_ready:
                ready_list.append(symbol)
            tracked = self._states.get(symbol)
            if tracked is not None and tracked.state in ("queued", "downloading", "error"):
                state = tracked.state
                progress = tracked.progress
                done = tracked.done
                total = tracked.total
                error = tracked.error
            elif disk_ready:
                if tracked is not None and tracked.state == "ready":
                    done, total = tracked.done, tracked.total
                else:
                    done, total = 1, 1
                state, progress, error = "ready", 1.0, None
            else:
                state, progress, done, total, error = "missing", 0.0, 0, 0, None
            markets[symbol] = {
                "symbol": spec.symbol,
                "name": spec.name,
                "short": spec.short,
                "source": spec.source,
                "decimals": spec.decimals,
                "is24_7": spec.is_24_7,
                "ready": disk_ready,
                "state": state,
                "progress": progress,
                "done": done,
                "total": total,
                "error": error,
            }
        return {
            "syncing": self._running,
            "ready": len(ready_list) == len(ASSETS),
            "readySymbols": ready_list,
            "markets": markets,
        }

    def status(self) -> dict[str, Any]:
        with self._lock:
            return self._snapshot_locked()

    def start(self, symbols: Sequence[str] | None = None) -> dict[str, Any]:
        resolved = _resolve_symbols(symbols) if symbols is not None else None
        with self._lock:
            if self._running:
                return self._snapshot_locked()
            targets = [s for s in ASSETS if not is_ready(s)] if resolved is None else resolved
            if not targets:
                return self._snapshot_locked()
            for symbol in targets:
                self._states[symbol] = _SymbolSync(state="queued")
            self._running = True
            self._thread = threading.Thread(
                target=self._run,
                args=(targets,),
                name="chronos-sync",
                daemon=True,
            )
            self._thread.start()
            return self._snapshot_locked()

    def wait(self, timeout: float | None = None) -> bool:
        with self._lock:
            thread = self._thread
        if thread is not None:
            thread.join(timeout=timeout)
        with self._lock:
            return not self._running

    def _run(self, targets: list[str]) -> None:
        try:
            for symbol in targets:
                self._sync_one(symbol)
        finally:
            with self._lock:
                self._running = False

    def _sync_one(self, symbol: str) -> None:
        with self._lock:
            self._states[symbol] = _SymbolSync(state="downloading")

        def on_progress(done: int, total: int) -> None:
            ratio = (done / total) if total > 0 else 0.0
            with self._lock:
                self._states[symbol] = _SymbolSync(
                    state="downloading",
                    progress=min(1.0, max(0.0, ratio)),
                    done=done,
                    total=total,
                )

        try:
            download_symbol(symbol, on_progress=on_progress)
        except Exception as exc:  # noqa: BLE001
            with self._lock:
                prev = self._states.get(symbol, _SymbolSync(state="error"))
                self._states[symbol] = _SymbolSync(
                    state="error",
                    progress=prev.progress,
                    done=prev.done,
                    total=prev.total,
                    error=str(exc),
                )
            return

        with self._lock:
            prev = self._states.get(symbol, _SymbolSync(state="ready", done=1, total=1))
            total = max(prev.total, 1)
            self._states[symbol] = _SymbolSync(
                state="ready",
                progress=1.0,
                done=total,
                total=total,
                error=None,
            )


sync_manager = SyncManager()


def _index_to_utc_minutes(index: pd.DatetimeIndex) -> np.ndarray:
    utc_index = index.tz_localize("UTC") if index.tz is None else index.tz_convert("UTC")
    return (utc_index.as_unit("s").asi8 // 60).astype(np.int64)


@lru_cache
def bars_5m(symbol: str) -> pd.DataFrame:
    if symbol not in ASSETS:
        raise ValueError(f"Unknown market symbol: {symbol}")
    frame = pd.read_parquet(parquet_path(symbol))
    if not frame.index.is_monotonic_increasing:
        frame = frame.sort_index()
    return frame


@lru_cache
def market_bars(symbol: str, tf: Timeframe) -> BarTable:
    if tf not in TF_MINUTES:
        raise ValueError(f"Unsupported timeframe: {tf}")
    frame = bars_5m(symbol)[COLUMNS]
    if tf != "5m":
        frame = (
            frame.resample(_TF_FREQ[tf], label="left", closed="left")
            .agg(OHLCV_AGG)
            .dropna(subset=["close"])
        )
    ts_min = _index_to_utc_minutes(pd.DatetimeIndex(frame.index))
    ohlcv = frame[COLUMNS].to_numpy(dtype=np.float64, copy=True)
    ts_min.setflags(write=False)
    ohlcv.setflags(write=False)
    return BarTable(ts_min=ts_min, ohlcv=ohlcv)


@lru_cache
def hourly(symbol: str) -> pd.DataFrame:
    source = bars_5m(symbol)
    agg: dict[str, str] = dict(OHLCV_AGG)
    if "missing" in source.columns:
        agg["missing"] = "all"
    frame = source.resample("1h", label="left", closed="left").agg(agg)
    if not ASSETS[symbol].is_24_7:
        frame = frame.dropna(subset=["close"])
    return frame


@lru_cache
def daily(symbol: str) -> pd.DataFrame:
    frame = bars_5m(symbol)[COLUMNS].resample("1D", label="left", closed="left").agg(OHLCV_AGG)
    if not ASSETS[symbol].is_24_7:
        frame = frame.dropna(subset=["close"])
    return frame


def clear_caches() -> None:
    bars_5m.cache_clear()
    market_bars.cache_clear()
    hourly.cache_clear()
    daily.cache_clear()


def _aggregate_partial_bar(symbol: str, bucket: int, now_ts: int) -> tuple[int, np.ndarray] | None:
    base = market_bars(symbol, "5m")
    lo = int(np.searchsorted(base.ts_min, bucket, side="left"))
    hi = int(np.searchsorted(base.ts_min, now_ts - 5, side="right"))
    if lo >= hi:
        return None
    chunk = base.ohlcv[lo:hi]
    bar = np.array(
        [
            chunk[0, 0],
            float(chunk[:, 1].max()),
            float(chunk[:, 2].min()),
            chunk[-1, 3],
            float(chunk[:, 4].sum()),
        ],
        dtype=np.float64,
    )
    return bucket, bar


def revealed_bars(
    symbol: str,
    tf: Timeframe,
    now_ts: int,
    min_ts: int | None = None,
    before_ts: int | None = None,
    limit: int = 1200,
) -> tuple[np.ndarray, np.ndarray]:
    """Return up to ``limit`` revealed candles strictly at or before ``now_ts`` with zero leak."""

    if tf not in TF_MINUTES:
        raise ValueError(f"Unsupported timeframe: {tf}")
    if limit <= 0:
        return _empty_bars()
    step = TF_MINUTES[tf]
    table = market_bars(symbol, tf)
    start_idx = int(np.searchsorted(table.ts_min, min_ts, side="left")) if min_ts is not None else 0
    end_idx = int(np.searchsorted(table.ts_min, now_ts - step, side="right"))
    if before_ts is not None:
        end_idx = min(end_idx, int(np.searchsorted(table.ts_min, before_ts, side="left")))
    end_idx = max(end_idx, start_idx)

    partial: tuple[int, np.ndarray] | None = None
    if tf != "5m" and now_ts % step != 0:
        bucket = (now_ts // step) * step
        within_floor = min_ts is None or bucket >= min_ts
        within_ceiling = before_ts is None or bucket < before_ts
        if within_floor and within_ceiling:
            partial = _aggregate_partial_bar(symbol, bucket, now_ts)

    if partial is None:
        comp_start = max(start_idx, end_idx - limit)
        return table.ts_min[comp_start:end_idx].copy(), table.ohlcv[comp_start:end_idx].copy()

    comp_limit = limit - 1
    comp_start = max(start_idx, end_idx - comp_limit)
    comp_ts = table.ts_min[comp_start:end_idx]
    comp_ohlcv = table.ohlcv[comp_start:end_idx]
    out_ts = np.append(comp_ts, np.int64(partial[0])).astype(np.int64, copy=False)
    out_ohlcv = (
        np.vstack([comp_ohlcv, partial[1]]) if len(comp_ts) else partial[1].reshape(1, 5).copy()
    )
    return out_ts, out_ohlcv


def slice_5m_range(symbol: str, prev_ts: int, new_ts: int) -> tuple[np.ndarray, np.ndarray]:
    """Return 5m bars completed strictly after ``prev_ts`` and at or before ``new_ts``."""

    if new_ts <= prev_ts:
        return _empty_bars()
    table = market_bars(symbol, "5m")
    lo = int(np.searchsorted(table.ts_min, prev_ts - 5, side="right"))
    hi = int(np.searchsorted(table.ts_min, new_ts - 5, side="right"))
    return table.ts_min[lo:hi].copy(), table.ohlcv[lo:hi].copy()


def last_close_before(symbol: str, ts_min: int) -> float | None:
    """Close price of the latest 5m bar completed at or before ``ts_min``."""

    table = market_bars(symbol, "5m")
    idx = int(np.searchsorted(table.ts_min, ts_min - 5, side="right")) - 1
    if idx < 0:
        return None
    return float(table.ohlcv[idx, 3])


def is_market_open(symbol: str, now_ts: int) -> bool:
    if symbol not in ASSETS:
        raise ValueError(f"Unknown market symbol: {symbol}")
    if ASSETS[symbol].is_24_7:
        return True
    table = market_bars(symbol, "5m")
    lo = int(np.searchsorted(table.ts_min, now_ts - 5, side="left"))
    return lo < len(table.ts_min) and int(table.ts_min[lo]) <= now_ts


def next_open_ts(symbol: str, after_ts: int) -> int | None:
    """Return the first 5m bar open strictly after ``after_ts``, or None past data end."""

    table = market_bars(symbol, "5m")
    idx = int(np.searchsorted(table.ts_min, after_ts, side="right"))
    if idx >= len(table.ts_min):
        return None
    return int(table.ts_min[idx])


def common_bounds(symbols: Sequence[str] | None = None) -> tuple[int, int]:
    target = _resolve_symbols(symbols) if symbols is not None else ready_symbols()
    if not target:
        raise ValueError("No ready market datasets found.")
    tables = [market_bars(symbol, "5m") for symbol in target]
    if any(len(table.ts_min) == 0 for table in tables):
        raise ValueError("One or more market datasets are empty.")
    first_ts = max(int(table.ts_min[0]) for table in tables)
    last_ts_end = min(int(table.ts_min[-1]) + 5 for table in tables)
    if first_ts >= last_ts_end:
        raise ValueError("Selected markets have no overlapping time range.")
    return first_ts, last_ts_end


if __name__ == "__main__":
    download()
