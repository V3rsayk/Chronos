"""FastAPI REST API for Chronos v2."""

import os
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Annotated, Any

from fastapi import FastAPI, Query, Request
from fastapi.middleware.gzip import GZipMiddleware
from fastapi.responses import JSONResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field, model_validator

from chronos import data, sessions, store
from chronos.data import Timeframe
from chronos.sessions import ConflictError, NotFoundError, SessionMode
from chronos.simulator import MAX_LEVERAGE, MIN_LEVERAGE, SMALLEST_ORDER, OrderType, Side

WEB_DIR = Path(os.environ.get("CHRONOS_WEB", Path(__file__).parents[2] / "frontend" / "dist"))


@asynccontextmanager
async def lifespan(_: FastAPI) -> AsyncIterator[None]:
    store.create_tables()
    yield


app = FastAPI(title="Chronos", lifespan=lifespan)
app.add_middleware(GZipMiddleware)


@app.exception_handler(NotFoundError)
async def _handle_not_found(_: Request, exc: NotFoundError) -> JSONResponse:
    return JSONResponse(status_code=404, content={"detail": str(exc)})


@app.exception_handler(ConflictError)
async def _handle_conflict(_: Request, exc: ConflictError) -> JSONResponse:
    return JSONResponse(status_code=409, content={"detail": str(exc)})


class SyncRequest(BaseModel):
    symbols: list[str] | None = None


class CreateSessionRequest(BaseModel):
    mode: SessionMode = "practice"
    symbol: str | None = None
    startTs: int | None = None
    tf: Timeframe | None = None
    makerFee: Annotated[float, Field(ge=0.0, le=0.1, allow_inf_nan=False)] | None = None
    takerFee: Annotated[float, Field(ge=0.0, le=0.1, allow_inf_nan=False)] | None = None
    slippage: Annotated[float, Field(ge=0.0, le=0.1, allow_inf_nan=False)] | None = None
    taxRate: Annotated[float, Field(ge=0.0, le=1.0, allow_inf_nan=False)] | None = None


class UpdateViewRequest(BaseModel):
    activeSymbol: str | None = None
    activeTf: Timeframe | None = None
    makerFee: Annotated[float, Field(ge=0.0, le=0.1, allow_inf_nan=False)] | None = None
    takerFee: Annotated[float, Field(ge=0.0, le=0.1, allow_inf_nan=False)] | None = None
    slippage: Annotated[float, Field(ge=0.0, le=0.1, allow_inf_nan=False)] | None = None
    taxRate: Annotated[float, Field(ge=0.0, le=1.0, allow_inf_nan=False)] | None = None


class AdvanceRequest(BaseModel):
    stepCandles: Annotated[int, Field(ge=1, le=100_000)] = 1
    tf: Timeframe | None = None
    toMin: Annotated[int, Field(ge=0)] | None = None
    skipClosed: bool = False


class CutRequest(BaseModel):
    startTs: int


class PlaceOrderRequest(BaseModel):
    symbol: str
    side: Side
    orderType: OrderType
    margin: Annotated[float, Field(ge=SMALLEST_ORDER, allow_inf_nan=False)]
    leverage: Annotated[float, Field(ge=MIN_LEVERAGE, le=MAX_LEVERAGE, allow_inf_nan=False)] = 1.0
    limitPrice: Annotated[float, Field(gt=0.0, allow_inf_nan=False)] | None = None
    tpPrice: Annotated[float, Field(gt=0.0, allow_inf_nan=False)] | None = None
    slPrice: Annotated[float, Field(gt=0.0, allow_inf_nan=False)] | None = None
    note: Annotated[str, Field(max_length=2000)] = ""

    @model_validator(mode="after")
    def _require_limit_price(self) -> "PlaceOrderRequest":
        if self.orderType == "limit" and self.limitPrice is None:
            raise ValueError("limitPrice is required for limit orders.")
        return self


class UpdateOrderRequest(BaseModel):
    limitPrice: Annotated[float, Field(gt=0.0, allow_inf_nan=False)] | None = None
    tpPrice: Annotated[float, Field(gt=0.0, allow_inf_nan=False)] | None = None
    slPrice: Annotated[float, Field(gt=0.0, allow_inf_nan=False)] | None = None
    clearTp: bool = False
    clearSl: bool = False
    note: Annotated[str, Field(max_length=2000)] | None = None


