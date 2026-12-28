"""Predeclared parameter-perturbation diagnostics for strategy holdouts.

This module measures whether nearby, fixed parameter choices materially alter
holdout outcomes. It is not an optimizer: every scenario is reported, no best
parameter set is selected, and the same holdout reuse is explicitly marked as
sensitivity analysis rather than independent validation.
"""
from __future__ import annotations

from statistics import median
from typing import Sequence

from .ema_trend_strategy import generate_ema_trend_signals
from .historical_backtest import Bar, run_backtest
from .research_strategies import (
    generate_donchian_breakout_signals,
    generate_rsi_mean_reversion_signals,
    generate_macd_momentum_signals,
    generate_bollinger_breakout_signals,
)


SCENARIOS = {
    "ema_trend": (
        {"fast_period": 15, "medium_period": 40, "slow_period": 180},
        {"fast_period": 20, "medium_period": 50, "slow_period": 200},
        {"fast_period": 25, "medium_period": 60, "slow_period": 240},
    ),
    "donchian_breakout": (
        {"entry_period": 15, "exit_period": 7},
        {"entry_period": 20, "exit_period": 10},
        {"entry_period": 25, "exit_period": 12},
    ),
    "rsi_mean_reversion": (
        {"rsi_period": 14, "entry_rsi": 25.0, "exit_rsi": 50.0, "trend_period": 150},
        {"rsi_period": 14, "entry_rsi": 30.0, "exit_rsi": 55.0, "trend_period": 200},
        {"rsi_period": 14, "entry_rsi": 35.0, "exit_rsi": 60.0, "trend_period": 250},
    ),
    "macd_momentum": (
        {"fast_period": 10, "slow_period": 24, "signal_period": 8, "trend_period": 150},
        {"fast_period": 12, "slow_period": 26, "signal_period": 9, "trend_period": 200},
        {"fast_period": 16, "slow_period": 32, "signal_period": 9, "trend_period": 250},
    ),
    "bollinger_breakout": (
        {"band_period": 15, "stddev_multiplier": 2.0, "trend_period": 150},
        {"band_period": 20, "stddev_multiplier": 2.0, "trend_period": 200},
        {"band_period": 25, "stddev_multiplier": 2.2, "trend_period": 250},
    ),
}

GENERATORS = {
    "ema_trend": generate_ema_trend_signals,
    "donchian_breakout": generate_donchian_breakout_signals,
    "rsi_mean_reversion": generate_rsi_mean_reversion_signals,
    "macd_momentum": generate_macd_momentum_signals,
    "bollinger_breakout": generate_bollinger_breakout_signals,
}


def run_parameter_sensitivity(
    rows: Sequence[dict | Bar],
    split_index: int,
    *,
    initial_cash: float = 10_000.0,
    fee_rate: float = 0.001,
    slippage_bps: float = 5.0,
) -> dict:
    """Evaluate three predeclared nearby parameter profiles per strategy.

    All variants use the exact same chronological holdout candles, costs and
    independent starting capital. Signals are generated with earlier candles
    available for indicator warm-up while strategy position state starts at
    the holdout boundary. Results are descriptive and must not be used to pick
    a winner on this reused holdout.
    """
    if not isinstance(split_index, int) or not 2 <= split_index < len(rows) - 2:
        raise ValueError("split_index must leave at least three bars in each segment")

    output = {}
    for strategy_name, profiles in SCENARIOS.items():
        generator = GENERATORS[strategy_name]
        variants = []
        for index, parameters in enumerate(profiles, start=1):
            signals = generator(rows, start_index=split_index, **parameters)
            holdout_signals = signals[split_index:]
            report = run_backtest(
                rows[split_index:],
                holdout_signals,
                initial_cash=initial_cash,
                fee_rate=fee_rate,
                slippage_bps=slippage_bps,
                _include_out_of_sample=False,
            )
            metrics = report["metrics"]
            variants.append({
                "profile": f"profile_{index}",
                "parameters": dict(parameters),
                "net_return_percent": metrics["net_return_percent"],
                "max_drawdown_percent": metrics["max_drawdown_percent"],
                "trade_count": metrics["trade_count"],
                "profit_factor": metrics["profit_factor"],
            })
        returns = [row["net_return_percent"] for row in variants]
        output[strategy_name] = {
            "variants": variants,
            "variant_count": len(variants),
            "positive_variant_count": sum(value > 0 for value in returns),
            "mean_return_percent": round(sum(returns) / len(returns), 6),
            "median_return_percent": round(median(returns), 6),
            "worst_return_percent": min(returns),
            "best_return_percent": max(returns),
            "mean_max_drawdown_percent": round(
                sum(row["max_drawdown_percent"] for row in variants) / len(variants), 6
            ),
            "total_trades": sum(row["trade_count"] for row in variants),
        }

    def open_time(row):
        return int(row.open_time if isinstance(row, Bar) else row["open_time"])

    return {
        "status": "success",
        "method": "four_strategy_three_predeclared_profiles_same_chronological_holdout",
        "holdout_first_candle_open_time_ms": open_time(rows[split_index]),
        "holdout_last_candle_open_time_ms": open_time(rows[-1]),
        "cost_model": {
            "fee_rate_per_side": float(fee_rate),
            "slippage_basis_points_per_side": float(slippage_bps),
        },
        "strategies": output,
        "limitations": [
            "All profiles reuse the same chronological holdout; this is sensitivity analysis, not independent validation.",
            "No profile is selected or promoted as best; results must not be used to tune against this holdout.",
            "Three profiles are a small, predeclared neighborhood and do not establish robustness across all possible parameters.",
            "Fees and slippage remain estimates; spread, market impact, latency, partial fills, liquidity and taxes are not modeled.",
        ],
        "not_live_trading": True,
    }
