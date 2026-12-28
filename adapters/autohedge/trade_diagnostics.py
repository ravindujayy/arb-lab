"""Trade-level and lagged market-regime diagnostics for offline backtests.

Regime features use only completed candles up to the regime timestamp. A trade
is attributed to the regime known at the previous candle close (the decision
time before its next-open entry). OHLC-based MAE/MFE are estimates, not tick
path reconstruction. This module never generates orders or trading signals.
"""
from __future__ import annotations

from collections import Counter, defaultdict
from statistics import mean, median
from typing import Any, Sequence

from .historical_backtest import Bar, normalize_bars


REGIME_LOOKBACK = 20
ATR_PERIOD = 14
TREND_RETURN_THRESHOLD_PERCENT = 3.0
HIGH_VOLATILITY_ATR_PERCENT = 1.5


def _bar_value(row: dict[str, Any] | Bar, key: str) -> float | int:
    return getattr(row, key) if isinstance(row, Bar) else row[key]


def classify_market_regimes(
    rows: Sequence[dict[str, Any] | Bar],
    *,
    trend_lookback: int = REGIME_LOOKBACK,
    atr_period: int = ATR_PERIOD,
    trend_threshold_percent: float = TREND_RETURN_THRESHOLD_PERCENT,
    high_volatility_atr_percent: float = HIGH_VOLATILITY_ATR_PERCENT,
) -> list[dict[str, Any]]:
    """Label each candle using trailing return and ATR known at that close."""
    if trend_lookback < 2 or atr_period < 2:
        raise ValueError("Regime lookbacks must be at least 2")
    if trend_threshold_percent <= 0 or high_volatility_atr_percent <= 0:
        raise ValueError("Regime thresholds must be positive")

    bars = normalize_bars(rows)
    output: list[dict[str, Any]] = []
    true_ranges: list[float] = []
    for i, bar in enumerate(bars):
        previous_close = bars[i - 1].close if i else bar.close
        true_ranges.append(max(
            bar.high - bar.low,
            abs(bar.high - previous_close),
            abs(bar.low - previous_close),
        ))
        if i < max(trend_lookback, atr_period):
            output.append({
                "open_time": bar.open_time,
                "regime": "insufficient_history",
                "return_lookback_percent": None,
                "atr_percent": None,
            })
            continue

        reference_close = bars[i - trend_lookback].close
        trailing_return = (bar.close / reference_close - 1.0) * 100.0
        atr = mean(true_ranges[i - atr_period + 1:i + 1])
        atr_percent = atr / bar.close * 100.0
        if trailing_return >= trend_threshold_percent:
            direction = "uptrend"
        elif trailing_return <= -trend_threshold_percent:
            direction = "downtrend"
        else:
            direction = "range"
        volatility = "high_volatility" if atr_percent >= high_volatility_atr_percent else "normal_volatility"
        output.append({
            "open_time": bar.open_time,
            "regime": f"{volatility}_{direction}",
            "return_lookback_percent": round(trailing_return, 6),
            "atr_percent": round(atr_percent, 6),
        })
    return output


def _trade_summary(trades: list[dict[str, Any]]) -> dict[str, Any]:
    pnls = [float(t["net_pnl"]) for t in trades]
    winners = [p for p in pnls if p > 0]
    losers = [p for p in pnls if p < 0]
    gross_profit = sum(winners)
    gross_loss = abs(sum(losers))
    return {
        "trade_count": len(trades),
        "winning_trades": len(winners),
        "losing_trades": len(losers),
        "win_rate_percent": round(len(winners) / len(trades) * 100.0, 4) if trades else 0.0,
        "net_pnl": round(sum(pnls), 8),
        "average_net_pnl": round(mean(pnls), 8) if pnls else 0.0,
        "average_winner": round(mean(winners), 8) if winners else None,
        "average_loser": round(mean(losers), 8) if losers else None,
        "profit_factor": round(gross_profit / gross_loss, 6) if gross_loss else (None if not gross_profit else "infinite"),
        "average_holding_bars": round(mean([int(t["holding_bars"]) for t in trades]), 4) if trades else 0.0,
        "median_holding_bars": median([int(t["holding_bars"]) for t in trades]) if trades else 0,
        "average_mae_percent": round(mean([float(t["mae_percent"]) for t in trades if t["mae_percent"] is not None]), 6) if any(t["mae_percent"] is not None for t in trades) else None,
        "average_mfe_percent": round(mean([float(t["mfe_percent"]) for t in trades if t["mfe_percent"] is not None]), 6) if any(t["mfe_percent"] is not None for t in trades) else None,
        "sample_warning": "Small sample: fewer than 30 trades." if len(trades) < 30 else None,
    }


