"""Run a reproducible Binance Spot fixed-rule research strategy matrix.

Sequential public-data fetches are intentional to avoid unnecessary API load.
This is research-only and never submits exchange orders.
"""
from __future__ import annotations

import argparse
import json
from datetime import datetime, timezone
from pathlib import Path
from typing import Sequence

from .ema_trend_strategy import generate_ema_trend_signals
from .historical_backtest import BacktestError, fetch_binance_spot_history, run_backtest
from .walk_forward import run_walk_forward
from .cost_sensitivity import run_cost_sensitivity
from .parameter_sensitivity import run_parameter_sensitivity
from .trade_diagnostics import run_trade_diagnostics
from .statistical_validation import run_statistical_validation, apply_benjamini_hochberg
from .portfolio_risk import analyze_portfolio_curves
from .research_strategies import (
    STRATEGIES,
    generate_donchian_breakout_signals,
    generate_rsi_mean_reversion_signals,
    generate_macd_momentum_signals,
    generate_bollinger_breakout_signals,
)


DEFAULT_SYMBOLS = ("BTCUSDT", "ETHUSDT", "BNBUSDT", "SOLUSDT", "XRPUSDT")
DEFAULT_INTERVALS = ("1h", "4h", "1d")


def _buy_and_hold(bars, initial_cash: float, fee_rate: float, slippage_bps: float) -> dict:
    """Cost-adjusted buy-and-hold benchmark for exactly the supplied date range."""
    if len(bars) < 2:
        raise BacktestError("At least two bars are required for a benchmark")
    slip = float(slippage_bps) / 10_000.0
    buy_price = float(bars[0].open) * (1.0 + slip)
    quantity = float(initial_cash) / (buy_price * (1.0 + float(fee_rate)))
    sell_price = float(bars[-1].close) * (1.0 - slip)
    final_equity = quantity * sell_price * (1.0 - float(fee_rate))
    return {
        "initial_equity": round(float(initial_cash), 8),
        "final_equity": round(final_equity, 8),
        "net_return_percent": round((final_equity / float(initial_cash) - 1.0) * 100.0, 6),
        "fee_rate_per_side": float(fee_rate),
        "slippage_basis_points_per_side": float(slippage_bps),
        "first_candle_open_time_ms": int(bars[0].open_time),
        "last_candle_open_time_ms": int(bars[-1].open_time),
    }


