from __future__ import annotations

import asyncio
import os
import time
from typing import Literal

import ccxt
import numpy as np
import pandas as pd
import riskfolio as rp
from fastapi import Depends, FastAPI, Header, HTTPException
from pydantic import BaseModel, Field, field_validator

app = FastAPI(title="Arb Lab Quant Stack", version="0.1.0")
API_KEY = os.getenv("QUANT_STACK_API_KEY", "").strip()
ALLOWED_EXCHANGES = {"binance", "bybit", "okx", "kraken"}
TIMEFRAME_MS = {
    "1m": 60_000, "3m": 180_000, "5m": 300_000, "15m": 900_000,
    "30m": 1_800_000, "1h": 3_600_000, "2h": 7_200_000,
    "4h": 14_400_000, "1d": 86_400_000,
}


async def authorize(authorization: str | None = Header(default=None)) -> None:
    if not API_KEY:
        raise HTTPException(status_code=503, detail="Quant stack adapter is locked until QUANT_STACK_API_KEY is configured")
    if authorization != f"Bearer {API_KEY}":
        raise HTTPException(status_code=401, detail="Invalid quant-stack adapter credentials")


class MarketSnapshotRequest(BaseModel):
    exchange: str = "binance"
    symbol: str = Field(min_length=3, max_length=30)
    timeframe: str = "1h"
    limit: int = Field(default=500, ge=50, le=2000)

    @field_validator("exchange")
    @classmethod
    def validate_exchange(cls, value: str) -> str:
        value = value.lower().strip()
        if value not in ALLOWED_EXCHANGES:
            raise ValueError("Exchange is not in the public-market-data allowlist")
        return value

    @field_validator("timeframe")
    @classmethod
    def validate_timeframe(cls, value: str) -> str:
        if value not in TIMEFRAME_MS:
            raise ValueError("Unsupported timeframe")
        return value


class PortfolioOptimizeRequest(BaseModel):
    returns: dict[str, list[float]] = Field(min_length=2)
    risk_measure: Literal["CVaR"] = "CVaR"
    minimum_observations: int = Field(default=60, ge=30, le=5000)

    @field_validator("returns")
    @classmethod
    def validate_returns(cls, value: dict[str, list[float]]) -> dict[str, list[float]]:
        if len(value) < 2 or len(value) > 30:
            raise ValueError("Provide returns for 2 to 30 assets")
        lengths = {len(series) for series in value.values()}
        if len(lengths) != 1:
            raise ValueError("All asset return series must have the same number of observations")
        if not lengths or next(iter(lengths)) < 30:
            raise ValueError("At least 30 aligned observations are required")
        for asset, series in value.items():
            if not asset.strip() or not all(np.isfinite(x) for x in series):
                raise ValueError(f"Invalid return observations for {asset!r}")
            if any(x <= -1 for x in series):
                raise ValueError("Simple returns must be greater than -100%")
        return value


