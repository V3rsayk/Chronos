"""SQLite v2 persistence for sessions, orders, positions, equity history, and chart drawings."""

import sqlite3
from collections.abc import Iterator
from contextlib import contextmanager

from chronos.data import DATA_DIR

SCHEMA_VERSION = 2

SCHEMA_STATEMENTS: tuple[str, ...] = (
    """
    CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        mode TEXT NOT NULL CHECK (mode IN ('practice', 'replay')),
        start_ts INTEGER NOT NULL,
        cursor_min INTEGER NOT NULL DEFAULT 0 CHECK (cursor_min >= 0),
        active_symbol TEXT NOT NULL,
        active_tf TEXT NOT NULL DEFAULT '5m' CHECK (active_tf IN ('5m', '30m', '1h', '1d')),
        maker_fee REAL NOT NULL DEFAULT 0.0002 CHECK (maker_fee >= 0),
        taker_fee REAL NOT NULL DEFAULT 0.0005 CHECK (taker_fee >= 0),
        slippage REAL NOT NULL DEFAULT 0.0005 CHECK (slippage >= 0),
        tax_rate REAL NOT NULL DEFAULT 0.25 CHECK (tax_rate >= 0 AND tax_rate <= 1),
        starting_equity REAL NOT NULL DEFAULT 10000.0 CHECK (starting_equity > 0),
        free_cash REAL NOT NULL DEFAULT 10000.0,
        created TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        ended TEXT
    )
    """,
    """
    CREATE TABLE IF NOT EXISTS orders (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES sessions (id) ON DELETE CASCADE,
        symbol TEXT NOT NULL,
        side TEXT NOT NULL CHECK (side IN ('long', 'short')),
        order_type TEXT NOT NULL CHECK (order_type IN ('market', 'limit')),
        status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'filled', 'cancelled')),
        margin REAL NOT NULL CHECK (margin > 0),
        leverage REAL NOT NULL CHECK (leverage >= 1 AND leverage <= 50),
        limit_price REAL,
        tp_price REAL,
        sl_price REAL,
        created_min INTEGER NOT NULL,
        filled_min INTEGER,
        note TEXT NOT NULL DEFAULT ''
    )
    """,
    "CREATE INDEX IF NOT EXISTS idx_orders_session_status ON orders (session_id, status)",
    """
    CREATE TABLE IF NOT EXISTS positions (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES sessions (id) ON DELETE CASCADE,
        order_id TEXT REFERENCES orders (id) ON DELETE SET NULL,
        symbol TEXT NOT NULL,
        side TEXT NOT NULL CHECK (side IN ('long', 'short')),
        status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'closed')),
        margin REAL NOT NULL CHECK (margin > 0),
        leverage REAL NOT NULL CHECK (leverage >= 1 AND leverage <= 50),
        qty REAL NOT NULL CHECK (qty > 0),
        entry_price REAL NOT NULL CHECK (entry_price > 0),
        entry_fee REAL NOT NULL DEFAULT 0.0,
        entry_slippage REAL NOT NULL DEFAULT 0.0,
        liq_price REAL NOT NULL,
        tp_price REAL,
        sl_price REAL,
        opened_min INTEGER NOT NULL,
        closed_min INTEGER,
        exit_price REAL,
        exit_fee REAL,
        exit_slippage REAL,
        gross_pnl REAL,
        realized_pnl REAL,
        close_reason TEXT CHECK (
            close_reason IS NULL OR close_reason IN ('manual', 'tp', 'sl', 'liquidation')
        ),
        note TEXT NOT NULL DEFAULT '',
        again INTEGER
    )
    """,
    "CREATE INDEX IF NOT EXISTS idx_positions_session_status ON positions (session_id, status)",
    "CREATE INDEX IF NOT EXISTS idx_positions_session_symbol ON positions (session_id, symbol)",
    """
    CREATE TABLE IF NOT EXISTS equity_points (
        session_id TEXT NOT NULL REFERENCES sessions (id) ON DELETE CASCADE,
        at_min INTEGER NOT NULL,
        equity REAL NOT NULL,
        PRIMARY KEY (session_id, at_min)
    )
    """,
    """
    CREATE TABLE IF NOT EXISTS drawings (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES sessions (id) ON DELETE CASCADE,
        symbol TEXT NOT NULL,
        tool TEXT NOT NULL,
        points_json TEXT NOT NULL,
        style_json TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
    """,
    "CREATE INDEX IF NOT EXISTS idx_drawings_session_symbol ON drawings (session_id, symbol)",
)


def _table_exists(db: sqlite3.Connection, name: str) -> bool:
    row = db.execute(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?",
        (name,),
    ).fetchone()
    return row is not None


def _table_columns(db: sqlite3.Connection, name: str) -> set[str]:
    rows = db.execute(f"PRAGMA table_info({name})").fetchall()
    return {str(row["name"]) for row in rows}


def _next_backup_name(db: sqlite3.Connection, base: str) -> str:
    if not _table_exists(db, base):
        return base
    suffix = 2
    while _table_exists(db, f"{base}_{suffix}"):
        suffix += 1
    return f"{base}_{suffix}"


def _migrate_v1_if_needed(db: sqlite3.Connection) -> None:
    if not _table_exists(db, "sessions"):
        return
    if "mode" in _table_columns(db, "sessions"):
        return
    db.execute("DROP INDEX IF EXISTS one_open_session")
    sessions_backup = _next_backup_name(db, "v1_sessions")
    db.execute(f"ALTER TABLE sessions RENAME TO {sessions_backup}")
    if _table_exists(db, "decisions"):
        decisions_backup = _next_backup_name(db, "v1_decisions")
        db.execute(f"ALTER TABLE decisions RENAME TO {decisions_backup}")


@contextmanager
def connect(*, write: bool = False) -> Iterator[sqlite3.Connection]:
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    connection = sqlite3.connect(
        DATA_DIR / "chronos.db",
        timeout=10,
        isolation_level=None,
    )
    connection.row_factory = sqlite3.Row
    try:
        connection.execute("PRAGMA busy_timeout = 10000")
        connection.execute("PRAGMA foreign_keys = ON")
        connection.execute("PRAGMA journal_mode = WAL")
        connection.execute("BEGIN IMMEDIATE" if write else "BEGIN")
        try:
            yield connection
        except BaseException:
            if connection.in_transaction:
                connection.execute("ROLLBACK")
            raise
        else:
            if connection.in_transaction:
                connection.execute("COMMIT")
    finally:
        connection.close()


def create_tables() -> None:
    with connect(write=True) as db:
        version = int(db.execute("PRAGMA user_version").fetchone()[0])
        if version < SCHEMA_VERSION:
            _migrate_v1_if_needed(db)
        for statement in SCHEMA_STATEMENTS:
            db.execute(statement)
        if version < SCHEMA_VERSION:
            db.execute(f"PRAGMA user_version = {SCHEMA_VERSION}")
