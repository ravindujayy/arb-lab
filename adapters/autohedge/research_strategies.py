"""Predeclared, deterministic research candidates for Binance Spot backtests.

All signals are generated after completed candle closes and are intended for
next-candle-open simulation. These rules are fixed research hypotheses, not
recommendations or claims of profitability.
"""
from __future__ import annotations

from typing import Sequence

from .historical_backtest import Bar, normalize_bars


def _rsi(values: Sequence[float], period: int = 14) -> list[float | None]:
    out: list[float | None] = [None] * len(values)
    if len(values) <= period:
        return out
    changes = [values[i] - values[i - 1] for i in range(1, len(values))]
    gains = [max(x, 0.0) for x in changes]
    losses = [max(-x, 0.0) for x in changes]
    avg_gain = sum(gains[:period]) / period
    avg_loss = sum(losses[:period]) / period

    def value(gain: float, loss: float) -> float:
        if loss == 0:
            return 100.0 if gain > 0 else 50.0
        return 100.0 - 100.0 / (1.0 + gain / loss)

    out[period] = value(avg_gain, avg_loss)
    for j in range(period, len(changes)):
        avg_gain = (avg_gain * (period - 1) + gains[j]) / period
        avg_loss = (avg_loss * (period - 1) + losses[j]) / period
        out[j + 1] = value(avg_gain, avg_loss)
    return out


def generate_donchian_breakout_signals(
    rows: Sequence[dict | Bar], *, entry_period: int = 20,
    exit_period: int = 10, start_index: int = 0,
) -> list[str]:
    """Enter on close above prior 20-bar high; exit below prior 10-bar low."""
    if not (2 <= exit_period < entry_period):
        raise ValueError("Require 2 <= exit_period < entry_period")
    bars = normalize_bars(rows)
    if not isinstance(start_index, int) or not 0 <= start_index < len(bars):
        raise ValueError("start_index must identify a candle within the input series")
    signals = ["HOLD"] * len(bars)
    in_position = False
    for i in range(start_index, len(bars)):
        if i < entry_period:
            continue
        prior_high = max(bar.high for bar in bars[i-entry_period:i])
        prior_low = min(bar.low for bar in bars[i-exit_period:i])
        if in_position:
            if bars[i].close < prior_low:
                signals[i] = "FLAT"
                in_position = False
        elif bars[i].close > prior_high:
            signals[i] = "LONG"
            in_position = True
    return signals


def generate_rsi_mean_reversion_signals(
    rows: Sequence[dict | Bar], *, rsi_period: int = 14,
    entry_rsi: float = 30.0, exit_rsi: float = 55.0,
    trend_period: int = 200, start_index: int = 0,
) -> list[str]:
    """Buy RSI <=30 only above SMA200; exit RSI >=55 or close below SMA200."""
    if rsi_period < 2 or trend_period < 2 or not 0 <= entry_rsi < exit_rsi <= 100:
        raise ValueError("Invalid RSI mean-reversion parameters")
    bars = normalize_bars(rows)
    if not isinstance(start_index, int) or not 0 <= start_index < len(bars):
        raise ValueError("start_index must identify a candle within the input series")
    closes = [bar.close for bar in bars]
    momentum = _rsi(closes, rsi_period)
    signals = ["HOLD"] * len(bars)
    in_position = False
    for i in range(start_index, len(bars)):
        if i < max(rsi_period, trend_period - 1) or momentum[i] is None:
            continue
        sma = sum(closes[i-trend_period+1:i+1]) / trend_period
        if in_position:
            if momentum[i] >= exit_rsi or closes[i] < sma:
                signals[i] = "FLAT"
                in_position = False
        elif closes[i] > sma and momentum[i] <= entry_rsi:
            signals[i] = "LONG"
            in_position = True
    return signals


STRATEGIES = {
    "ema_trend": "ema20_50_200_rsi14_baseline_v1",
    "donchian_breakout": "donchian20_entry_10_exit_v1",
    "rsi_mean_reversion": "rsi14_30_55_sma200_filter_v1",
}