def _fetch_snapshot(req: MarketSnapshotRequest) -> dict:
    exchange_type = getattr(ccxt, req.exchange, None)
    if exchange_type is None:
        raise ValueError("Exchange adapter is unavailable in this CCXT build")
    # Public-only client: no API key, secret, wallet, or private trading capability is configured.
    exchange = exchange_type({"enableRateLimit": True, "timeout": 12_000})
    try:
        exchange.load_markets()
        if req.symbol not in exchange.markets:
            raise ValueError(f"{req.symbol} is not a listed market on {req.exchange}")
        market = exchange.market(req.symbol)
        if market.get("active") is False:
            raise ValueError(f"{req.symbol} is not an active market")
        if not exchange.has.get("fetchOHLCV"):
            raise ValueError(f"{req.exchange} does not expose OHLCV through CCXT")
        rows = exchange.fetch_ohlcv(req.symbol, timeframe=req.timeframe, limit=req.limit)
        now_ms = exchange.milliseconds()
        interval_ms = TIMEFRAME_MS[req.timeframe]
        # Never pass the still-forming candle into downstream research.
        closed = [row for row in rows if int(row[0]) + interval_ms <= now_ms]
        if len(closed) < 30:
            raise ValueError("Insufficient completed candles returned by the exchange")
        closes = [float(row[4]) for row in closed]
        if any(not np.isfinite(price) or price <= 0 for price in closes):
            raise ValueError("Exchange returned invalid close prices")
        returns = (pd.Series(closes).pct_change().dropna()).tolist()
        return {
            "ok": True,
            "mode": "PUBLIC_DATA_ONLY",
            "executionAllowed": False,
            "exchange": req.exchange,
            "symbol": req.symbol,
            "timeframe": req.timeframe,
            "candleCount": len(closed),
            "lastCandleAt": pd.to_datetime(closed[-1][0], unit="ms", utc=True).isoformat(),
            "observedAt": pd.Timestamp.now(tz="UTC").isoformat(),
            "closes": closes,
            "returns": returns,
            "market": {
                "base": market.get("base"),
                "quote": market.get("quote"),
                "spot": market.get("spot"),
                "contract": market.get("contract"),
            },
            "warnings": ["Public market data only; no order-book execution simulation or profitability claim."],
        }
    finally:
        close = getattr(exchange, "close", None)
        if callable(close):
            try:
                close()
            except Exception:
                pass


def _optimize_portfolio(req: PortfolioOptimizeRequest) -> dict:
    frame = pd.DataFrame(req.returns)
    frame = frame.replace([np.inf, -np.inf], np.nan).dropna(how="any")
    if len(frame) < req.minimum_observations:
        raise ValueError(
            f"Only {len(frame)} aligned observations remain; "
            f"{req.minimum_observations} are required"
        )
    if (frame.std(ddof=1) <= 0).any():
        raise ValueError("Each asset must have non-zero return variance")
    portfolio = rp.Portfolio(returns=frame)
    portfolio.assets_stats(method_mu="hist", method_cov="hist")
    weights = portfolio.optimization(
        model="Classic",
        rm=req.risk_measure,
        obj="MinRisk",
        hist=True,
    )
    if weights is None or weights.empty:
        raise ValueError("Riskfolio-Lib did not produce a feasible allocation")
    vector = weights.iloc[:, 0].astype(float)
    if not np.isfinite(vector.to_numpy()).all():
        raise ValueError("Optimizer returned non-finite weights")
    vector = vector.clip(lower=0)
    total = float(vector.sum())
    if total <= 0:
        raise ValueError("Optimizer returned no positive allocation")
    vector = vector / total
    return {
        "ok": True,
        "mode": "RESEARCH_ALLOCATION_ONLY",
        "executionAllowed": False,
        "optimizer": "Riskfolio-Lib",
        "model": "Classic",
        "riskMeasure": req.risk_measure,
        "objective": "MinRisk",
        "observations": len(frame),
        "assets": list(frame.columns),
        "weights": {str(k): float(v) for k, v in vector.items()},
        "warnings": [
            "Weights are a historical CVaR-minimisation research output, not a return forecast.",
            "Apply Arb Lab exposure caps, liquidity checks, costs and drawdown controls before any order sizing.",
        ],
    }


@app.get("/health")
async def health(_: None = Depends(authorize)) -> dict:
    return {
        "ok": True,
        "name": "arb-lab-quant-stack",
        "version": "0.1.0",
        "capabilities": ["ccxt_public_market_data", "riskfolio_cvar_allocation"],
        "executionAllowed": False,
    }


@app.post("/v1/market/snapshot")
async def market_snapshot(req: MarketSnapshotRequest, _: None = Depends(authorize)) -> dict:
    try:
        return await asyncio.to_thread(_fetch_snapshot, req)
    except Exception as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc


@app.post("/v1/portfolio/optimize")
async def portfolio_optimize(req: PortfolioOptimizeRequest, _: None = Depends(authorize)) -> dict:
    try:
        return await asyncio.to_thread(_optimize_portfolio, req)
    except Exception as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
