import sqlite3
from pathlib import Path

import pytest

from chronos import store

V1_SCHEMA = """
CREATE TABLE sessions (
    id TEXT PRIMARY KEY,
    symbol TEXT NOT NULL,
    start TEXT NOT NULL,
    cursor INTEGER NOT NULL DEFAULT 0,
    fee REAL NOT NULL,
    slippage REAL NOT NULL,
    created TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    ended TEXT
);
CREATE UNIQUE INDEX one_open_session ON sessions (ended IS NULL) WHERE ended IS NULL;
CREATE TABLE decisions (
    session_id TEXT NOT NULL REFERENCES sessions (id),
    at INTEGER NOT NULL,
    target REAL,
    note TEXT NOT NULL,
    again INTEGER,
    PRIMARY KEY (session_id, at)
);
"""


@pytest.fixture
def isolated_db(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    monkeypatch.setattr(store, "DATA_DIR", tmp_path)
    return tmp_path / "chronos.db"


def _insert_session(db: sqlite3.Connection, session_id: str, mode: str = "practice") -> None:
    db.execute(
        "INSERT INTO sessions (id, mode, start_ts, active_symbol) VALUES (?, ?, ?, ?)",
        (session_id, mode, 28_401_120, "BTCUSDT"),
    )


def test_fresh_db_pragmas_schema_version_tables_and_indexes(isolated_db: Path) -> None:
    store.create_tables()

    with store.connect() as db:
        assert db.execute("PRAGMA user_version").fetchone()[0] == store.SCHEMA_VERSION == 2
        assert db.execute("PRAGMA foreign_keys").fetchone()[0] == 1
        assert db.execute("PRAGMA journal_mode").fetchone()[0].lower() == "wal"
        assert db.execute("PRAGMA busy_timeout").fetchone()[0] == 10000

        tables = {
            row["name"]
            for row in db.execute("SELECT name FROM sqlite_master WHERE type = 'table'").fetchall()
        }
        assert {"sessions", "orders", "positions", "equity_points", "drawings"} <= tables

        indexes = {
            row["name"]
            for row in db.execute("SELECT name FROM sqlite_master WHERE type = 'index'").fetchall()
        }
        assert {
            "idx_orders_session_status",
            "idx_positions_session_status",
            "idx_positions_session_symbol",
            "idx_drawings_session_symbol",
        } <= indexes

        session_cols = {row["name"] for row in db.execute("PRAGMA table_info(sessions)").fetchall()}
        assert {
            "id",
            "mode",
            "start_ts",
            "cursor_min",
            "active_symbol",
            "active_tf",
            "maker_fee",
            "taker_fee",
            "slippage",
            "tax_rate",
            "starting_equity",
            "free_cash",
            "created",
            "ended",
        } == session_cols

        pos_cols = {row["name"] for row in db.execute("PRAGMA table_info(positions)").fetchall()}
        assert {
            "entry_fee",
            "entry_slippage",
            "exit_fee",
            "exit_slippage",
            "gross_pnl",
            "realized_pnl",
            "close_reason",
            "liq_price",
        } <= pos_cols


def test_foreign_keys_and_on_delete_cascade(isolated_db: Path) -> None:
    store.create_tables()

    # Referencing a nonexistent session must be rejected.
    with pytest.raises(sqlite3.IntegrityError), store.connect() as db:
        db.execute(
            "INSERT INTO equity_points (session_id, at_min, equity) VALUES (?, ?, ?)",
            ("missing-session", 0, 10000.0),
        )

    with store.connect() as db:
        _insert_session(db, "s1", mode="practice")
        _insert_session(db, "s2", mode="replay")  # multiple open sessions allowed in v2
        db.execute(
            """
            INSERT INTO orders
                (id, session_id, symbol, side, order_type, status, margin, leverage, created_min)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            ("o1", "s1", "BTCUSDT", "long", "limit", "filled", 1000.0, 5.0, 10),
        )
        db.execute(
            """
            INSERT INTO positions (
                id, session_id, order_id, symbol, side, status, margin, leverage,
                qty, entry_price, liq_price, opened_min
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            ("p1", "s1", "o1", "BTCUSDT", "long", "open", 1000.0, 5.0, 0.1, 50000.0, 40250.0, 15),
        )
        db.execute(
            "INSERT INTO equity_points (session_id, at_min, equity) VALUES (?, ?, ?)",
            ("s1", 15, 9995.0),
        )
        db.execute(
            """
            INSERT INTO drawings (id, session_id, symbol, tool, points_json, style_json)
            VALUES (?, ?, ?, ?, ?, ?)
            """,
            ("d1", "s1", "BTCUSDT", "rectangle", "[]", "{}"),
        )

        # Deleting order sets positions.order_id to NULL without deleting position.
        db.execute("DELETE FROM orders WHERE id = 'o1'")
        pos = db.execute("SELECT order_id FROM positions WHERE id = 'p1'").fetchone()
        assert pos is not None and pos["order_id"] is None

        # Re-insert another order and then delete the session -> full cascade!
        db.execute(
            """
            INSERT INTO orders
                (id, session_id, symbol, side, order_type, status, margin, leverage, created_min)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            ("o2", "s1", "XAUUSD", "short", "limit", "pending", 500.0, 2.0, 20),
        )
        db.execute("DELETE FROM sessions WHERE id = 's1'")

        assert db.execute("SELECT COUNT(*) FROM orders WHERE session_id = 's1'").fetchone()[0] == 0
        assert (
            db.execute("SELECT COUNT(*) FROM positions WHERE session_id = 's1'").fetchone()[0] == 0
        )
        assert (
            db.execute("SELECT COUNT(*) FROM equity_points WHERE session_id = 's1'").fetchone()[0]
            == 0
        )
        assert (
            db.execute("SELECT COUNT(*) FROM drawings WHERE session_id = 's1'").fetchone()[0] == 0
        )
        assert db.execute("SELECT COUNT(*) FROM sessions WHERE id = 's2'").fetchone()[0] == 1


def test_check_constraints_reject_invalid_values(isolated_db: Path) -> None:
    store.create_tables()

    with pytest.raises(sqlite3.IntegrityError), store.connect() as db:
        _insert_session(db, "bad-mode", mode="paper")

    with pytest.raises(sqlite3.IntegrityError), store.connect() as db:
        db.execute(
            "INSERT INTO sessions (id, mode, start_ts, active_symbol, active_tf) "
            "VALUES ('bad-tf', 'replay', 100, 'BTCUSDT', '15m')"
        )

    with pytest.raises(sqlite3.IntegrityError), store.connect() as db:
        db.execute(
            "INSERT INTO sessions (id, mode, start_ts, active_symbol, tax_rate) "
            "VALUES ('bad-tax', 'replay', 100, 'BTCUSDT', 1.5)"
        )

    with store.connect() as db:
        _insert_session(db, "valid-s")

    for bad_side, bad_type, bad_status, bad_lev in (
        ("flat", "market", "filled", 5.0),
        ("long", "stop", "filled", 5.0),
        ("long", "limit", "expired", 5.0),
        ("long", "limit", "pending", 100.0),
    ):
        with pytest.raises(sqlite3.IntegrityError), store.connect() as db:
            db.execute(
                """
                INSERT INTO orders
                    (id, session_id, symbol, side, order_type, status, margin, leverage, created_min)
                VALUES ('o-bad', 'valid-s', 'BTCUSDT', ?, ?, ?, 100.0, ?, 0)
                """,
                (bad_side, bad_type, bad_status, bad_lev),
            )

    for bad_side, bad_status, bad_reason in (
        ("both", "open", None),
        ("long", "liquidated", None),
        ("long", "closed", "margin_call"),
    ):
        with pytest.raises(sqlite3.IntegrityError), store.connect() as db:
            db.execute(
                """
                INSERT INTO positions (
                    id, session_id, symbol, side, status, margin, leverage,
                    qty, entry_price, liq_price, opened_min, close_reason
                )
                VALUES ('p-bad', 'valid-s', 'BTCUSDT', ?, ?, 100.0, 5.0, 0.01, 50000.0, 40000.0, 0, ?)
                """,
                (bad_side, bad_status, bad_reason),
            )

    # All valid close_reason values succeed.
    with store.connect() as db:
        for idx, reason in enumerate((None, "manual", "tp", "sl", "liquidation")):
            db.execute(
                """
                INSERT INTO positions (
                    id, session_id, symbol, side, status, margin, leverage,
                    qty, entry_price, liq_price, opened_min, close_reason
                )
                VALUES (?, 'valid-s', 'BTCUSDT', 'long', ?, 100.0, 5.0, 0.01, 50000.0, 40000.0, 0, ?)
                """,
                (f"p-ok-{idx}", "open" if reason is None else "closed", reason),
            )


def test_legacy_v1_to_v2_migration_preserves_data_and_is_idempotent(isolated_db: Path) -> None:
    # Seed a genuine v1 database at user_version = 0.
    raw = sqlite3.connect(isolated_db)
    try:
        raw.executescript(V1_SCHEMA)
        raw.execute(
            "INSERT INTO sessions (id, symbol, start, cursor, fee, slippage) VALUES (?,?,?,?,?,?)",
            ("legacy-1", "BTCUSDT", "2022-05-01T00:00:00+00:00", 72, 0.001, 0.0005),
        )
        raw.execute(
            "INSERT INTO decisions (session_id, at, target, note, again) VALUES (?,?,?,?,?)",
            ("legacy-1", 24, 0.5, "Half position on breakout", 1),
        )
        raw.commit()
    finally:
        raw.close()

    store.create_tables()

    with store.connect() as db:
        assert db.execute("PRAGMA user_version").fetchone()[0] == 2

        # Legacy tables preserved with exact rows intact.
        old_session = db.execute("SELECT * FROM v1_sessions WHERE id = 'legacy-1'").fetchone()
        assert old_session is not None
        assert old_session["symbol"] == "BTCUSDT"
        assert old_session["cursor"] == 72

        old_decision = db.execute(
            "SELECT * FROM v1_decisions WHERE session_id = 'legacy-1'"
        ).fetchone()
        assert old_decision is not None
        assert old_decision["target"] == 0.5
        assert old_decision["note"] == "Half position on breakout"

        # v1 unique index removed.
        old_idx = db.execute(
            "SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'one_open_session'"
        ).fetchone()
        assert old_idx is None

        # New v2 sessions table is clean and ready for v2 writes.
        assert db.execute("SELECT COUNT(*) FROM sessions").fetchone()[0] == 0
        _insert_session(db, "v2-session", mode="replay")

    # Repeated create_tables() must be completely idempotent.
    store.create_tables()
    store.create_tables()

    with store.connect() as db:
        assert db.execute("PRAGMA user_version").fetchone()[0] == 2
        assert db.execute("PRAGMA foreign_key_check").fetchall() == []
        assert db.execute("SELECT COUNT(*) FROM v1_sessions").fetchone()[0] == 1
        assert db.execute("SELECT COUNT(*) FROM v1_decisions").fetchone()[0] == 1
        assert db.execute("SELECT id FROM sessions").fetchone()["id"] == "v2-session"


def test_legacy_v1_migration_without_decisions_table(isolated_db: Path) -> None:
    raw = sqlite3.connect(isolated_db)
    try:
        raw.execute(
            """
            CREATE TABLE sessions (
                id TEXT PRIMARY KEY,
                symbol TEXT NOT NULL,
                start TEXT NOT NULL,
                cursor INTEGER NOT NULL DEFAULT 0,
                fee REAL NOT NULL,
                slippage REAL NOT NULL
            )
            """
        )
        raw.execute(
            "INSERT INTO sessions (id, symbol, start, cursor, fee, slippage) VALUES (?,?,?,?,?,?)",
            ("old-only", "ETHUSDT", "2021-01-01T00:00:00+00:00", 10, 0.001, 0.0005),
        )
        raw.commit()
    finally:
        raw.close()

    store.create_tables()

    with store.connect() as db:
        assert db.execute("PRAGMA user_version").fetchone()[0] == 2
        assert db.execute("PRAGMA foreign_key_check").fetchall() == []
        assert db.execute("SELECT id FROM v1_sessions").fetchone()["id"] == "old-only"
        assert (
            db.execute(
                "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'v1_decisions'"
            ).fetchone()
            is None
        )


def test_legacy_v1_migration_non_colliding_backup_names_and_fk_check(isolated_db: Path) -> None:
    raw = sqlite3.connect(isolated_db)
    try:
        raw.executescript(
            """
            CREATE TABLE v1_sessions (id TEXT PRIMARY KEY, symbol TEXT NOT NULL);
            INSERT INTO v1_sessions VALUES ('older-backup', 'BTCUSDT');
            CREATE TABLE v1_decisions (
                session_id TEXT NOT NULL REFERENCES v1_sessions (id),
                at INTEGER NOT NULL,
                PRIMARY KEY (session_id, at)
            );
            INSERT INTO v1_decisions VALUES ('older-backup', 0);
            """
        )
        raw.executescript(V1_SCHEMA)
        raw.execute(
            "INSERT INTO sessions (id, symbol, start, cursor, fee, slippage) VALUES (?,?,?,?,?,?)",
            ("legacy-2", "ETHUSDT", "2023-01-01T00:00:00+00:00", 12, 0.001, 0.0005),
        )
        raw.execute(
            "INSERT INTO decisions (session_id, at, target, note, again) VALUES (?,?,?,?,?)",
            ("legacy-2", 6, 1.0, "Trend entry", 1),
        )
        raw.commit()
    finally:
        raw.close()

    store.create_tables()

    with store.connect() as db:
        assert db.execute("PRAGMA user_version").fetchone()[0] == 2
        assert db.execute("PRAGMA foreign_key_check").fetchall() == []
        assert db.execute("SELECT id FROM v1_sessions").fetchone()["id"] == "older-backup"
        assert db.execute("SELECT id FROM v1_sessions_2").fetchone()["id"] == "legacy-2"
        assert db.execute("SELECT session_id FROM v1_decisions").fetchone()["session_id"] == (
            "older-backup"
        )
        assert db.execute("SELECT session_id FROM v1_decisions_2").fetchone()["session_id"] == (
            "legacy-2"
        )
        # New v2 sessions table is active and accepts v2 rows.
        _insert_session(db, "fresh-v2", mode="practice")
        assert db.execute("SELECT mode FROM sessions WHERE id = 'fresh-v2'").fetchone()["mode"] == (
            "practice"
        )


def test_migration_rolls_back_atomically_on_ddl_failure(
    isolated_db: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    raw = sqlite3.connect(isolated_db)
    try:
        raw.executescript(V1_SCHEMA)
        raw.execute(
            "INSERT INTO sessions (id, symbol, start, cursor, fee, slippage) VALUES (?,?,?,?,?,?)",
            ("atomic-1", "BTCUSDT", "2022-01-01T00:00:00+00:00", 48, 0.001, 0.0005),
        )
        raw.execute(
            "INSERT INTO decisions (session_id, at, target, note, again) VALUES (?,?,?,?,?)",
            ("atomic-1", 12, 0.25, "Keep intact on rollback", None),
        )
        raw.commit()
    finally:
        raw.close()

    monkeypatch.setattr(
        store,
        "SCHEMA_STATEMENTS",
        (*store.SCHEMA_STATEMENTS, "CREATE TABLE broken (SYNTAX ERROR HERE"),
    )

    with pytest.raises(sqlite3.OperationalError):
        store.create_tables()

    # Everything must be completely rolled back: user_version=0, legacy tables & index untouched.
    check = sqlite3.connect(isolated_db)
    check.row_factory = sqlite3.Row
    try:
        assert check.execute("PRAGMA user_version").fetchone()[0] == 0
        tables = {
            row["name"]
            for row in check.execute("SELECT name FROM sqlite_master WHERE type = 'table'")
        }
        assert tables == {"sessions", "decisions"}
        assert "v1_sessions" not in tables
        assert "orders" not in tables
        idx = check.execute(
            "SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'one_open_session'"
        ).fetchone()
        assert idx is not None
        assert check.execute("SELECT id FROM sessions").fetchone()["id"] == "atomic-1"
        assert check.execute("SELECT note FROM decisions").fetchone()["note"] == (
            "Keep intact on rollback"
        )
    finally:
        check.close()
