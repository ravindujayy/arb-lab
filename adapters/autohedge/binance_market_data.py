"""Deterministic Binance Spot OHLCV context for AutoHedge.

This module is analysis-only. It fetches public market data and produces
auditable indicators; it does not place, sign, simulate or route orders.
"""
from __future__ import annotations

import json
import math
import time
from dataclasses import asdict, dataclass
from datetime import datetime, timezone
from typing import Any

import httpx

BASE_URL = "https://api.binance.com"
ALLOWED_INTERVALS = {
    "1m", "3m", "5m", "15m", "30m", "1h", "2h", "4h",
    "6h", "8h", "12h", "1d", "3d", "1w", "1M",
}


class MarketDataError(ValueError):
    """Raised when exchange data is unavailable or fails validation."""


@dataclass(frozen=True)
class Candle:
    open_time: int
    open: float
    high: float
    low: float
    close: float
    volume: float
    close_time: int


def _finite_positive(value: Any, label: str) -> float:
    try:
        number = float(value)
    except (TypeError, ValueError) as exc:
        raise MarketDataError(f"Invalid {label}") from exc
    if not math.isfinite(number) or number <= 0:
        raise MarketDataError(f"Invalid {label}")
    return number


def _parse_klines(rows: list[list[Any]], now_ms: int) -> list[Candle]:
    candles: list[Candle] = []
    for row in rows:
        if len(row) < 7:
            raise MarketDataError("Malformed Binance kline row")
        open_time, close_time = int(row[0]), int(row[6])
        # Never use the currently forming candle.
        if close_time >= now_ms:
            continue
        candle = Candle(
            open_time=open_time,
            open=_finite_positive(row[1], "open"),
            high=_finite_positive(row[2], "high"),
            low=_finite_positive(row[3], "low"),
            close=_finite_positive(row[4], "close"),
            volume=float(row[5]),
            close_time=close_time,
        )
        if not math.isfinite(candle.volume) or candle.volume < 0:
            raise MarketDataError("Invalid candle volume")
        if candle.high < max(candle.open, candle.close, candle.low):
            raise MarketDataError("OHLC high/low relationship invalid")
        if candle.low > min(candle.open, candle.close, candle.high):
            raise MarketDataError("OHLC high/low relationship invalid")
        candles.append(candle)

    candles.sort(key=lambda c: c.open_time)
    if len({c.open_time for c in candles}) != len(candles):
        raise MarketDataError("Duplicate candle timestamps")
    if len(candles) < 210:
        raise MarketDataError(
            f"Need at least 210 completed candles; received {len(candles)}"
        )
    return candles


def _ema(values: list[float], period: int) -> float:
    if len(values) < period:
        raise MarketDataError(f"Insufficient values for EMA{period}")
    alpha = 2.0 / (period + 1.0)
    value = sum(values[:period]) / period
    for item in values[period:]:
        value = alpha * item + (1.0 - alpha) * value
    return value


def _rsi(values: list[float], period: int = 14) -> float:
    deltas = [values[i] - values[i - 1] for i in range(1, len(values))]
    if len(deltas) < period:
        raise MarketDataError("Insufficient values for RSI")
    gains = [max(x, 0.0) for x in deltas]
    losses = [max(-x, 0.0) for x in deltas]
    avg_gain = sum(gains[:period]) / period
    avg_loss = sum(losses[:period]) / period
    for i in range(period, len(deltas)):
        avg_gain = (avg_gain * (period - 1) + gains[i]) / period
        avg_loss = (avg_loss * (period - 1) + losses[i]) / period
    if avg_loss == 0:
        return 100.0 if avg_gain > 0 else 50.0
    rs = avg_gain / avg_loss
    return 100.0 - (100.0 / (1.0 + rs))


def _atr(candles: list[Candle], period: int = 14) -> float:
    trs = []
    for i in range(1, len(candles)):
        cur, prev = candles[i], candles[i - 1]
        trs.append(max(
            cur.high - cur.low,
            abs(cur.high - prev.close),
            abs(cur.low - prev.close),
        ))
    if len(trs) < period:
        raise MarketDataError("Insufficient values for ATR")
    value = sum(trs[:period]) / period
    for item in trs[period:]:
        value = (value * (period - 1) + item) / period
    return value


def _realized_volatility(closes: list[float], period: int = 30) -> float:
    returns = [
        math.log(closes[i] / closes[i - 1])
        for i in range(len(closes) - period, len(closes))
    ]
    if len(returns) < 2:
        raise MarketDataError("Insufficient returns for realized volatility")
    mean = sum(returns) / len(returns)
    variance = sum((x - mean) ** 2 for x in returns) / (len(returns) - 1)
    return math.sqrt(variance)


