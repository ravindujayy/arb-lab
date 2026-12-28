"""Rolling-origin, fixed-parameter walk-forward evaluation for Spot strategies.

Each test window uses only candles available up to that window's end, carries
indicator warm-up from earlier candles, and resets portfolio/strategy position
state at the window boundary. No parameter fitting or live execution occurs.
"""
from __future__ import annotations

from statistics import mean, median
from typing import Sequence

from .ema_trend_strategy import generate_ema_trend_signals
from .historical_backtest import BacktestError, Bar, normalize_bars, run_backtest


def _buy_and_hold(bars: Sequence[Bar], initial_cash: float, fee_rate: float,
                  slippage_bps: float) -> dict:
    slip = float(slippage_bps) / 10_000.0
    buy_price = bars[0].open * (1.0 + slip)
    quantity = initial_cash / (buy_price * (1.0 + fee_rate))
    sell_price = bars[-1].close * (1.0 - slip)
    final_equity = quantity * sell_price * (1.0 - fee_rate)
    return {
        "initial_equity": round(initial_cash, 8),
        "final_equity": round(final_equity, 8),
        "net_return_percent": round((final_equity / initial_cash - 1.0) * 100.0, 6),
        "first_candle_open_time_ms": bars[0].open_time,
        "last_candle_open_time_ms": bars[-1].open_time,
    }


def run_walk_forward(
    rows: Sequence[dict | Bar],
    *,
    folds: int = 5,
    initial_history_fraction: float = 0.50,
    initial_cash: float = 10_000.0,
    fee_rate: float = 0.001,
    slippage_bps: float = 5.0,
) -> dict:
    """Evaluate consecutive independent test windows with expanding warm-up.

    The first test window starts after both the configured history fraction
    and the 200-candle EMA warm-up. Subsequent windows are contiguous and
    equal-sized (the final window receives any remainder).
    """
    bars = normalize_bars(rows)
    if not isinstance(folds, int) or not 2 <= folds <= 20:
        raise BacktestError("folds must be an integer between 2 and 20")
    if not 0.20 <= float(initial_history_fraction) < 0.90:
        raise BacktestError("initial_history_fraction must be between 0.20 and 0.90")
    if initial_cash <= 0 or fee_rate < 0 or slippage_bps < 0:
        raise BacktestError("Invalid capital or cost assumptions")

    first_test = max(200, int(len(bars) * float(initial_history_fraction)))
    remaining = len(bars) - first_test
    if remaining < folds * 3:
        return {
            "status": "insufficient_history",
            "reason": (
                f"Need at least {folds * 3} candles after the {first_test}-candle "
                f"warm-up boundary; only {remaining} are available."
            ),
            "folds_requested": folds,
            "folds_completed": 0,
            "not_live_trading": True,
        }

    results = []
    for fold_index in range(folds):
        start = first_test + (remaining * fold_index // folds)
        end = first_test + (remaining * (fold_index + 1) // folds)
        window_bars = bars[start:end]
        # Compute indicators only through this fold's end; no later candles
        # can enter the signal-generation input.
        all_signals = generate_ema_trend_signals(
            bars[:end], start_index=start
        )
        window_signals = all_signals[start:end]
        report = run_backtest(
            window_bars,
            window_signals,
            initial_cash=initial_cash,
            fee_rate=fee_rate,
            slippage_bps=slippage_bps,
            _include_out_of_sample=False,
        )
        results.append({
            "fold": fold_index + 1,
            "status": "success",
            "warmup_candles": start,
            "bar_count": len(window_bars),
            "first_candle_open_time_ms": window_bars[0].open_time,
            "last_candle_open_time_ms": window_bars[-1].open_time,
            "metrics": report["metrics"],
            "buy_and_hold": _buy_and_hold(
                window_bars, initial_cash, fee_rate, slippage_bps
            ),
        })

    metrics = [item["metrics"] for item in results]
    benchmark_returns = [item["buy_and_hold"]["net_return_percent"] for item in results]
    returns = [item["net_return_percent"] for item in metrics]
    trade_count = sum(item["trade_count"] for item in metrics)
    winning_trades = sum(item["winning_trades"] for item in metrics)
    profit_factors = [
        item["profit_factor"] for item in metrics
        if isinstance(item["profit_factor"], (int, float))
    ]
    return {
        "status": "success",
        "method": "expanding_history_rolling_origin_fixed_parameters",
        "folds_requested": folds,
        "folds_completed": len(results),
        "initial_history_fraction": float(initial_history_fraction),
        "initial_warmup_candles": first_test,
        "aggregation": {
            "mean_fold_net_return_percent": round(mean(returns), 6),
            "median_fold_net_return_percent": round(median(returns), 6),
            "profitable_folds": sum(value > 0 for value in returns),
            "mean_fold_buy_and_hold_return_percent": round(mean(benchmark_returns), 6),
            "total_trades": trade_count,
            "trade_weighted_win_rate_percent": round(
                winning_trades / trade_count * 100.0, 4
            ) if trade_count else 0.0,
            "mean_finite_fold_profit_factor": round(mean(profit_factors), 6)
            if profit_factors else None,
            "max_fold_drawdown_percent": round(
                max(item["max_drawdown_percent"] for item in metrics), 6
            ),
        },
        "fold_results": results,
        "limitations": [
            "Strategy parameters remain fixed; this is rolling evaluation, not parameter optimization.",
            "Each fold starts with independent capital and a flat position; returns are equally weighted descriptive fold statistics, not a compounded account curve.",
            "Each fold's indicators use only candles available through that fold's end, with prior candles used for warm-up.",
            "Fees and slippage are estimates; spread, market impact, latency, partial fills, liquidity, and taxes are not modeled.",
            "Historical walk-forward performance does not establish future profitability.",
        ],
        "not_live_trading": True,
    }