class UpdatePositionRequest(BaseModel):
    tpPrice: Annotated[float, Field(gt=0.0, allow_inf_nan=False)] | None = None
    slPrice: Annotated[float, Field(gt=0.0, allow_inf_nan=False)] | None = None
    clearTp: bool = False
    clearSl: bool = False
    note: Annotated[str, Field(max_length=2000)] | None = None


class ReviewRequest(BaseModel):
    again: bool


class CreateDrawingRequest(BaseModel):
    symbol: str
    tool: Annotated[str, Field(min_length=1, max_length=64)]
    points: list[dict[str, Any]]
    style: dict[str, Any] = Field(default_factory=dict)


class UpdateDrawingRequest(BaseModel):
    tool: Annotated[str, Field(min_length=1, max_length=64)] | None = None
    points: list[dict[str, Any]] | None = None
    style: dict[str, Any] | None = None


@app.get("/api/health")
def health() -> dict[str, str]:
    with store.connect() as db:
        db.execute("SELECT 1 FROM sessions LIMIT 1")
    return {"status": "ok"}


@app.get("/api/data/status")
def data_status() -> dict[str, Any]:
    return data.sync_manager.status()


@app.post("/api/data/sync")
def data_sync(body: SyncRequest | None = None) -> dict[str, Any]:
    symbols = body.symbols if body is not None else None
    if symbols is not None:
        unknown = [s for s in symbols if s not in data.ASSETS]
        if unknown:
            raise NotFoundError(f"Unknown market symbols: {', '.join(unknown)}")
    return data.sync_manager.start(symbols)


@app.get("/api/markets")
def markets() -> list[dict[str, Any]]:
    return sessions.list_markets()


@app.get("/api/markets/{symbol}/preview")
def market_preview(
    symbol: str,
    tf: Timeframe = "1d",
    before: int | None = None,
    limit: Annotated[int, Query(ge=1, le=2000)] = 600,
) -> dict[str, Any]:
    return sessions.preview_market(symbol, tf=tf, before=before, limit=limit)


@app.get("/api/history")
def history() -> list[dict[str, Any]]:
    return sessions.market_history()


@app.get("/api/sessions")
def list_sessions() -> list[dict[str, Any]]:
    with store.connect() as db:
        return sessions.list_sessions(db)


@app.post("/api/sessions")
def create_session(body: CreateSessionRequest | None = None) -> dict[str, Any]:
    payload = body or CreateSessionRequest()
    with store.connect(write=True) as db:
        return sessions.create_session(
            db,
            mode=payload.mode,
            symbol=payload.symbol,
            start_ts=payload.startTs,
            tf=payload.tf,
            maker_fee=payload.makerFee,
            taker_fee=payload.takerFee,
            slippage=payload.slippage,
            tax_rate=payload.taxRate,
        )


@app.get("/api/sessions/{session_id}")
def read_session(session_id: str) -> dict[str, Any]:
    with store.connect() as db:
        return sessions.load(db, session_id).state()


@app.get("/api/sessions/{session_id}/candles")
def read_candles(
    session_id: str,
    symbol: str,
    tf: Timeframe = "5m",
    before: int | None = None,
    limit: Annotated[int, Query(ge=1, le=2000)] = 600,
) -> dict[str, Any]:
    with store.connect() as db:
        return sessions.load(db, session_id).candles(symbol, tf, before=before, limit=limit)


@app.patch("/api/sessions/{session_id}/view")
def update_view(session_id: str, body: UpdateViewRequest) -> dict[str, Any]:
    with store.connect(write=True) as db:
        return sessions.update_view(
            db,
            session_id,
            active_symbol=body.activeSymbol,
            active_tf=body.activeTf,
            maker_fee=body.makerFee,
            taker_fee=body.takerFee,
            slippage=body.slippage,
            tax_rate=body.taxRate,
        )


@app.post("/api/sessions/{session_id}/advance")
def advance(session_id: str, body: AdvanceRequest | None = None) -> dict[str, Any]:
    payload = body or AdvanceRequest()
    with store.connect(write=True) as db:
        return sessions.advance(
            db,
            session_id,
            step_candles=payload.stepCandles,
            tf=payload.tf,
            to_min=payload.toMin,
            skip_closed=payload.skipClosed,
        )


@app.post("/api/sessions/{session_id}/cut")
def cut(session_id: str, body: CutRequest) -> dict[str, Any]:
    with store.connect(write=True) as db:
        return sessions.cut(db, session_id, body.startTs)


