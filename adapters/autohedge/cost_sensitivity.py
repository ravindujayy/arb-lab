"""Deterministic cost stress tests for the fixed walk-forward strategy."""
from __future__ import annotations

from .walk_forward import run_walk_forward


COST_SCENARIOS = (
    {"name": "baseline", "fee_rate": 0.001, "slippage_bps": 5.0},
    {"name": "moderate", "fee_rate": 0.001, "slippage_bps": 10.0},
    {"name": "stress", "fee_rate": 0.0015, "slippage_bps": 20.0},
)


def run_cost_sensitivity(
    rows,
    *,
    initial_cash: float = 10_000.0,
    folds: int = 5,
    initial_history_fraction: float = 0.50,
) -> dict:
    """Rerun unchanged signals under higher execution-cost assumptions."""
    results = []
    for scenario in COST_SCENARIOS:
        report = run_walk_forward(
            rows,
            folds=folds,
            initial_history_fraction=initial_history_fraction,
            initial_cash=initial_cash,
            fee_rate=scenario["fee_rate"],
            slippage_bps=scenario["slippage_bps"],
        )
        results.append({
            **scenario,
            "status": report["status"],
            "folds_completed": report["folds_completed"],
            "aggregation": report.get("aggregation"),
            "fold_results": report.get("fold_results", []),
            "reason": report.get("reason"),
        })
    successful = [item for item in results if item["status"] == "success"]
    return {
        "method": "fixed_signals_higher_cost_scenarios",
        "scenarios": results,
        "profitable_scenarios": sum(
            item["aggregation"]["mean_fold_net_return_percent"] > 0
            for item in successful
        ),
        "not_live_trading": True,
        "limitations": [
            "The signal rules and parameters are identical in every scenario; only fee and slippage assumptions change.",
            "Cost scenarios are illustrative stress assumptions, not estimates of any specific exchange account's actual execution costs.",
            "This is not a substitute for spread, market impact, latency, liquidity, or partial-fill modeling.",
        ],
    }