def calculate_indicators(candles: list[Candle], symbol: str, interval: str) -> dict[str, Any]:
    closes = [c.close for c in candles]
    volumes = [c.volume for c in candles]
    last = candles[-1]
    ema20, ema50, ema200 = (_ema(closes, p) for p in (20, 50, 200))
    atr14 = _atr(candles)
    rsi14 = _rsi(closes)
    avg_volume20 = sum(volumes[-21:-1]) / 20
    volume_ratio = (volumes[-1] / avg_volume20) if avg_volume20 > 0 else None
    rv30 = _realized_volatility(closes, 30)
    atr_pct = atr14 / last.close * 100.0
    trend_up = last.close > ema20 > ema50 > ema200
    trend_down = last.close < ema20 < ema50 < ema200
    if trend_up:
        regime = "uptrend"
    elif trend_down:
        regime = "downtrend"
    else:
        regime = "mixed_or_ranging"

    recent = candles[-50:-1]
    return {
        "symbol": symbol,
        "venue": "Binance Spot",
        "interval": interval,
        "source": f"{BASE_URL}/api/v3/klines",
        "bar_count": len(candles),
        "latest_completed_candle_close_time": datetime.fromtimestamp(
            last.close_time / 1000, tz=timezone.utc
        ).isoformat(),
        "data_as_of_utc": datetime.now(timezone.utc).isoformat(),
        "latest_close": last.close,
        "ema20": ema20,
        "ema50": ema50,
        "ema200": ema200,
        "rsi14": rsi14,
        "atr14": atr14,
        "atr14_percent": atr_pct,
        "realized_volatility_30_bar": rv30,
        "volume_last_bar": volumes[-1],
        "volume_average_previous_20_bars": avg_volume20,
        "volume_ratio_vs_previous_20": volume_ratio,
        "recent_49_bar_support": min(c.low for c in recent),
        "recent_49_bar_resistance": max(c.high for c in recent),
        "regime": regime,
        "trend_alignment": "bullish" if trend_up else "bearish" if trend_down else "mixed",
        "data_quality": "valid_completed_candles",
        "calculations": "deterministic",
        "not_a_trade_signal": True,
    }


def fetch_binance_spot_context(
    symbol: str,
    interval: str = "1h",
    limit: int = 500,
    timeout_seconds: float = 15.0,
) -> dict[str, Any]:
    symbol = symbol.upper().strip()
    if not symbol.isalnum() or not symbol.endswith("USDT"):
        raise MarketDataError("Only alphanumeric Binance Spot USDT symbols are supported")
    if interval not in ALLOWED_INTERVALS:
        raise MarketDataError("Unsupported Binance kline interval")
    if not 210 <= limit <= 1000:
        raise MarketDataError("limit must be between 210 and 1000")

    now_ms = int(time.time() * 1000)
    try:
        with httpx.Client(timeout=timeout_seconds) as client:
            info = client.get(
                f"{BASE_URL}/api/v3/exchangeInfo",
                params={"symbol": symbol},
            )
            info.raise_for_status()
            payload = info.json()
            symbols = payload.get("symbols", [])
            if not symbols:
                raise MarketDataError(f"{symbol} is not listed on Binance Spot")
            meta = symbols[0]
            if (
                meta.get("status") != "TRADING"
                or meta.get("quoteAsset") != "USDT"
                or not meta.get("isSpotTradingAllowed", False)
            ):
                raise MarketDataError(f"{symbol} is not an active Binance Spot USDT pair")

            response = client.get(
                f"{BASE_URL}/api/v3/klines",
                params={"symbol": symbol, "interval": interval, "limit": limit},
            )
            response.raise_for_status()
            rows = response.json()
    except httpx.HTTPError as exc:
        raise MarketDataError(f"Binance public market-data request failed: {exc}") from exc

    candles = _parse_klines(rows, now_ms)
    result = calculate_indicators(candles, symbol, interval)
    result["exchange_symbol_status"] = meta.get("status")
    return result


def build_autohedge_task(
    task: str,
    symbols: list[str],
    interval: str = "1h",
    limit: int = 500,
) -> str:
    """Append deterministic Binance data context to an existing AutoHedge task."""
    if not symbols or len(symbols) > 10:
        raise MarketDataError("Provide between 1 and 10 symbols")
    contexts = []
    errors = []
    for symbol in symbols:
        try:
            contexts.append(fetch_binance_spot_context(symbol, interval, limit))
        except MarketDataError as exc:
            errors.append({"symbol": symbol, "error": str(exc)})
    payload = {
        "market_data_context": contexts,
        "market_data_errors": errors,
        "instruction": (
            "Use the supplied deterministic market data as the factual "
            "quantitative baseline. Do not invent missing indicators or "
            "convert this context alone into an order. Explicitly identify "
            "stale/missing data and let the existing Director/Risk/Execution "
            "workflow operate unchanged."
        ),
    }
    return (
        task
        + "\n\nBINANCE SPOT DETERMINISTIC MARKET DATA (JSON):\n"
        + json.dumps(payload, sort_keys=True, separators=(",", ":"))
    )
