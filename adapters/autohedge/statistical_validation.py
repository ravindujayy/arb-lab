"""Research-only trade expectancy inference with dependence-robust uncertainty.

Uses Newey-West/HAC standard errors on sequential trade net P&L. This is a
screening diagnostic, not proof of an exploitable edge: trade samples can be
non-stationary and overlapping, and the backtest cost model is approximate.
"""
from __future__ import annotations

import math
from statistics import mean


MIN_TRADES_FOR_SCREEN = 30


def _normal_two_sided_p(z_score: float) -> float:
    return min(1.0, max(0.0, math.erfc(abs(z_score) / math.sqrt(2.0))))


def run_statistical_validation(
    trades: list[dict],
    *,
    min_trades: int = MIN_TRADES_FOR_SCREEN,
) -> dict:
    """Estimate mean net P&L and 95% HAC confidence interval from trade ledger."""
    values = [float(row["net_pnl"]) for row in trades]
    if any(not math.isfinite(value) for value in values):
        raise ValueError("Trade net P&L values must be finite")
    if min_trades < 2:
        raise ValueError("min_trades must be at least 2")
    n = len(values)
    result = {
        "sample_size": n,
        "minimum_trades_for_screen": min_trades,
        "status": "insufficient_sample",
        "mean_net_pnl": None,
        "hac_standard_error": None,
        "confidence_interval_95": None,
        "p_value_two_sided_approx": None,
        "multiple_testing_q_value": None,
        "positive_expectancy_screen": False,
        "method": "Newey-West HAC variance with Bartlett weights; normal approximation",
        "not_live_trading": True,
    }
    if n < 2:
        return result

    center = mean(values)
    residuals = [value - center for value in values]
    lag = min(n - 1, max(0, int(4 * (n / 100) ** (2 / 9))))
    gamma0 = sum(value * value for value in residuals) / n
    long_run_variance = gamma0
    for offset in range(1, lag + 1):
        covariance = sum(
            residuals[index] * residuals[index - offset]
            for index in range(offset, n)
        ) / n
        weight = 1.0 - offset / (lag + 1.0)
        long_run_variance += 2.0 * weight * covariance
    standard_error = math.sqrt(max(long_run_variance, 0.0) / n)
    if standard_error > 0:
        z_score = center / standard_error
        p_value = _normal_two_sided_p(z_score)
    else:
        z_score = 0.0 if center == 0 else math.copysign(math.inf, center)
        p_value = 1.0 if center == 0 else 0.0

    result.update({
        "mean_net_pnl": round(center, 8),
        "hac_lag": lag,
        "hac_standard_error": round(standard_error, 8),
        "confidence_interval_95": [
            round(center - 1.96 * standard_error, 8),
            round(center + 1.96 * standard_error, 8),
        ],
        "p_value_two_sided_approx": round(p_value, 10),
        "status": "screenable" if n >= min_trades else "insufficient_sample",
        "positive_expectancy_screen": bool(
            n >= min_trades and center - 1.96 * standard_error > 0
        ),
        "normal_approximation_z_score": (
            round(z_score, 6) if math.isfinite(z_score) else None
        ),
    })
    return result


def apply_benjamini_hochberg(records: list[dict]) -> None:
    """Attach BH q-values in-place across one declared family of tests."""
    valid = [
        (index, float(record["p_value_two_sided_approx"]))
        for index, record in enumerate(records)
        if record.get("p_value_two_sided_approx") is not None
    ]
    valid.sort(key=lambda item: item[1])
    count = len(valid)
    running = 1.0
    adjusted = {}
    for rank in range(count, 0, -1):
        index, p_value = valid[rank - 1]
        running = min(running, p_value * count / rank)
        adjusted[index] = min(1.0, running)
    for index, record in enumerate(records):
        if record.get("p_value_two_sided_approx") is not None:
            record["multiple_testing_q_value"] = round(adjusted[index], 10)
            record["positive_expectancy_after_multiple_testing"] = bool(
                record.get("positive_expectancy_screen")
                and adjusted[index] < 0.05
            )
        else:
            record["multiple_testing_q_value"] = None
            record["positive_expectancy_after_multiple_testing"] = False
