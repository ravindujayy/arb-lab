from __future__ import annotations

import asyncio
import os
import time
import hmac
from typing import Literal

import ccxt
import numpy as np
import pandas as pd
import riskfolio as rp
from statsmodels.tsa.stattools import coint
from fastapi import Depends, FastAPI, Header, HTTPException
from pydantic import BaseModel, Field, field_validator

app = FastAPI(title="Arb Lab Quant Stack", version="0.1.0")
API_KEY = os.getenv("QUANT_STACK_API_KEY", "").strip()
ALLOWED_EXCHANGES = {"binance", "bybit", "okx", "kraken"}
TIMEFRAME_MS = {
    "1m": 60_000, "3m": 180_000, "5m": 300_000, "15m": 900_000,
    "30m": 1_800_000, "1h": 3_600_000, "2h": 7_200_000,
    "4h": 14_400_000, "1d": 86_400_000,
}


async def authorize(authorization: str | None = Header(default=None)) -> None:
    if not API_KEY:
        raise HTTPException(status_code=503, detail="Quant stack adapter is locked until QUANT_STACK_API_KEY is configured")
    if authorization is None or not hmac.compare_digest(authorization, f"Bearer {API_KEY}"):
        raise HTTPException(status_code=401, detail="Invalid quant-stack adapter credentials")


class MarketSnapshotRequest(BaseModel):
    exchange: str = "binance"
    symbol: str = Field(min_length=3, max_length=30)
    timeframe: str = "1h"
    limit: int = Field(default=500, ge=50, le=2000)

    @field_validator("exchange")
    @classmethod
    def validate_exchange(cls, value: str) -> str:
        value = value.lower().strip()
        if value not in ALLOWED_EXCHANGES:
            raise ValueError("Exchange is not in the public-market-data allowlist")
        return value

    @field_validator("timeframe")
    @classmethod
    def validate_timeframe(cls, value: str) -> str:
        if value not in TIMEFRAME_MS:
            raise ValueError("Unsupported timeframe")
        return value


class PortfolioOptimizeRequest(BaseModel):
    returns: dict[str, list[float]] = Field(min_length=2)
    risk_measure: Literal["CVaR"] = "CVaR"
    minimum_observations: int = Field(default=60, ge=30, le=5000)

    @field_validator("returns")
    @classmethod
    def validate_returns(cls, value: dict[str, list[float]]) -> dict[str, list[float]]:
        if len(value) < 2 or len(value) > 30:
            raise ValueError("Provide returns for 2 to 30 assets")
        lengths = {len(series) for series in value.values()}
        if len(lengths) != 1:
            raise ValueError("All asset return series must have the same number of observations")
        if not lengths or next(iter(lengths)) < 30:
            raise ValueError("At least 30 aligned observations are required")
        if next(iter(lengths)) > 5000:
            raise ValueError("At most 5000 aligned observations are allowed")
        for asset, series in value.items():
            if not asset.strip() or not all(np.isfinite(x) for x in series):
                raise ValueError(f"Invalid return observations for {asset!r}")
            if any(x <= -1 for x in series):
                raise ValueError("Simple returns must be greater than -100%")
        return value