def run_matrix(
    symbols: Sequence[str] = DEFAULT_SYMBOLS,
    intervals: Sequence[str] = DEFAULT_INTERVALS,
    *,
    limit: int = 100_000,
    start_time_ms: int = 1514764800000,
    initial_cash: float = 10_000.0,
    fee_rate: float = 0.001,
    slippage_bps: float = 5.0,
) -> dict:
    """Fetch and test every requested pair sequentially; retain failures."""
    normalized_symbols = tuple(dict.fromkeys(str(s).strip().upper() for s in symbols))
    normalized_intervals = tuple(dict.fromkeys(str(i).strip() for i in intervals))
    if not normalized_symbols or not normalized_intervals:
        raise BacktestError("At least one symbol and one interval are required")
    if any(not s.isalnum() or not s.endswith("USDT") for s in normalized_symbols):
        raise BacktestError("Only alphanumeric USDT symbols are supported")
    if not 3 <= int(limit) <= 100_000:
        raise BacktestError("limit must be between 3 and 100000")

    results = []
    validation_family = []
    for symbol in normalized_symbols:
        for interval in normalized_intervals:
            item = {"symbol": symbol, "interval": interval}
            try:
                bars = fetch_binance_spot_history(
                    symbol, interval=interval, start_time_ms=start_time_ms, max_candles=limit
                )
                split = max(2, min(len(bars) - 1, int(len(bars) * 0.70)))
                generators = {
                    "ema_trend": generate_ema_trend_signals,
                    "donchian_breakout": generate_donchian_breakout_signals,
                    "rsi_mean_reversion": generate_rsi_mean_reversion_signals,
                    "macd_momentum": generate_macd_momentum_signals,
                    "bollinger_breakout": generate_bollinger_breakout_signals,
                }
                strategy_comparison = {}
                strategy_reports = {}
                for candidate, generator in generators.items():
                    candidate_signals = (
                        generate_ema_trend_signals(bars)
                        if candidate == "ema_trend"
                        else generator(bars)
                    )
                    holdout_signals = generator(bars, start_index=split)[split:]
                    candidate_report = run_backtest(
                        bars,
                        candidate_signals,
                        out_of_sample_signals=holdout_signals,
                        initial_cash=initial_cash,
                        fee_rate=fee_rate,
                        slippage_bps=slippage_bps,
                    )
                    in_sample_report = run_backtest(
                        bars[:split],
                        candidate_signals[:split],
                        initial_cash=initial_cash,
                        fee_rate=fee_rate,
                        slippage_bps=slippage_bps,
                        _include_out_of_sample=False,
                    )
                    holdout_report = run_backtest(
                        bars[split:],
                        holdout_signals,
                        initial_cash=initial_cash,
                        fee_rate=fee_rate,
                        slippage_bps=slippage_bps,
                        _include_out_of_sample=False,
                    )
                    statistical_validation = run_statistical_validation(holdout_report["trades"])
                    validation_family.append((candidate, item, statistical_validation))
                    trade_diagnostics = {
                        "full_period": run_trade_diagnostics(bars, candidate_report["trades"]),
                        "holdout": run_trade_diagnostics(bars, holdout_report["trades"]),
                    }
                    oos_benchmark = _buy_and_hold(
                        bars[split:], initial_cash, fee_rate, slippage_bps
                    )
                    candidate_walk = run_walk_forward(
                        bars, folds=5, initial_history_fraction=0.50,
                        initial_cash=initial_cash, fee_rate=fee_rate,
                        slippage_bps=slippage_bps, strategy_name=candidate,
                    )
                    candidate_costs = run_cost_sensitivity(
                        bars, folds=5, initial_history_fraction=0.50,
                        initial_cash=initial_cash, strategy_name=candidate,
                    )
                    strategy_comparison[candidate] = {
                        "chronological_holdout": {
                            "metrics": candidate_report["out_of_sample"],
                            "buy_and_hold": oos_benchmark,
                            "first_candle_open_time_ms": bars[split].open_time,
                            "last_candle_open_time_ms": bars[-1].open_time,
                        },
                        "in_sample": {
                            "metrics": in_sample_report["metrics"],
                            "buy_and_hold": _buy_and_hold(
                                bars[:split], initial_cash, fee_rate, slippage_bps
                            ),
                        },
                        "walk_forward": candidate_walk,
                        "cost_sensitivity": candidate_costs,
                        "trade_diagnostics": trade_diagnostics,
                        "statistical_validation": statistical_validation,
                        "holdout_equity_curve": holdout_report["equity_curve"],
                    }
                    strategy_reports[candidate] = candidate_report

                parameter_sensitivity = run_parameter_sensitivity(
                    bars, split, initial_cash=initial_cash,
                    fee_rate=fee_rate, slippage_bps=slippage_bps,
                )
                report = strategy_reports["ema_trend"]
                walk_forward = strategy_comparison["ema_trend"]["walk_forward"]
                cost_sensitivity = strategy_comparison["ema_trend"]["cost_sensitivity"]
                in_sample_report = {"metrics": strategy_comparison["ema_trend"]["in_sample"]["metrics"]}
                oos_benchmark = strategy_comparison["ema_trend"]["chronological_holdout"]["buy_and_hold"]
                item.update({
                    "status": "success",
                    "first_candle_open_time_ms": bars[0].open_time,
                    "last_candle_open_time_ms": bars[-1].open_time,
                    "strategy": "ema20_50_200_rsi14_baseline_v1",
                    "metrics": report["metrics"],
                    "in_sample": {
                        "metrics": in_sample_report["metrics"],
                        "buy_and_hold": _buy_and_hold(
                            bars[:split], initial_cash, fee_rate, slippage_bps
                        ),
                        "first_candle_open_time_ms": bars[0].open_time,
                        "last_candle_open_time_ms": bars[split - 1].open_time,
                    },
                    "out_of_sample": {
                        "metrics": report["out_of_sample"],
                        "buy_and_hold": oos_benchmark,
                        "first_candle_open_time_ms": bars[split].open_time,
                        "last_candle_open_time_ms": bars[-1].open_time,
                    },
                    "walk_forward": walk_forward,
                    "walk_forward_cost_sensitivity": cost_sensitivity,
                    "strategy_comparison": strategy_comparison,
                    "parameter_sensitivity": parameter_sensitivity,
                    "benchmarks": report["benchmarks"],
                    "cost_model": report["cost_model"],
                    "bar_count": len(bars),
                    "split_index": split,
                    "not_live_trading": True,
                })
            except Exception as exc:  # Keep a visible row; never silently drop a failed market.
                item.update({
                    "status": "failed",
                    "error_type": type(exc).__name__,
                    "error": str(exc),
                    "not_live_trading": True,
                })
            results.append(item)

    # Correct for the complete family of strategy × market tests in this report.
    validation_records = [record for _, _, record in validation_family]
    apply_benjamini_hochberg(validation_records)
    for (candidate, market_row, record) in validation_family:
        market_row["strategy_comparison"][candidate]["statistical_validation"] = record

    successes = [r for r in results if r["status"] == "success"]
    portfolio_risk = {}
    for interval in normalized_intervals:
        portfolio_risk[interval] = {}
        interval_rows = [row for row in successes if row["interval"] == interval]
        for candidate in STRATEGIES:
            curves = {
                row["symbol"]: row["strategy_comparison"][candidate]["holdout_equity_curve"]
                for row in interval_rows
                if row["strategy_comparison"][candidate]["holdout_equity_curve"]
            }
            annualization = {"1h": 8760, "4h": 2190, "1d": 365}.get(interval, 365)\n            portfolio_risk[interval][candidate] = analyze_portfolio_curves(\n                curves, periods_per_year=annualization\n            )
    ranked = sorted(
        successes,
        key=lambda r: (
            r["out_of_sample"]["metrics"]["net_return_percent"],
            -r["out_of_sample"]["metrics"]["max_drawdown_percent"],
        ),
        reverse=True,
    )
    return {
        "report_version": 12,
        "generated_at_utc": datetime.now(timezone.utc).isoformat(),
        "data_source": "Binance public Spot klines; completed candles only",
        "strategy": "Fixed-rule EMA trend, Donchian breakout, RSI mean-reversion, MACD momentum and Bollinger breakout research comparison",
        "execution_model": "signal at candle close, next candle open; long-only",
        "configuration": {
            "symbols": list(normalized_symbols),
            "intervals": list(normalized_intervals),
            "maximum_candles_per_market": int(limit),
            "history_start_time_ms": int(start_time_ms),
            "initial_cash_per_market": float(initial_cash),
            "fee_rate_per_side": float(fee_rate),
            "slippage_bps_per_side": float(slippage_bps),
            "in_sample_fraction": 0.70,
            "out_of_sample_fraction": 0.30,
            "walk_forward_folds": 5,
            "walk_forward_initial_history_fraction": 0.50,
            "research_strategies": STRATEGIES,
            "parameter_sensitivity_profiles_per_strategy": 3,
            "research_strategy_count": len(STRATEGIES),
            "statistical_validation": "Newey-West HAC trade expectancy; 95% CI; Benjamini-Hochberg across all strategy-market tests",
            "minimum_trades_for_expectancy_screen": 30,
            "portfolio_risk_analysis": "equal-weight and capped inverse-volatility diagnostics on common holdout timestamps; retrospective only",
            "portfolio_max_asset_weight": 0.40,
            "parameter_sensitivity_is_descriptive_only": True,
            "cost_sensitivity_scenarios": [
                {"name": "baseline", "fee_rate_per_side": 0.001, "slippage_bps_per_side": 5.0},
                {"name": "moderate", "fee_rate_per_side": 0.001, "slippage_bps_per_side": 10.0},
                {"name": "stress", "fee_rate_per_side": 0.0015, "slippage_bps_per_side": 20.0},
            ],
        },
        "summary": {
            "requested_markets": len(results),
            "successful_markets": len(successes),
            "failed_markets": len(results) - len(successes),
            "walk_forward_successful_markets": sum(1 for row in successes if row.get("walk_forward", {}).get("status") == "success"),
            "cost_sensitivity_successful_markets": sum(1 for row in successes if len(row.get("walk_forward_cost_sensitivity", {}).get("scenarios", [])) == 3),
            "ranking_basis": "per-strategy out-of-sample net return, then lower out-of-sample max drawdown; descriptive only",
        },
        "results": results,
        "portfolio_risk_by_interval_strategy": portfolio_risk,
        "oos_ranking": [
            {
                "symbol": r["symbol"],
                "interval": r["interval"],
                "oos_net_return_percent": r["out_of_sample"]["metrics"]["net_return_percent"],
                "oos_max_drawdown_percent": r["out_of_sample"]["metrics"]["max_drawdown_percent"],
                "oos_buy_and_hold_return_percent": r["out_of_sample"]["buy_and_hold"]["net_return_percent"],
                "trade_count": r["out_of_sample"]["metrics"]["trade_count"],
            }
            for r in ranked
        ],
        "oos_ranking_by_strategy": {
            candidate: [
                {
                    "symbol": row["symbol"],
                    "interval": row["interval"],
                    "oos_net_return_percent": row["strategy_comparison"][candidate]["chronological_holdout"]["metrics"]["net_return_percent"],
                    "oos_max_drawdown_percent": row["strategy_comparison"][candidate]["chronological_holdout"]["metrics"]["max_drawdown_percent"],
                    "oos_buy_and_hold_return_percent": row["strategy_comparison"][candidate]["chronological_holdout"]["buy_and_hold"]["net_return_percent"],
                    "trade_count": row["strategy_comparison"][candidate]["chronological_holdout"]["metrics"]["trade_count"],
                }
                for row in sorted(
                    successes,
                    key=lambda row: (
                        row["strategy_comparison"][candidate]["chronological_holdout"]["metrics"]["net_return_percent"],
                        -row["strategy_comparison"][candidate]["chronological_holdout"]["metrics"]["max_drawdown_percent"],
                    ),
                    reverse=True,
                )
            ]
            for candidate in STRATEGIES
        },
        "limitations": [
            "These are fixed research candidates, not optimized or proven profitable strategies.",
            "All candidates receive matching 70/30 chronological holdouts, period-matched buy-and-hold benchmarks, and independent starting capital.",
            "Rolling walk-forward folds are independent portfolios with equal-weight descriptive fold statistics, not a compounded account curve.",
            "A chronological holdout or rolling walk-forward result is not proof of future performance.",
            "Parameter sensitivity profiles reuse the same holdout and are descriptive only; they are not independent validation or a basis for selecting parameters.",
            "Trade expectancy intervals use Newey-West HAC standard errors with a normal approximation; fewer than 30 trades is insufficient for the screening flag.",
            "Benjamini-Hochberg q-values adjust the family of strategy × market tests in this report; they do not cure non-stationarity, regime shifts, selection bias or approximate execution costs.",
            "Fees and slippage are estimates; spread, market impact, latency, partial fills, liquidity, and taxes are not modeled.",
            "Each symbol and interval is a separate hypothetical portfolio with its own initial cash.",
            "Failed markets remain in the report and must not be interpreted as zero-return markets.",
            "No exchange orders, wallet access, private keys, or live execution are used.",
        ],
        "not_live_trading": True,
    }


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--symbols", default=",".join(DEFAULT_SYMBOLS))
    parser.add_argument("--intervals", default=",".join(DEFAULT_INTERVALS))
    parser.add_argument("--limit", type=int, default=100000, help="maximum candles per market")
    parser.add_argument("--start-date", default="2018-01-01", help="UTC history start date (YYYY-MM-DD)")
    parser.add_argument("--output", type=Path, default=Path("data/backtest-matrix.json"))
    args = parser.parse_args(argv)
    start_dt = datetime.strptime(args.start_date, "%Y-%m-%d").replace(tzinfo=timezone.utc)
    report = run_matrix(
        [x for x in args.symbols.split(",") if x.strip()],
        [x for x in args.intervals.split(",") if x.strip()],
        limit=args.limit,
        start_time_ms=int(start_dt.timestamp() * 1000),
    )
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(report, indent=2, allow_nan=False) + "\n", encoding="utf-8")
    print(json.dumps(report["summary"], indent=2))
    print(f"Full report: {args.output}")
    return 0 if report["summary"]["successful_markets"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
