"""Normalize Howtrader CTA BacktestingEngine statistics for Arb Lab research.

Consumes the dictionary returned by BacktestingEngine.calculate_statistics().
It never runs Howtrader, connects to an exchange, or creates orders.
"""
from __future__ import annotations

from math import isfinite
from typing import Any


class HowtraderReportError(ValueError):
    pass


def _finite_number(stats: dict[str, Any], key: str) -> float:
    if key not in stats:
        raise HowtraderReportError(f"Missing required Howtrader statistic: {key}")
    try:
        value = float(stats[key])
    except (TypeError, ValueError):
        raise HowtraderReportError(f"Invalid numeric Howtrader statistic: {key}") from None
    if not isfinite(value):
        raise HowtraderReportError(f"Non-finite Howtrader statistic: {key}")
    return value


def _nonnegative_int(stats: dict[str, Any], key: str) -> int:
    value = _finite_number(stats, key)
    if value < 0 or not value.is_integer():
        raise HowtraderReportError(f"{key} must be a non-negative integer")
    return int(value)


def normalize_howtrader_statistics(
    stats: dict[str, Any],
    *,
    out_of_sample_verified: bool = False,
    walk_forward_passed: bool = False,
    adverse_cost_stress_passed: bool = False,
    paper_validation_passed: bool = False,
    minimum_trades: int = 100,
    maximum_drawdown_pct: float = 10.0,
    minimum_sharpe: float = 0.75,
) -> dict[str, Any]:
    """Normalize native Howtrader stats; eligibility means human review only."""
    if not isinstance(stats, dict) or not stats:
        raise HowtraderReportError("Expected non-empty Howtrader statistics dictionary")
    if minimum_trades < 1 or not isfinite(maximum_drawdown_pct) or maximum_drawdown_pct <= 0:
        raise HowtraderReportError("Invalid candidate gate thresholds")
    if not isfinite(minimum_sharpe):
        raise HowtraderReportError("minimum_sharpe must be finite")

    total_trades = _nonnegative_int(stats, "total_trade_count")
    total_days = _nonnegative_int(stats, "total_days")
    total_return_pct = _finite_number(stats, "total_return")
    max_dd_pct_raw = _finite_number(stats, "max_ddpercent")
    sharpe = _finite_number(stats, "sharpe_ratio")
    annual_return_pct = _finite_number(stats, "annual_return")
    total_net_pnl = _finite_number(stats, "total_net_pnl")
    total_commission = _finite_number(stats, "total_commission")
    total_slippage = _finite_number(stats, "total_slippage")
    total_turnover = _finite_number(stats, "total_turnover")
    end_balance = _finite_number(stats, "end_balance")
    capital = _finite_number(stats, "capital")

    # Howtrader reports max_ddpercent as a negative percentage (e.g. -8.2).
    drawdown_pct = abs(max_dd_pct_raw)
    if capital <= 0 or end_balance < 0:
        raise HowtraderReportError("capital must be positive and end_balance non-negative")
    if min(total_commission, total_slippage, total_turnover) < 0:
        raise HowtraderReportError("Costs and turnover must be non-negative")

    validation = {
        "outOfSampleVerified": bool(out_of_sample_verified),
        "walkForwardPassed": bool(walk_forward_passed),
        "adverseCostStressPassed": bool(adverse_cost_stress_passed),
        "paperValidationPassed": bool(paper_validation_passed),
    }
    reasons = []
    if total_trades < minimum_trades:
        reasons.append("insufficient_trade_count")
    if drawdown_pct > maximum_drawdown_pct:
        reasons.append("drawdown_limit_exceeded")
    if sharpe < minimum_sharpe:
        reasons.append("sharpe_below_threshold")
    if total_days < 30:
        reasons.append("insufficient_backtest_duration")
    if not validation["outOfSampleVerified"]:
        reasons.append("out_of_sample_not_verified")
    if not validation["walkForwardPassed"]:
        reasons.append("walk_forward_not_passed")
    if not validation["adverseCostStressPassed"]:
        reasons.append("adverse_cost_stress_not_passed")
    if not validation["paperValidationPassed"]:
        reasons.append("paper_validation_not_passed")

    return {
        "ok": True,
        "mode": "HOWTRADER_STATISTICS_RESEARCH_ONLY",
        "executionAllowed": False,
        "metrics": {
            "totalTrades": total_trades,
            "totalDays": total_days,
            "netReturnPct": total_return_pct,
            "annualReturnPct": annual_return_pct,
            "maxDrawdownPct": drawdown_pct,
            "sharpeRatio": sharpe,
            "totalNetPnl": total_net_pnl,
            "totalCommission": total_commission,
            "totalSlippage": total_slippage,
            "totalTurnover": total_turnover,
            "capital": capital,
            "endBalance": end_balance,
        },
        "validation": validation,
        "candidateEligibleForHumanReview": not reasons,
        "rejectionReasons": reasons,
        "warnings": [
            "This adapter normalizes Howtrader's native statistics; it does not run the Howtrader engine.",
            "Howtrader's native CTA statistics do not provide a profit-factor metric; do not infer one.",
            "Confirm rate, slippage, contract size, price tick, market type, timezone and data range in the source run.",
            "Howtrader's backtesting and live CTA capabilities are deliberately not connected to Arb Lab order execution.",
            "Eligibility is for human review only and never authorizes order creation or live trading.",
        ],
    }