class PairsBacktestRequest(BaseModel):
    asset_a: str = Field(min_length=2, max_length=24)
    asset_b: str = Field(min_length=2, max_length=24)
    prices_a: list[float] = Field(min_length=120, max_length=5000)
    prices_b: list[float] = Field(min_length=120, max_length=5000)
    timeframe: Literal["5m", "15m", "30m", "1h", "2h", "4h", "1d"] = "1h"
    lookback: int = Field(default=120, ge=30, le=500)
    entry_z: float = Field(default=2.0, ge=0.5, le=5.0)
    exit_z: float = Field(default=0.25, ge=0.0, le=1.5)
    stop_z: float = Field(default=4.0, ge=2.0, le=8.0)
    fee_bps: float = Field(default=5.0, ge=0.0, le=100.0)
    slippage_bps: float = Field(default=3.0, ge=0.0, le=100.0)
    borrow_bps_per_day: float = Field(default=2.0, ge=0.0, le=500.0)
    pair_universe_size: int = Field(default=1, ge=1, le=1000)

    @field_validator("asset_a", "asset_b")
    @classmethod
    def validate_asset(cls, value: str) -> str:
        value = value.strip().upper()
        if not value.replace("/", "").replace("-", "").isalnum():
            raise ValueError("Asset identifiers may contain only letters, digits, slash or hyphen")
        return value

    @field_validator("prices_a", "prices_b")
    @classmethod
    def validate_prices(cls, value: list[float]) -> list[float]:
        if not all(np.isfinite(price) and price > 0 for price in value):
            raise ValueError("Price series must contain only finite positive values")
        return value

    @field_validator("exit_z")
    @classmethod
    def validate_exit_z(cls, value: float, info):
        entry = info.data.get("entry_z", 2.0)
        if value >= entry:
            raise ValueError("exit_z must be lower than entry_z")
        return value

    @field_validator("stop_z")
    @classmethod
    def validate_stop_z(cls, value: float, info):
        entry = info.data.get("entry_z", 2.0)
        if value <= entry:
            raise ValueError("stop_z must be higher than entry_z")
        return value


def _cointegration_pvalue(log_price_a: np.ndarray, log_price_b: np.ndarray) -> float:
    """Engle-Granger residual-based cointegration p-value on prior observations only."""
    if len(log_price_a) != len(log_price_b) or len(log_price_a) < 30:
        return float("nan")
    if not np.isfinite(log_price_a).all() or not np.isfinite(log_price_b).all():
        return float("nan")
    try:
        _, pvalue, _ = coint(log_price_a, log_price_b, trend="c", autolag="aic")
    except (ValueError, np.linalg.LinAlgError):
        return float("nan")
    return float(pvalue) if np.isfinite(pvalue) else float("nan")


def _compound_trade_return(previous_return: float, period_return: float) -> float:
    """Compound sequential net returns for one continuously open trade."""
    return (1.0 + previous_return) * (1.0 + period_return) - 1.0


def _spread_half_life(residuals: np.ndarray) -> float:
    """Estimate AR(1) mean-reversion half-life in bars from a trailing residual window."""
    values = np.asarray(residuals, dtype=float)
    if len(values) < 20 or not np.isfinite(values).all():
        return float("nan")
    centered = values - float(np.mean(values))
    lagged = centered[:-1]
    changes = np.diff(centered)
    denominator = float(np.dot(lagged, lagged))
    if denominator <= 1e-12:
        return float("nan")
    slope = float(np.dot(lagged, changes) / denominator)
    phi = 1.0 + slope
    # Standard positive AR(1) half-life is undefined for non-mean-reverting
    # or oscillatory estimates; report those windows as unavailable.
    if not np.isfinite(phi) or not 0.0 < phi < 1.0:
        return float("nan")
    half_life = -np.log(2.0) / np.log(phi)
    return float(half_life) if np.isfinite(half_life) else float("nan")


def _regime_stability_diagnostics(log_price_a: np.ndarray, log_price_b: np.ndarray) -> tuple[float, float, int]:
    """Describe hedge-ratio and spread half-life variation across 3 trailing sub-regimes."""
    if len(log_price_a) != len(log_price_b) or len(log_price_a) < 90:
        return float("nan"), float("nan"), 0
    beta_values = []
    half_lives = []
    edges = np.linspace(0, len(log_price_a), 4, dtype=int)
    for start, end in zip(edges[:-1], edges[1:]):
        segment_a = log_price_a[start:end]
        segment_b = log_price_b[start:end]
        if len(segment_a) < 30:
            continue
        design = np.column_stack((np.ones(len(segment_b)), segment_b))
        alpha, beta = np.linalg.lstsq(design, segment_a, rcond=None)[0]
        if not np.isfinite(beta) or beta <= 0:
            continue
        residuals = segment_a - (alpha + beta * segment_b)
        half_life = _spread_half_life(residuals)
        beta_values.append(float(beta))
        if np.isfinite(half_life):
            half_lives.append(float(half_life))
    if len(beta_values) < 2:
        return float("nan"), float("nan"), len(beta_values)
    beta_mean = float(np.mean(beta_values))
    beta_cv = float(np.std(beta_values, ddof=1) / abs(beta_mean)) if abs(beta_mean) > 1e-12 else float("nan")
    half_life_cv = float("nan")
    if len(half_lives) >= 2 and float(np.mean(half_lives)) > 1e-12:
        half_life_cv = float(np.std(half_lives, ddof=1) / np.mean(half_lives))
    return beta_cv, half_life_cv, len(beta_values)


