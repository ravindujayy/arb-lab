"""Predeclared, deterministic research candidates for Binance Spot backtests.

All signals are generated after completed candle closes and are intended for
next-candle-open simulation. These rules are fixed research hypotheses, not
recommendations or claims of profitability.
"""
from __future__ import annotations

from typing import Sequence
from statistics import mean, pstdev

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



def _ema(values: Sequence[float], period: int) -> list[float | None]:
    if period < 2:
        raise ValueError("EMA period must be at least 2")
    out: list[float | None] = [None] * len(values)
    if len(values) < period:
        return out
    current = sum(values[:period]) / period
    out[period - 1] = current
    alpha = 2.0 / (period + 1.0)
    for i in range(period, len(values)):
        current = alpha * values[i] + (1.0 - alpha) * current
        out[i] = current
    return out


def generate_macd_momentum_signals(
    rows: Sequence[dict | Bar], *, fast_period: int = 12,
    slow_period: int = 26, signal_period: int = 9,
    trend_period: int = 200, start_index: int = 0,
) -> list[str]:
    """Buy bullish MACD cross above SMA trend filter; exit bearish cross or trend break."""
    if not (2 <= fast_period < slow_period) or signal_period < 2 or trend_period < 2:
        raise ValueError("Invalid MACD periods")
    bars = normalize_bars(rows)
    if not isinstance(start_index, int) or not 0 <= start_index < len(bars):
        raise ValueError("start_index must identify a candle within the input series")
    closes = [bar.close for bar in bars]
    fast = _ema(closes, fast_period)
    slow = _ema(closes, slow_period)
    macd: list[float | None] = [
        (fast[i] - slow[i]) if fast[i] is not None and slow[i] is not None else None
        for i in range(len(bars))
    ]
    valid_macd = [value for value in macd if value is not None]
    signal_values = _ema(valid_macd, signal_period)
    signal_line: list[float | None] = [None] * len(bars)
    offset = len(bars) - len(valid_macd)
    for i, value in enumerate(signal_values):
        signal_line[offset + i] = value
    signals = ["HOLD"] * len(bars)
    in_position = False
    for i in range(max(start_index, slow_period + signal_period - 2, trend_period - 1), len(bars)):
        if i == 0 or macd[i] is None or macd[i - 1] is None or signal_line[i] is None or signal_line[i - 1] is None:
            continue
        sma = sum(closes[i-trend_period+1:i+1]) / trend_period
        bullish_cross = macd[i] > signal_line[i] and macd[i - 1] <= signal_line[i - 1]
        bearish_cross = macd[i] < signal_line[i] and macd[i - 1] >= signal_line[i - 1]
        if in_position:
            if bearish_cross or closes[i] < sma:
                signals[i] = "FLAT"
                in_position = False
        elif bullish_cross and closes[i] > sma:
            signals[i] = "LONG"
            in_position = True
    return signals



def generate_bollinger_breakout_signals(
    rows: Sequence[dict | Bar], *, band_period: int = 20,
    stddev_multiplier: float = 2.0, trend_period: int = 200,
    start_index: int = 0,
) -> list[str]:
    """Break above prior Bollinger upper band with a long-term SMA filter."""
    if band_period < 2 or trend_period < 2 or stddev_multiplier <= 0:
        raise ValueError("Invalid Bollinger breakout parameters")
    bars = normalize_bars(rows)
    if not isinstance(start_index, int) or not 0 <= start_index < len(bars):
        raise ValueError("start_index must identify a candle within the input series")
    closes = [bar.close for bar in bars]
    signals = ["HOLD"] * len(bars)
    in_position = False
    for i in range(max(start_index, band_period, trend_period - 1)):
        pass
    for i in range(max(start_index, band_period, trend_period - 1), len(bars)):
        prior = closes[i-band_period:i]
        middle = mean(prior)
        upper = middle + stddev_multiplier * pstdev(prior)
        trend = mean(closes[i-trend_period+1:i+1])
        if in_position:
            if closes[i] < middle or closes[i] < trend:
                signals[i] = "FLAT"
                in_position = False
        elif closes[i] > upper and closes[i] > trend:
            signals[i] = "LONG"
            in_position = True
    return signals


STRATEGIES = {
    "ema_trend": "ema20_50_200_rsi14_baseline_v1",
    "donchian_breakout": "donchian20_entry_10_exit_v1",
    "rsi_mean_reversion": "rsi14_30_55_sma200_filter_v1",
    "macd_momentum": "macd12_26_9_sma200_filter_v1",
    "bollinger_breakout": "bollinger20_2_sma200_breakout_v1",
}
