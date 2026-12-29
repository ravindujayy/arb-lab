"""Normalize Freqtrade backtest exports into Arb Lab's research-only candidate gate.

This module deliberately does not execute strategies or create orders. Freqtrade's
backtesting engine must run in a separate, pinned environment and export JSON.
"""
from __future__ import annotations

from dataclasses import dataclass
from math import isfinite
from typing import Any


class FreqtradeReportError(ValueError):
    pass


def _number(data: dict[str, Any], keys: tuple[str, ...], label: str) -> float:
    for key in keys:
        value = data.get(key)
        if value is not None:
            try:
                result = float(value)
            except (TypeError, ValueError):
                continue
            if isfinite(result):
                return result
    raise FreqtradeReportError(f"Missing finite {label} in Freqtrade strategy summary")


def _integer(data: dict[str, Any], keys: tuple[str, ...], label: str) -> int:
    value = _number(data, keys, label)
    if value < 0 or not value.is_integer():
        raise FreqtradeReportError(f"{label} must be a non-negative integer")
    return int(value)


def _strategy_summary(report: dict[str, Any], strategy_name: str | None) -> tuple[str, dict[str, Any]]:
    strategies = report.get("strategy")
    if not isinstance(strategies, dict) or not strategies:
        raise FreqtradeReportError("Expected Freqtrade JSON with a non-empty 'strategy' object")
    if strategy_name:
        summary = strategies.get(strategy_name)
        if not isinstance(summary, dict):
            raise FreqtradeReportError(f"Strategy {strategy_name!r} not found in report")
        return strategy_name, summary
    candidates = [(name, value) for name, value in strategies.items() if isinstance(value, dict)]
    if len(candidates) != 1:
        raise FreqtradeReportError("Specify strategy_name when the report contains multiple strategies")
    return candidates[0]


@dataclass(frozen=True)
class PromotionChecks:
    out_of_sample: bool
    walk_forward_passed: bool
    cost_stress_passed: bool
    paper_passed: bool


def normalize_freqtrade_report(
    report: dict[str, Any],
    *,
    checks: PromotionChecks,
    strategy_name: str | None = None,
    minimum_trades: int = 100,
    maximum_drawdown_pct: float = 10.0,
    minimum_profit_factor: float = 1.10,
) -> dict[str, Any]:
    """Return comparable metrics and a conservative research promotion decision.

    Freqtrade metrics are accepted only as historical evidence. Promotion checks
    are supplied separately and must be evidenced by Arb Lab's validation process.
    """
    if not isinstance(report, dict):
        raise FreqtradeReportError("Report must be a JSON object")
    if minimum_trades < 1 or not isfinite(maximum_drawdown_pct) or maximum_drawdown_pct <= 0:
        raise FreqtradeReportError("Invalid candidate gate thresholds")
    if not isfinite(minimum_profit_factor) or minimum_profit_factor <= 0:
        raise FreqtradeReportError("minimum_profit_factor must be positive")

    name, summary = _strategy_summary(report, strategy_name)
    trades = _integer(summary, ("total_trades", "totalTrades"), "total_trades")
    wins = _integer(summary, ("wins",), "wins")
    losses = _integer(summary, ("losses",), "losses")
    profit_factor = _number(summary, ("profit_factor", "profitFactor"), "profit_factor")
    drawdown = _number(
        summary,
        ("max_drawdown_account", "max_drawdown", "maxDrawdown"),
        "max_drawdown",
    )
    net_profit = _number(
        summary,
        ("profit_total", "profit_total_pct", "profitTotal"),
        "profit_total",
    )

    # Freqtrade's profit_total is commonly a ratio (e.g. 0.12), while some
    # exports expose percentage fields. Keep source units explicit in the output.
    if "profit_total_pct" in summary and "profit_total" not in summary:
        net_profit_pct = net_profit
    else:
        net_profit_pct = net_profit * 100.0
    if "max_drawdown_account" in summary or "max_drawdown" in summary:
        drawdown_pct = drawdown * 100.0 if abs(drawdown) <= 1.0 else drawdown
    else:
        drawdown_pct = drawdown

    if wins + losses > trades:
        raise FreqtradeReportError("wins + losses cannot exceed total_trades")
    if drawdown_pct < 0:
        raise FreqtradeReportError("max_drawdown must be non-negative")

    checks_passed = all((
        checks.out_of_sample,
        checks.walk_forward_passed,
        checks.cost_stress_passed,
        checks.paper_passed,
    ))
    reasons = []
    if trades < minimum_trades:
        reasons.append("insufficient_trade_count")
    if drawdown_pct > maximum_drawdown_pct:
        reasons.append("drawdown_limit_exceeded")
    if profit_factor < minimum_profit_factor:
        reasons.append("profit_factor_below_threshold")
    if not checks.out_of_sample:
        reasons.append("out_of_sample_not_verified")
    if not checks.walk_forward_passed:
        reasons.append("walk_forward_not_passed")
    if not checks.cost_stress_passed:
        reasons.append("cost_stress_not_passed")
    if not checks.paper_passed:
        reasons.append("paper_validation_not_passed")

    eligible = not reasons
    return {
        "ok": True,
        "mode": "FREQTRADE_REPORT_RESEARCH_ONLY",
        "executionAllowed": False,
        "strategy": name,
        "metrics": {
            "totalTrades": trades,
            "wins": wins,
            "losses": losses,
            "winRatePct": (wins / trades * 100.0) if trades else 0.0,
            "netProfitPct": net_profit_pct,
            "maxDrawdownPct": drawdown_pct,
            "profitFactor": profit_factor,
        },
        "validation": {
            "outOfSample": checks.out_of_sample,
            "walkForwardPassed": checks.walk_forward_passed,
            "costStressPassed": checks.cost_stress_passed,
            "paperPassed": checks.paper_passed,
        },
        "candidateEligibleForHumanReview": eligible,
        "rejectionReasons": reasons,
        "warnings": [
            "This is a report normalizer and conservative research gate, not a Freqtrade runtime.",
            "Freqtrade backtest assumptions may omit realistic slippage, liquidity and intrabar execution effects.",
            "Eligibility means human review only; it does not authorize deployment, order creation or live trading.",
        ],
    }