def _market_condition_diagnostics(log_price_reference: np.ndarray, periods_per_year: float) -> tuple[float, float]:
    """Measure trailing reference-asset realized volatility and signed trend strength."""
    values = np.asarray(log_price_reference, dtype=float)
    if len(values) < 30 or not np.isfinite(values).all() or periods_per_year <= 0:
        return float("nan"), float("nan")
    returns = np.diff(values)
    if len(returns) < 2:
        return float("nan"), float("nan")
    sigma = float(np.std(returns, ddof=1))
    if not np.isfinite(sigma) or sigma <= 1e-12:
        return float("nan"), float("nan")
    annualized_volatility = sigma * np.sqrt(periods_per_year)
    # Standardized cumulative log return: signed, dimensionless trend proxy.
    trend_score = float(np.sum(returns) / (sigma * np.sqrt(len(returns))))
    return float(annualized_volatility), trend_score


def _run_pairs_backtest(req: PairsBacktestRequest) -> dict:
    if req.asset_a == req.asset_b:
        raise ValueError("Pair assets must be different")
    if len(req.prices_a) != len(req.prices_b):
        raise ValueError("Pair price series must be aligned and have equal lengths")
    if len(req.prices_a) < max(120, req.lookback + 20):
        raise ValueError("More observations are required for warm-up and out-of-sample evaluation")

    a = np.log(np.asarray(req.prices_a, dtype=float))
    b = np.log(np.asarray(req.prices_b, dtype=float))
    if not np.isfinite(a).all() or not np.isfinite(b).all():
        raise ValueError("Log-price series contains invalid values")

    interval_hours = TIMEFRAME_MS[req.timeframe] / 3_600_000
    periods_per_year = 365.0 * 24.0 / interval_hours
    fee_rate = (req.fee_bps + req.slippage_bps) / 10_000.0
    borrow_daily = req.borrow_bps_per_day / 10_000.0
    position = 0
    previous_hedge_weight = 0.5
    equity = 1.0
    peak = 1.0
    max_drawdown = 0.0
    equity_curve = []
    period_returns = []
    volatility_bucket_labels = []
    trend_direction_labels = []
    completed_trades = []
    active_trade_return = 0.0
    trade_count = 0
    wins = 0
    total_cost = 0.0
    total_gross = 0.0
    exposure_periods = 0
    beta_samples = []
    cointegration_pvalues = []
    spread_half_lives = []
    regime_beta_cvs = []
    regime_half_life_cvs = []
    regime_diagnostic_windows = 0
    reference_annualized_volatilities = []
    reference_trend_scores = []
    cointegration_qualified_bars = 0
    cointegration_rejected_bars = 0
    # Bonferroni adjustment across the caller-declared candidate-pair universe.
    cointegration_familywise_alpha = 0.05
    cointegration_threshold = cointegration_familywise_alpha / req.pair_universe_size

    for i in range(req.lookback, len(a) - 1):
        # Fit hedge ratio using bars strictly before the decision bar.
        hist_a = a[i - req.lookback:i]
        hist_b = b[i - req.lookback:i]
        # Market-condition proxies are computed strictly from the trailing reference series.
        reference_volatility, reference_trend_score = _market_condition_diagnostics(hist_b, periods_per_year)
        # Assign low/medium/high buckets using only volatility observations from earlier decision windows.
        prior_volatility_values = np.asarray(reference_annualized_volatilities, dtype=float)
        prior_volatility_values = prior_volatility_values[np.isfinite(prior_volatility_values)]
        if np.isfinite(reference_volatility) and len(prior_volatility_values) >= 30:
            lower_cut = float(np.quantile(prior_volatility_values, 1.0 / 3.0))
            upper_cut = float(np.quantile(prior_volatility_values, 2.0 / 3.0))
            volatility_bucket = "low" if reference_volatility <= lower_cut else ("high" if reference_volatility >= upper_cut else "medium")
        else:
            volatility_bucket = "medium"  # deterministic warm-up/fallback bucket
        volatility_bucket_labels.append(volatility_bucket)
        reference_annualized_volatilities.append(reference_volatility)
        reference_trend_scores.append(reference_trend_score)
        # Trend direction is descriptive, assigned from the prior-only trailing reference score.
        trend_direction_labels.append("positive" if reference_trend_score > 0 else "negative" if reference_trend_score < 0 else "neutralOrUnavailable")
        # Regime diagnostics partition only this pre-decision trailing window.
        beta_cv, half_life_cv, regime_segments = _regime_stability_diagnostics(hist_a, hist_b)
        if regime_segments >= 2:
            regime_diagnostic_windows += 1
        regime_beta_cvs.append(beta_cv)
        regime_half_life_cvs.append(half_life_cv)
        # The Engle-Granger test uses only the trailing window available before this decision bar.
        cointegration_pvalue = _cointegration_pvalue(hist_a, hist_b)
        cointegration_pvalues.append(cointegration_pvalue)
        cointegration_ok = np.isfinite(cointegration_pvalue) and cointegration_pvalue < cointegration_threshold
        if cointegration_ok:
            cointegration_qualified_bars += 1
        else:
            cointegration_rejected_bars += 1

        design = np.column_stack((np.ones(req.lookback), hist_b))
        alpha, beta = np.linalg.lstsq(design, hist_a, rcond=None)[0]
        if not np.isfinite(beta) or beta <= 0:
            desired_position = 0
            z_score = 0.0
            hedge_weight = 0.5
            spread_half_lives.append(float("nan"))
        else:
            residuals = hist_a - (alpha + beta * hist_b)
            spread_half_lives.append(_spread_half_life(residuals))
            spread_std = float(np.std(residuals, ddof=1))
            current_spread = float(a[i] - (alpha + beta * b[i]))
            if not np.isfinite(spread_std) or spread_std <= 1e-10:
                desired_position = 0
                z_score = 0.0
            else:
                z_score = (current_spread - float(np.mean(residuals))) / spread_std
                desired_position = position if cointegration_ok else 0
                if position == 0 and cointegration_ok:
                    if z_score <= -req.entry_z:
                        desired_position = 1
                    elif z_score >= req.entry_z:
                        desired_position = -1
                elif abs(z_score) <= req.exit_z:
                    desired_position = 0
                elif (position == 1 and z_score <= -req.stop_z) or (position == -1 and z_score >= req.stop_z):
                    desired_position = 0
            hedge_weight = 1.0 / (1.0 + abs(float(beta)))
            beta_samples.append(float(beta))

        short_weight = 1.0 - hedge_weight
        # Charge turnover on both legs, including rebalancing when the rolling
        # hedge ratio changes while the pair remains open. Position flips and
        # exits are naturally captured by the change in signed leg weights.
        previous_short_weight = 1.0 - previous_hedge_weight
        turnover_fraction = (
            abs(desired_position * hedge_weight - position * previous_hedge_weight)
            + abs(-desired_position * short_weight + position * previous_short_weight)
        )
        turnover_cost = turnover_fraction * fee_rate
        short_leg_weight = short_weight if desired_position > 0 else hedge_weight
        borrow_cost = (short_leg_weight * borrow_daily * interval_hours / 24.0) if desired_position != 0 else 0.0
        next_return_a = float(np.expm1(a[i + 1] - a[i]))
        next_return_b = float(np.expm1(b[i + 1] - b[i]))
        gross = desired_position * (
            hedge_weight * next_return_a - short_weight * next_return_b
        )
        net = gross - turnover_cost - borrow_cost

        if position == 0 and desired_position != 0:
            trade_count += 1
            active_trade_return = 0.0
        if desired_position != 0:
            active_trade_return = _compound_trade_return(active_trade_return, net)
            exposure_periods += 1
        elif position != 0:
            # Include the exit transaction cost in the completed trade result.
            active_trade_return = (1.0 + active_trade_return) * (1.0 + net) - 1.0
            completed_trades.append(active_trade_return)
            if active_trade_return > 0:
                wins += 1

        total_gross += gross
        total_cost += turnover_cost + borrow_cost
        period_returns.append(net)
        equity *= max(0.0, 1.0 + net)
        peak = max(peak, equity)
        drawdown = (peak - equity) / peak if peak > 0 else 1.0
        max_drawdown = max(max_drawdown, drawdown)
        equity_curve.append(equity)
        position = desired_position
        previous_hedge_weight = hedge_weight

    forced_liquidation_at_end = position != 0
    if forced_liquidation_at_end:
        # Close any remaining pair at the final evaluated close so reported
        # net return and drawdown include the final exit transaction cost.
        exit_turnover_fraction = (
            abs(position * previous_hedge_weight)
            + abs(position * (1.0 - previous_hedge_weight))
        )
        exit_cost = exit_turnover_fraction * fee_rate
        total_cost += exit_cost
        equity *= max(0.0, 1.0 - exit_cost)
        active_trade_return = _compound_trade_return(active_trade_return, -exit_cost)
        completed_trades.append(active_trade_return)
        if active_trade_return > 0:
            wins += 1
        period_returns[-1] = (1.0 + period_returns[-1]) * (1.0 - exit_cost) - 1.0
        peak = max(peak, equity)
        drawdown = (peak - equity) / peak if peak > 0 else 1.0
        max_drawdown = max(max_drawdown, drawdown)
        equity_curve[-1] = equity
        position = 0

    returns_array = np.asarray(period_returns, dtype=float)
    trend_direction_metrics = {}
    for trend_name in ("positive", "negative", "neutralOrUnavailable"):
        trend_returns = returns_array[np.asarray(trend_direction_labels) == trend_name]
        if len(trend_returns):
            trend_equity = float(np.prod(1.0 + trend_returns))
            trend_direction_metrics[trend_name] = {
                "bars": int(len(trend_returns)),
                "compoundedNetReturnPct": (trend_equity - 1.0) * 100.0,
                "meanNetReturnPctPerBar": float(np.mean(trend_returns) * 100.0),
                "positiveNetBarsPct": float(np.mean(trend_returns > 0) * 100.0),
            }
        else:
            trend_direction_metrics[trend_name] = {
                "bars": 0, "compoundedNetReturnPct": None,
                "meanNetReturnPctPerBar": None, "positiveNetBarsPct": None,
            }
    for trend_name in ("positive", "negative", "flat"):
        trend_returns = returns_array[np.asarray(trend_direction_labels) == trend_name]
        if len(trend_returns):
            trend_equity = float(np.prod(1.0 + trend_returns))
            trend_direction_metrics[trend_name] = {
                "bars": int(len(trend_returns)),
                "compoundedNetReturnPct": (trend_equity - 1.0) * 100.0,
                "meanNetReturnPctPerBar": float(np.mean(trend_returns) * 100.0),
                "positiveNetBarsPct": float(np.mean(trend_returns > 0) * 100.0),
            }

    volatility_bucket_metrics = {}
    for bucket_name in ("low", "medium", "high"):
        bucket_returns = returns_array[np.asarray(volatility_bucket_labels) == bucket_name]
        if len(bucket_returns):
            bucket_equity = float(np.prod(1.0 + bucket_returns))
            volatility_bucket_metrics[bucket_name] = {
                "bars": int(len(bucket_returns)),
                "compoundedNetReturnPct": (bucket_equity - 1.0) * 100.0,
                "meanNetReturnPctPerBar": float(np.mean(bucket_returns) * 100.0),
                "positiveNetBarsPct": float(np.mean(bucket_returns > 0) * 100.0),
            }
        else:
            volatility_bucket_metrics[bucket_name] = {
                "bars": 0, "compoundedNetReturnPct": None,
                "meanNetReturnPctPerBar": None, "positiveNetBarsPct": None,
            }
    if len(returns_array) < 30:
        raise ValueError("Insufficient out-of-sample bars after warm-up")
    mean_return = float(np.mean(returns_array))
    std_return = float(np.std(returns_array, ddof=1))
    sharpe = (mean_return / std_return * np.sqrt(periods_per_year)) if std_return > 0 else 0.0
    downside = returns_array[returns_array < 0]
    downside_std = float(np.sqrt(np.mean(np.square(downside)))) if len(downside) else 0.0
    sortino = (mean_return / downside_std * np.sqrt(periods_per_year)) if downside_std > 0 else 0.0
    final_equity = equity
    total_net = final_equity - 1.0
    return {
        "ok": True,
        "mode": "BACKTEST_RESEARCH_ONLY",
        "executionAllowed": False,
        "strategy": "rolling_ols_zscore_pairs",
        "pair": [req.asset_a, req.asset_b],
        "timeframe": req.timeframe,
        "barsEvaluated": len(returns_array),
        "parameters": {
            "lookback": req.lookback, "entryZ": req.entry_z,
            "exitZ": req.exit_z, "stopZ": req.stop_z,
            "feeBpsPerLeg": req.fee_bps, "slippageBpsPerLeg": req.slippage_bps,
            "borrowBpsPerDay": req.borrow_bps_per_day,
            "pairUniverseSize": req.pair_universe_size,
        },
        "metrics": {
            "netReturnPct": total_net * 100.0,
            "grossReturnContributionPct": total_gross * 100.0,
            "estimatedCostsPct": total_cost * 100.0,
            "maxDrawdownPct": max_drawdown * 100.0,
            "sharpeAnnualized": float(sharpe),
            "sortinoAnnualized": float(sortino),
            "completedTrades": len(completed_trades),
            "entries": trade_count,
            "openPositionAtEnd": position != 0,
            "forcedLiquidationAtEnd": forced_liquidation_at_end,
            "winRatePct": (wins / len(completed_trades) * 100.0) if completed_trades else 0.0,
            "exposurePct": exposure_periods / len(returns_array) * 100.0,
            "averageHedgeRatio": float(np.mean(beta_samples)) if beta_samples else None,
            "cointegrationFamilywiseAlpha": cointegration_familywise_alpha,
            "cointegrationPValueThreshold": cointegration_threshold,
            "pairUniverseSize": req.pair_universe_size,
            "cointegrationQualifiedBars": cointegration_qualified_bars,
            "cointegrationRejectedBars": cointegration_rejected_bars,
            "averageRollingCointegrationPValue": float(np.nanmean(cointegration_pvalues)) if np.isfinite(cointegration_pvalues).any() else None,
            "validSpreadHalfLifeWindows": int(np.isfinite(spread_half_lives).sum()),
            "invalidSpreadHalfLifeWindows": int((~np.isfinite(spread_half_lives)).sum()),
            "medianSpreadHalfLifeBars": float(np.nanmedian(spread_half_lives)) if np.isfinite(spread_half_lives).any() else None,
            "p90SpreadHalfLifeBars": float(np.nanpercentile(spread_half_lives, 90)) if np.isfinite(spread_half_lives).any() else None,
            "regimeDiagnosticWindows": regime_diagnostic_windows,
            "medianSubwindowHedgeRatioCV": float(np.nanmedian(regime_beta_cvs)) if np.isfinite(regime_beta_cvs).any() else None,
            "medianSubwindowHalfLifeCV": float(np.nanmedian(regime_half_life_cvs)) if np.isfinite(regime_half_life_cvs).any() else None,
            "marketConditionWindows": int(np.isfinite(reference_annualized_volatilities).sum()),
            "medianReferenceAnnualizedVolatility": float(np.nanmedian(reference_annualized_volatilities)) if np.isfinite(reference_annualized_volatilities).any() else None,
            "p90ReferenceAnnualizedVolatility": float(np.nanpercentile(reference_annualized_volatilities, 90)) if np.isfinite(reference_annualized_volatilities).any() else None,
            "medianAbsoluteReferenceTrendScore": float(np.nanmedian(np.abs(reference_trend_scores))) if np.isfinite(reference_trend_scores).any() else None,
            "positiveReferenceTrendWindowsPct": float(np.mean(np.asarray(reference_trend_scores)[np.isfinite(reference_trend_scores)] > 0) * 100.0) if np.isfinite(reference_trend_scores).any() else None,
            "conditionalNetPerformanceByReferenceVolatility": volatility_bucket_metrics,
                    "conditionalNetPerformanceByReferenceTrendDirection": trend_direction_metrics,
            "endingEquityFromOne": final_equity,
        },
        "equityCurve": [float(x) for x in equity_curve[-500:]],
        "warnings": [
            "Rolling hedge ratios and z-scores use only observations available before each decision bar.",
            "A position decided at a candle close is applied to the following candle.",
            "This is a simplified close-to-close model; it does not simulate order-book depth, partial fills, funding changes or exchange outages.",
            "New entries require a trailing-window Engle-Granger cointegration p-value below the Bonferroni-adjusted threshold 0.05 / pairUniverseSize; declare the full candidate-pair universe before selection. The test uses prior bars only.",
            "Bonferroni corrects across the declared pair universe, not repeated overlapping time-window tests. The Engle-Granger filter is not proof of future stability; use pre-registered pair universes and walk-forward validation.",
            "Spread half-life is a trailing-window AR(1) diagnostic only; invalid or non-mean-reverting windows are reported as unavailable. It is not yet an entry gate and does not establish stable future mean reversion.",
            "Regime diagnostics split each prior trailing window into three contiguous subwindows and report hedge-ratio and half-life dispersion. They are descriptive stability checks, not formal regime detection or entry gates.",
            "Any position still open at the final evaluated close is forcibly liquidated and its estimated exit cost is included.",
            "No live orders are created and no profitability is guaranteed.",
        ],
    }