@app.post("/api/sessions/{session_id}/orders")
def place_order(session_id: str, body: PlaceOrderRequest) -> dict[str, Any]:
    with store.connect(write=True) as db:
        return sessions.place_order(
            db,
            session_id,
            symbol=body.symbol,
            side=body.side,
            order_type=body.orderType,
            margin=body.margin,
            leverage=body.leverage,
            limit_price=body.limitPrice,
            tp_price=body.tpPrice,
            sl_price=body.slPrice,
            note=body.note,
        )


@app.patch("/api/sessions/{session_id}/orders/{order_id}")
def update_order(session_id: str, order_id: str, body: UpdateOrderRequest) -> dict[str, Any]:
    with store.connect(write=True) as db:
        return sessions.update_order(
            db,
            session_id,
            order_id,
            limit_price=body.limitPrice,
            tp_price=body.tpPrice,
            sl_price=body.slPrice,
            clear_tp=body.clearTp,
            clear_sl=body.clearSl,
            note=body.note,
        )


@app.delete("/api/sessions/{session_id}/orders/{order_id}")
def cancel_order(session_id: str, order_id: str) -> dict[str, Any]:
    with store.connect(write=True) as db:
        return sessions.cancel_order(db, session_id, order_id)


@app.patch("/api/sessions/{session_id}/positions/{pos_id}")
def update_position(session_id: str, pos_id: str, body: UpdatePositionRequest) -> dict[str, Any]:
    with store.connect(write=True) as db:
        return sessions.update_position(
            db,
            session_id,
            pos_id,
            tp_price=body.tpPrice,
            sl_price=body.slPrice,
            clear_tp=body.clearTp,
            clear_sl=body.clearSl,
            note=body.note,
        )


@app.post("/api/sessions/{session_id}/positions/{pos_id}/close")
def close_position(session_id: str, pos_id: str) -> dict[str, Any]:
    with store.connect(write=True) as db:
        return sessions.close_position_manual(db, session_id, pos_id)


@app.put("/api/sessions/{session_id}/positions/{pos_id}/review")
def review_position(session_id: str, pos_id: str, body: ReviewRequest) -> dict[str, Any]:
    with store.connect(write=True) as db:
        return sessions.review_position(db, session_id, pos_id, body.again)


@app.get("/api/sessions/{session_id}/drawings")
def list_drawings(session_id: str, symbol: str | None = None) -> list[dict[str, Any]]:
    with store.connect() as db:
        return sessions.list_drawings(db, session_id, symbol=symbol)


@app.post("/api/sessions/{session_id}/drawings")
def create_drawing(session_id: str, body: CreateDrawingRequest) -> dict[str, Any]:
    with store.connect(write=True) as db:
        return sessions.create_drawing(
            db,
            session_id,
            symbol=body.symbol,
            tool=body.tool,
            points=body.points,
            style=body.style,
        )


@app.patch("/api/sessions/{session_id}/drawings/{drawing_id}")
def update_drawing(session_id: str, drawing_id: str, body: UpdateDrawingRequest) -> dict[str, Any]:
    with store.connect(write=True) as db:
        return sessions.update_drawing(
            db,
            session_id,
            drawing_id,
            tool=body.tool,
            points=body.points,
            style=body.style,
        )


@app.delete("/api/sessions/{session_id}/drawings/{drawing_id}")
def delete_drawing(session_id: str, drawing_id: str) -> dict[str, str]:
    with store.connect(write=True) as db:
        return sessions.delete_drawing(db, session_id, drawing_id)


@app.delete("/api/sessions/{session_id}/drawings")
def clear_drawings(session_id: str, symbol: str) -> dict[str, Any]:
    with store.connect(write=True) as db:
        return sessions.clear_drawings(db, session_id, symbol)


@app.post("/api/sessions/{session_id}/end")
def end_session(session_id: str) -> dict[str, Any]:
    with store.connect(write=True) as db:
        return sessions.end_session(db, session_id)


@app.get("/api/sessions/{session_id}/reveal")
def reveal_session(session_id: str) -> dict[str, Any]:
    with store.connect() as db:
        return sessions.reveal_session(db, session_id)


if WEB_DIR.is_dir():
    app.mount("/", StaticFiles(directory=WEB_DIR, html=True))
