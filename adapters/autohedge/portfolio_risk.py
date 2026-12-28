"""Research-only cross-asset portfolio risk diagnostics.

Inspired by portfolio-risk concepts in Riskfolio-Lib. This deliberately uses
simple, transparent estimators rather than adding an optimiser dependency.
Weights are descriptive simulations, never live allocation instructions.
"""
from __future__ import annotations

import math
from statistics import mean, pstdev


def _curve_returns(curve: list[dict]) -> dict[int, float]:
    points = sorted((int(row["timestamp"]), float(row["equity"])) for row in curve)
    if any(not math.isfinite(value) or value <= 0 for _, value in points):
        raise ValueError("Equity values must be finite and positive")
    if len(points) < 3:
        return {}
    if len({timestamp for timestamp, _ in points}) != len(points):
        raise ValueError("Equity timestamps must be unique")
    return {
        points[index][0]: points[index][1] / points[index - 1][1] - 1.0
        for index in range(1, len(points))
    }


def _drawdown(returns: list[float]) -> float:
    equity = peak = 1.0
    worst = 0.0
    for value in returns:
        equity *= 1.0 + value
        peak = max(peak, equity)
        worst = min(worst, equity / peak - 1.0)
    return abs(worst) * 100.0


def _portfolio_metrics(returns: list[float], periods_per_year: int) -> dict:
    if not returns:
        return {"observations": 0, "net_return_percent": None,
                "annualized_volatility_percent": None, "max_drawdown_percent": None,
                "cvar_95_percent": None}
    equity = math.prod(1.0 + value for value in returns)
    volatility = pstdev(returns) * math.sqrt(float(periods_per_year)) * 100.0
    tail_count = max(1, math.ceil(len(returns) * 0.05))
    worst = sorted(returns)[:tail_count]
    cvar = -mean(worst) * 100.0
    return {
        "observations": len(returns),
        "net_return_percent": round((equity - 1.0) * 100.0, 6),
        "annualized_volatility_percent": round(volatility, 6),
        "max_drawdown_percent": round(_drawdown(returns), 6),
        "cvar_95_percent": round(cvar, 6),
    }


def analyze_portfolio_curves(
    equity_curves: dict[str, list[dict]],
    *,
    max_asset_weight: float = 0.40,
    periods_per_year: int = 365,
) -> dict:
    """Compare equal-weight and capped inverse-volatility weights on common dates."""
    if not 0 < max_asset_weight <= 1:
        raise ValueError("max_asset_weight must be in (0, 1]")
    if not isinstance(periods_per_year, int) or periods_per_year < 1:
        raise ValueError("periods_per_year must be a positive integer")
    assets = sorted(equity_curves)
    result = {
        "status": "insufficient_history",
        "assets": assets,
        "common_observations": 0,
        "equal_weight": None,
        "inverse_volatility_capped": None,
        "weights": None,
        "correlation": {},
        "method": "common-timestamp close-to-close returns; inverse-volatility weights capped per asset",
        "not_live_trading": True,
        "not_an_allocation_recommendation": True,
    }
    if len(assets) < 2:
        result["status"] = "insufficient_assets"
        return result
    series = {asset: _curve_returns(equity_curves[asset]) for asset in assets}
    common = sorted(set.intersection(*(set(series[a]) for a in assets)))
    if len(common) < 3:
        return result
    aligned = {asset: [series[asset][stamp] for stamp in common] for asset in assets}
    vols = {asset: pstdev(aligned[asset]) for asset in assets}
    raw = {asset: (1.0 / vols[asset] if vols[asset] > 1e-12 else 0.0) for asset in assets}
    if not any(raw.values()):
        return result
    total = sum(raw.values())
    weights = {asset: value / total for asset, value in raw.items()}
    # Iterative cap-and-redistribute; fail closed if requested cap is infeasible.
    for _ in range(len(assets) * 4):
        over = [asset for asset in assets if weights[asset] > max_asset_weight + 1e-12]
        if not over:
            break
        excess = sum(weights[a] - max_asset_weight for a in over)
        for asset in over:
            weights[asset] = max_asset_weight
        under = [asset for asset in assets if asset not in over]
        remaining = sum(weights[a] for a in under)
        if not under or remaining <= 0:
            break
        for asset in under:
            weights[asset] += excess * weights[asset] / remaining
    if max(weights.values()) > max_asset_weight + 1e-8 or abs(sum(weights.values()) - 1.0) > 1e-6:
        result["status"] = "infeasible_weight_cap"
        return result
    equal_returns = [mean(aligned[a][i] for a in assets) for i in range(len(common))]
    weighted_returns = [
        sum(weights[a] * aligned[a][i] for a in assets)
        for i in range(len(common))
    ]
    corr = {}
    for left in assets:
        corr[left] = {}
        for right in assets:
            x, y = aligned[left], aligned[right]
            sx, sy = pstdev(x), pstdev(y)
            covariance = mean((x[i] - mean(x)) * (y[i] - mean(y)) for i in range(len(x)))
            corr[left][right] = round(covariance / (sx * sy), 6) if sx > 0 and sy > 0 else None
    result.update({
        "status": "descriptive_only",
        "common_observations": len(common),
        "first_return_timestamp": common[0],
        "last_return_timestamp": common[-1],
        "equal_weight": _portfolio_metrics(equal_returns, periods_per_year),
        "inverse_volatility_capped": _portfolio_metrics(weighted_returns, periods_per_year),
        "weights": {asset: round(weight, 8) for asset, weight in weights.items()},
        "correlation": corr,
        "max_asset_weight": max_asset_weight,
        "periods_per_year_for_volatility": periods_per_year,
        "weight_estimation_window": "same holdout sample; retrospective descriptive estimate only",
        "warning": "Weights are estimated from the evaluated holdout itself and are not out-of-sample portfolio weights. Do not deploy or select allocation from these figures.",
    })
    return result