def run_trade_diagnostics(
    rows: Sequence[dict[str, Any] | Bar],
    trades: Sequence[dict[str, Any]],
) -> dict[str, Any]:
    """Attribute completed trades to lagged regimes and summarize trade outcomes."""
    bars = normalize_bars(rows)
    regimes = classify_market_regimes(bars)
    index_by_time = {bar.open_time: i for i, bar in enumerate(bars)}
    enriched: list[dict[str, Any]] = []

    for raw in trades:
        trade = dict(raw)
        entry_time = int(trade["entry_time"])
        exit_time = int(trade["exit_time"])
        if entry_time not in index_by_time or exit_time not in index_by_time:
            raise ValueError("Trade timestamps must match supplied OHLCV candle open times")
        entry_index = index_by_time[entry_time]
        exit_index = index_by_time[exit_time]
        if exit_index < entry_index:
            raise ValueError("Trade exit cannot precede entry")
        decision_index = max(0, entry_index - 1)
        # The exit candle is excluded because an open/intrabar exit timestamp
        # does not reveal the later high/low ordering within that candle.
        # End-of-test exits occur at the final close, so that candle is complete.
        excursion_end = exit_index + 1 if trade.get("exit_reason") == "end_of_test" else exit_index
        excursion_bars = bars[entry_index:excursion_end]
        entry_price = float(trade["entry_price"])
        trade["entry_regime"] = regimes[decision_index]["regime"]
        trade["entry_regime_timestamp"] = regimes[decision_index]["open_time"]
        trade["holding_bars"] = exit_index - entry_index + 1
        trade["mae_percent"] = (
            round((min(bar.low for bar in excursion_bars) / entry_price - 1.0) * 100.0, 6)
            if excursion_bars else None
        )
        trade["mfe_percent"] = (
            round((max(bar.high for bar in excursion_bars) / entry_price - 1.0) * 100.0, 6)
            if excursion_bars else None
        )
        enriched.append(trade)

    regime_counts = Counter(row["regime"] for row in regimes)
    regime_distribution = {
        key: {
            "bars": count,
            "percent": round(count / len(regimes) * 100.0, 4),
        }
        for key, count in sorted(regime_counts.items())
    }
    by_regime: dict[str, list[dict[str, Any]]] = defaultdict(list)
    by_exit_reason: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for trade in enriched:
        by_regime[str(trade["entry_regime"])].append(trade)
        by_exit_reason[str(trade.get("exit_reason", "unknown"))].append(trade)

    return {
        "method": "lagged_20_bar_return_and_14_bar_atr_regime_at_pre_entry_close",
        "regime_thresholds": {
            "trend_lookback_bars": REGIME_LOOKBACK,
            "atr_period_bars": ATR_PERIOD,
            "trend_return_threshold_percent": TREND_RETURN_THRESHOLD_PERCENT,
            "high_volatility_atr_percent_threshold": HIGH_VOLATILITY_ATR_PERCENT,
        },
        "overall": _trade_summary(enriched),
        "regime_bar_distribution": regime_distribution,
        "by_entry_regime": {
            key: _trade_summary(value) for key, value in sorted(by_regime.items())
        },
        "by_exit_reason": {
            key: _trade_summary(value) for key, value in sorted(by_exit_reason.items())
        },
        "trades": enriched,
        "limitations": [
            "Entry regime is the last fully completed candle before the next-open entry; no future candle is used.",
            "Regime thresholds are fixed descriptive labels, not optimized trading filters.",
            "MAE/MFE use only completed candles before the exit candle (except end-of-test exits at the final close); they cannot reconstruct intrabar tick order or exact post-fill paths.",
            "OHLCV-only data cannot model spread, market impact, partial fills, liquidity or latency.",
            "Small trade samples are explicitly flagged and do not establish a reliable edge.",
        ],
        "not_live_trading": True,
    }