def _fetch_snapshot(req: MarketSnapshotRequest) -> dict:
    exchange_type = getattr(ccxt, req.exchange, None)
    if exchange_type is None:
        raise ValueError("Exchange adapter is unavailable in this CCXT build")
    # Public-only client: no API key, secret, wallet, or private trading capability is configured.
    exchange = exchange_type({"enableRateLimit": True, "timeout": 12_000})
    try:
        exchange.load_markets()
        if req.symbol not in exchange.markets:
            raise ValueError(f"{req.symbol} is not a listed market on {req.exchange}")
        market = exchange.market(req.symbol)
        if market.get("active") is False:
            raise ValueError(f"{req.symbol} is not an active market")
        if not exchange.has.get("fetchOHLCV"):
            raise ValueError(f"{req.exchange} does not expose OHLCV through CCXT")
        rows = exchange.fetch_ohlcv(req.symbol, timeframe=req.timeframe, limit=req.limit)
        now_ms = exchange.milliseconds()
        interval_ms = TIMEFRAME_MS[req.timeframe]
        # Never pass the still-forming candle into downstream research.
        closed = [row for row in rows if int(row[0]) + interval_ms <= now_ms]
        if len(closed) < 30:
            raise ValueError("Insufficient completed candles returned by the exchange")
        closes = [float(row[4]) for row in closed]
        if any(not np.isfinite(price) or price <= 0 for price in closes):
            raise ValueError("Exchange returned invalid close prices")
        returns = (pd.Series(closes).pct_change().dropna()).tolist()
        return {
            "ok": True,
            "mode": "PUBLIC_DATA_ONLY",
            "executionAllowed": False,
            "exchange": req.exchange,
            "symbol": req.symbol,
            "timeframe": req.timeframe,
            "candleCount": len(closed),
            "lastCandleAt": pd.to_datetime(closed[-1][0], unit="ms", utc=True).isoformat(),
            "observedAt": pd.Timestamp.now(tz="UTC").isoformat(),
            "closes": closes,
            "returns": returns,
            "market": {
                "base": market.get("base"),
                "quote": market.get("quote"),
                "spot": market.get("spot"),
                "contract": market.get("contract"),
            },
            "warnings": ["Public market data only; no order-book execution simulation or profitability claim."],
        }
    finally:
        close = getattr(exchange, "close", None)
        if callable(close):
            try:
                close()
            except Exception:
                pass


