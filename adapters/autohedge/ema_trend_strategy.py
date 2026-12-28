"""Transparent, deterministic EMA trend-following baseline for Spot backtests.

Signals are calculated using each completed candle and are intended for
execution by the backtest engine at the next candle open. This is a research
baseline, not a claim of profitability or an LLM-generated signal.
"""
from __future__ import annotations

from typing import Sequence

from .historical_backtest import Bar, normalize_bars


def _ema_series(values: Sequence[float], period: int) -> list[float | None]:
    out: list[float | None] = [None] * len(values)
    if len(values) < period:
        return out
    value = sum(values[:period]) / period
    out[period - 1] = value
    alpha = 2.0 / (period + 1.0)
    for i in range(period, len(values)):
        value = alpha * values[i] + (1.0 - alpha) * value
        out[i] = value
    return out


def _rsi_series(values: Sequence[float], period: int = 14) -> list[float | None]:
    out: list[float | None] = [None] * len(values)
    if len(values) <= period:
        return out
    changes = [values[i] - values[i - 1] for i in range(1, len(values))]
    gains = [max(change, 0.0) for change in changes]
    losses = [max(-change, 0.0) for change in changes]
    avg_gain = sum(gains[:period]) / period
    avg_loss = sum(losses[:period]) / period

    def value(gain: float, loss: float) -> float:
        if loss == 0:
            return 100.0 if gain > 0 else 50.0
        rs = gain / loss
        return 100.0 - 100.0 / (1.0 + rs)

    out[period] = value(avg_gain, avg_loss)
    for change_index in range(period, len(changes)):
        avg_gain = (avg_gain * (period - 1) + gains[change_index]) / period
        avg_loss = (avg_loss * (period - 1) + losses[change_index]) / period
        out[change_index + 1] = value(avg_gain, avg_loss)
    return out


def generate_ema_trend_signals(
    rows: Sequence[dict | Bar],
    *,
    fast_period: int = 20,
    medium_period: int = 50,
    slow_period: int = 200,
    rsi_period: int = 14,
    entry_rsi_min: float = 50.0,
    entry_rsi_max: float = 70.0,
    exit_rsi: float = 78.0,
    start_index: int = 0,
) -> list[str]:
    """Return one LONG/FLAT/HOLD close-of-bar signal per input candle.

    Entry: close > EMA-fast > EMA-medium > EMA-slow and RSI in the configured
    momentum band. Exit: close below EMA-medium, fast EMA below medium EMA,
    or RSI above exit_rsi. No future bars or centered windows are used.
    """
    if not (2 <= fast_period < medium_period < slow_period):
        raise ValueError("Require 2 <= fast_period < medium_period < slow_period")
    if not (2 <= rsi_period < slow_period):
        raise ValueError("rsi_period must be >= 2 and below slow_period")
    if not (0 <= entry_rsi_min < entry_rsi_max <= 100 and 0 <= exit_rsi <= 100):
        raise ValueError("RSI thresholds must be between 0 and 100")

    bars = normalize_bars(rows)
    if not isinstance(start_index, int) or not 0 <= start_index < len(bars):
        raise ValueError("start_index must identify a candle within the input series")
    closes = [bar.close for bar in bars]
    fast = _ema_series(closes, fast_period)
    medium = _ema_series(closes, medium_period)
    slow = _ema_series(closes, slow_period)
    rsi = _rsi_series(closes, rsi_period)

    signals: list[str] = []
    in_position = False
    for i, close in enumerate(closes):
        if i < start_index:
            signals.append("HOLD")
            continue
        values = (fast[i], medium[i], slow[i], rsi[i])
        if any(value is None for value in values):
            signals.append("HOLD")
            continue
        f, m, s, momentum = values
        if in_position:
            if close < m or f < m or momentum >= exit_rsi:
                signals.append("FLAT")
                in_position = False
            else:
                signals.append("HOLD")
        elif close > f > m > s and entry_rsi_min <= momentum <= entry_rsi_max:
            signals.append("LONG")
            in_position = True
        else:
            signals.append("HOLD")
    return signals
