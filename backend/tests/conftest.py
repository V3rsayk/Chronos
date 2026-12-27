from collections.abc import Iterator, Sequence
from pathlib import Path

import numpy as np
import pandas as pd
import pytest
from fastapi.testclient import TestClient

from chronos import app as app_module
from chronos import data, store

BASE_PRICES: dict[str, float] = {
    "BTCUSDT": 42_000.0,
    "ETHUSDT": 2_400.0,
    "XAUUSD": 2_050.0,
    "SPXUSD": 4_800.0,
    "NSXUSD": 16_800.0,
}


def build_synthetic_markets(
    target_dir: Path,
    symbols: Sequence[str] | None = None,
    *,
    start: str = "2024-01-01 00:00",
    days: int = 273,
) -> None:
    """Write realistic 5m Parquet datasets (24/7 crypto + weekend-gapped TradFi)."""

    selected = list(data.ASSETS) if symbols is None else list(symbols)
    full_index = pd.date_range(start, periods=days * 288, freq="5min", tz="UTC")
    weekday = full_index.day_of_week
    hour = full_index.hour
    tradfi_open = (weekday < 4) | ((weekday == 4) & (hour < 22)) | ((weekday == 6) & (hour >= 23))
    tradfi_index = full_index[tradfi_open]

    for seed, symbol in enumerate(selected):
        spec = data.ASSETS[symbol]
        idx = full_index if spec.is_24_7 else tradfi_index
        rng = np.random.default_rng(100 + seed)
        returns = rng.normal(0.00001, 0.0018, len(idx))
        base = BASE_PRICES[symbol]
        closes = base * np.exp(returns.cumsum())
        opens = np.r_[base, closes[:-1]]
        spread = rng.uniform(0.0003, 0.0012, len(idx))
        highs = np.maximum(opens, closes) * (1.0 + spread)
        lows = np.minimum(opens, closes) * (1.0 - spread)
        volumes = rng.uniform(5.0, 50.0, len(idx))
        frame = pd.DataFrame(
            {
                "open": opens,
                "high": highs,
                "low": lows,
                "close": closes,
                "volume": volumes,
                "missing": False,
            },
            index=idx,
        )
        frame.to_parquet(target_dir / f"{symbol}_5m.parquet")


@pytest.fixture(scope="session")
def synthetic_market_dir(tmp_path_factory: pytest.TempPathFactory) -> Path:
    market_dir = tmp_path_factory.mktemp("chronos_markets")
    build_synthetic_markets(market_dir)
    return market_dir


@pytest.fixture
def client(
    synthetic_market_dir: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> Iterator[TestClient]:
    """FastAPI TestClient backed by 5 synthetic 5m markets and an isolated SQLite DB."""

    monkeypatch.setattr(data, "DATA_DIR", synthetic_market_dir)
    monkeypatch.setattr(store, "DATA_DIR", tmp_path)
    data.clear_caches()
    with TestClient(app_module.app) as test_client:
        yield test_client
    data.clear_caches()