def _optimize_portfolio(req: PortfolioOptimizeRequest) -> dict:
    frame = pd.DataFrame(req.returns)
    frame = frame.replace([np.inf, -np.inf], np.nan).dropna(how="any")
    if len(frame) < req.minimum_observations:
        raise ValueError(
            f"Only {len(frame)} aligned observations remain; "
            f"{req.minimum_observations} are required"
        )
    if (frame.std(ddof=1) <= 0).any():
        raise ValueError("Each asset must have non-zero return variance")
    portfolio = rp.Portfolio(returns=frame)
    portfolio.assets_stats(method_mu="hist", method_cov="hist")
    weights = portfolio.optimization(
        model="Classic",
        rm=req.risk_measure,
        obj="MinRisk",
        hist=True,
    )
    if weights is None or weights.empty:
        raise ValueError("Riskfolio-Lib did not produce a feasible allocation")
    vector = weights.iloc[:, 0].astype(float)
    if not np.isfinite(vector.to_numpy()).all():
        raise ValueError("Optimizer returned non-finite weights")
    vector = vector.clip(lower=0)
    total = float(vector.sum())
    if total <= 0:
        raise ValueError("Optimizer returned no positive allocation")
    vector = vector / total
    return {
        "ok": True,
        "mode": "RESEARCH_ALLOCATION_ONLY",
        "executionAllowed": False,
        "optimizer": "Riskfolio-Lib",
        "model": "Classic",
        "riskMeasure": req.risk_measure,
        "objective": "MinRisk",
        "observations": len(frame),
        "assets": list(frame.columns),
        "weights": {str(k): float(v) for k, v in vector.items()},
        "warnings": [
            "Weights are a historical CVaR-minimisation research output, not a return forecast.",
            "Apply Arb Lab exposure caps, liquidity checks, costs and drawdown controls before any order sizing.",
        ],
    }


@app.get("/health")
async def health(_: None = Depends(authorize)) -> dict:
    return {
        "ok": True,
        "name": "arb-lab-quant-stack",
        "version": "0.1.0",
        "capabilities": ["ccxt_public_market_data", "riskfolio_cvar_allocation", "pairs_trading_backtest"],
        "executionAllowed": False,
    }


@app.post("/v1/market/snapshot")
async def market_snapshot(req: MarketSnapshotRequest, _: None = Depends(authorize)) -> dict:
    try:
        return await asyncio.to_thread(_fetch_snapshot, req)
    except Exception as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc


@app.post("/v1/portfolio/optimize")
async def portfolio_optimize(req: PortfolioOptimizeRequest, _: None = Depends(authorize)) -> dict:
    try:
        return await asyncio.to_thread(_optimize_portfolio, req)
    except Exception as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc


@app.post("/v1/strategies/pairs-backtest")
async def pairs_backtest(req: PairsBacktestRequest, _: None = Depends(authorize)) -> dict:
    try:
        return await asyncio.to_thread(_run_pairs_backtest, req)
    except Exception as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
