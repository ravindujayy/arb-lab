from fastapi.testclient import TestClient

import app as quant_app


quant_app.API_KEY = "test-key"
client = TestClient(quant_app.app, headers={"Authorization": "Bearer test-key"})


def test_health_is_research_only():
    response = client.get("/health")
    assert response.status_code == 200
    payload = response.json()
    assert payload["ok"] is True
    assert payload["executionAllowed"] is False


def test_market_snapshot_forwards_public_data(monkeypatch):
    monkeypatch.setattr(
        quant_app,
        "_fetch_snapshot",
        lambda req: {
            "ok": True,
            "mode": "PUBLIC_DATA_ONLY",
            "executionAllowed": False,
            "symbol": req.symbol,
            "candleCount": 60,
        },
    )
    response = client.post(
        "/v1/market/snapshot",
        json={"exchange": "binance", "symbol": "BTC/USDT", "timeframe": "1h", "limit": 100},
    )
    assert response.status_code == 200
    assert response.json()["symbol"] == "BTC/USDT"
    assert response.json()["executionAllowed"] is False


def test_market_snapshot_rejects_unapproved_exchange():
    response = client.post(
        "/v1/market/snapshot",
        json={"exchange": "unapproved", "symbol": "BTC/USDT"},
    )
    assert response.status_code == 422


def test_portfolio_optimizer_returns_research_weights(monkeypatch):
    monkeypatch.setattr(
        quant_app,
        "_optimize_portfolio",
        lambda req: {
            "ok": True,
            "mode": "RESEARCH_ALLOCATION_ONLY",
            "executionAllowed": False,
            "weights": {"BTC": 0.6, "ETH": 0.4},
        },
    )
    response = client.post(
        "/v1/portfolio/optimize",
        json={
            "returns": {
                "BTC": [0.01] * 60,
                "ETH": [0.005] * 60,
            },
            "risk_measure": "CVaR",
            "minimum_observations": 60,
        },
    )
    assert response.status_code == 200
    assert response.json()["weights"] == {"BTC": 0.6, "ETH": 0.4}
    assert response.json()["executionAllowed"] is False


def test_portfolio_optimizer_rejects_misaligned_returns():
    response = client.post(
        "/v1/portfolio/optimize",
        json={
            "returns": {
                "BTC": [0.01] * 60,
                "ETH": [0.005] * 59,
            },
        },
    )
    assert response.status_code == 422


def test_portfolio_optimizer_accepts_maximum_return_history(monkeypatch):
    monkeypatch.setattr(
        quant_app,
        "_optimize_portfolio",
        lambda req: {
            "ok": True,
            "mode": "RESEARCH_ALLOCATION_ONLY",
            "executionAllowed": False,
            "weights": {"BTC": 0.5, "ETH": 0.5},
        },
    )
    response = client.post(
        "/v1/portfolio/optimize",
        json={
            "returns": {
                "BTC": [0.001] * 5000,
                "ETH": [0.002] * 5000,
            },
            "minimum_observations": 5000,
        },
    )
    assert response.status_code == 200
    assert response.json()["executionAllowed"] is False


def test_portfolio_optimizer_rejects_oversized_return_history():
    response = client.post(
        "/v1/portfolio/optimize",
        json={
            "returns": {
                "BTC": [0.001] * 5001,
                "ETH": [0.002] * 5001,
            },
        },
    )
    assert response.status_code == 422
    assert "5000" in response.json()["detail"][0]["msg"]


def test_pairs_backtest_is_research_only_and_accounts_for_costs():
    import numpy as np

    rng = np.random.default_rng(7)
    common = np.cumsum(rng.normal(0.0002, 0.004, 420))
    spread = 0.045 * np.sin(np.arange(420) * 2 * np.pi / 36)
    prices_a = np.exp(common + spread).tolist()
    prices_b = np.exp(common).tolist()
    response = client.post(
        "/v1/strategies/pairs-backtest",
        json={
            "asset_a": "ETH/USDT",
            "asset_b": "BTC/USDT",
            "prices_a": prices_a,
            "prices_b": prices_b,
            "timeframe": "1h",
            "lookback": 60,
            "entry_z": 1.5,
            "exit_z": 0.3,
            "stop_z": 3.5,
            "fee_bps": 5,
            "slippage_bps": 3,
            "borrow_bps_per_day": 2,
        },
    )
    assert response.status_code == 200
    payload = response.json()
    assert payload["executionAllowed"] is False
    assert payload["mode"] == "BACKTEST_RESEARCH_ONLY"
    assert payload["metrics"]["estimatedCostsPct"] >= 0
    assert payload["metrics"]["openPositionAtEnd"] is False
    assert payload["metrics"]["forcedLiquidationAtEnd"] in (True, False)
    assert payload["barsEvaluated"] > 0
    assert len(payload["equityCurve"]) <= 500


def test_pairs_backtest_forcibly_closes_final_open_position():
    import numpy as np

    rng = np.random.default_rng(7)
    common = np.cumsum(rng.normal(0.0002, 0.004, 420))
    spread = 0.045 * np.sin(np.arange(420) * 2 * np.pi / 36)
    prices_a = np.exp(common + spread)
    prices_b = np.exp(common)
    # The final decision bar is deliberately pushed beyond the entry threshold.
    # It is excluded from the rolling fit, so this creates a final-bar entry.
    prices_a[-2] *= np.exp(-0.25)

    response = client.post(
        "/v1/strategies/pairs-backtest",
        json={
            "asset_a": "ETH/USDT",
            "asset_b": "BTC/USDT",
            "prices_a": prices_a.tolist(),
            "prices_b": prices_b.tolist(),
            "timeframe": "1h",
            "lookback": 60,
            "entry_z": 1.5,
            "exit_z": 0.3,
            "stop_z": 3.5,
            "fee_bps": 5,
            "slippage_bps": 3,
            "borrow_bps_per_day": 2,
        },
    )

    assert response.status_code == 200
    metrics = response.json()["metrics"]
    assert metrics["forcedLiquidationAtEnd"] is True
    assert metrics["openPositionAtEnd"] is False
    assert metrics["completedTrades"] >= 1
    assert metrics["estimatedCostsPct"] > 0


def test_pairs_backtest_rejects_misaligned_price_series():
    response = client.post(
        "/v1/strategies/pairs-backtest",
        json={
            "asset_a": "ETH/USDT",
            "asset_b": "BTC/USDT",
            "prices_a": [100.0] * 120,
            "prices_b": [100.0] * 119,
        },
    )
    assert response.status_code == 422



def test_health_rejects_missing_credentials():
    response = TestClient(quant_app.app).get("/health")
    assert response.status_code == 401


def test_health_rejects_invalid_bearer_token():
    response = TestClient(quant_app.app, headers={"Authorization": "Bearer wrong-key"}).get("/health")
    assert response.status_code == 401


def test_health_fails_closed_when_api_key_is_unconfigured(monkeypatch):
    monkeypatch.setattr(quant_app, "API_KEY", "")
    response = TestClient(quant_app.app, headers={"Authorization": "Bearer test-key"}).get("/health")
    assert response.status_code == 503


def test_pairs_trade_returns_compound_sequentially():
    # Two consecutive +10% periods produce +21%, not an additive +20%.
    compounded = quant_app._compound_trade_return(0.10, 0.10)
    assert abs(compounded - 0.21) < 1e-12
    # The exit cost is applied to the compounded position return as another period.
    after_exit_cost = quant_app._compound_trade_return(compounded, -0.01)
    assert abs(after_exit_cost - 0.1979) < 1e-12


def test_engle_granger_filter_distinguishes_stationary_spread_from_independent_walks():
    import numpy as np

    rng = np.random.default_rng(20261228)
    common = np.cumsum(rng.normal(0, 0.01, 600))
    stationary_noise = np.zeros(600)
    innovations = rng.normal(0, 0.015, 600)
    for i in range(1, len(stationary_noise)):
        stationary_noise[i] = 0.35 * stationary_noise[i - 1] + innovations[i]
    cointegrated_a = common + stationary_noise
    cointegrated_b = common
    independent_a = np.cumsum(rng.normal(0, 0.01, 600))
    independent_b = np.cumsum(rng.normal(0, 0.01, 600))

    assert quant_app._cointegration_pvalue(cointegrated_a, cointegrated_b) < 0.05
    assert quant_app._cointegration_pvalue(independent_a, independent_b) >= 0.05


def test_pairs_backtest_reports_cointegration_gate():
    import numpy as np

    rng = np.random.default_rng(91)
    common = np.cumsum(rng.normal(0.0001, 0.004, 360))
    stationary_spread = np.zeros(360)
    noise = rng.normal(0, 0.02, 360)
    for i in range(1, len(stationary_spread)):
        stationary_spread[i] = 0.4 * stationary_spread[i - 1] + noise[i]
    response = client.post(
        "/v1/strategies/pairs-backtest",
        json={
            "asset_a": "ETH/USDT",
            "asset_b": "BTC/USDT",
            "prices_a": np.exp(common + stationary_spread).tolist(),
            "prices_b": np.exp(common).tolist(),
            "timeframe": "1h",
            "lookback": 120,
            "entry_z": 1.5,
            "exit_z": 0.3,
            "stop_z": 3.5,
        },
    )
    assert response.status_code == 200
    payload = response.json()
    metrics = payload["metrics"]
    assert metrics["cointegrationPValueThreshold"] == 0.05
    assert metrics["pairUniverseSize"] == 1
    assert metrics["cointegrationQualifiedBars"] + metrics["cointegrationRejectedBars"] == payload["barsEvaluated"]
    assert metrics["cointegrationQualifiedBars"] > 0
    assert any("Engle-Granger" in warning for warning in payload["warnings"])



def test_pairs_backtest_applies_bonferroni_pair_universe_correction():
    import numpy as np

    rng = np.random.default_rng(2027)
    common = np.cumsum(rng.normal(0, 0.005, 420))
    spread = np.zeros(420)
    innovations = rng.normal(0, 0.018, 420)
    for i in range(1, len(spread)):
        spread[i] = 0.3 * spread[i - 1] + innovations[i]
    payload = {
        "asset_a": "ETH/USDT",
        "asset_b": "BTC/USDT",
        "prices_a": np.exp(common + spread).tolist(),
        "prices_b": np.exp(common).tolist(),
        "timeframe": "1h",
        "lookback": 120,
        "entry_z": 1.5,
        "exit_z": 0.3,
        "stop_z": 3.5,
    }
    single = client.post("/v1/strategies/pairs-backtest", json=payload)
    universe = client.post(
        "/v1/strategies/pairs-backtest",
        json={**payload, "pair_universe_size": 20},
    )
    assert single.status_code == 200
    assert universe.status_code == 200
    single_metrics = single.json()["metrics"]
    universe_metrics = universe.json()["metrics"]
    assert single_metrics["cointegrationPValueThreshold"] == 0.05
    assert universe_metrics["cointegrationPValueThreshold"] == 0.0025
    assert universe_metrics["pairUniverseSize"] == 20
    assert universe_metrics["cointegrationQualifiedBars"] <= single_metrics["cointegrationQualifiedBars"]



def test_spread_half_life_distinguishes_stationary_ar1_from_random_walk():
    import numpy as np

    rng = np.random.default_rng(20261229)
    stationary = np.zeros(500)
    innovations = rng.normal(0, 0.02, len(stationary))
    for i in range(1, len(stationary)):
        stationary[i] = 0.55 * stationary[i - 1] + innovations[i]
    estimated = quant_app._spread_half_life(stationary)
    assert np.isfinite(estimated)
    assert 0 < estimated < 10

    random_walk = np.cumsum(rng.normal(0, 0.02, 500))
    random_walk_half_life = quant_app._spread_half_life(random_walk)
    assert np.isfinite(random_walk_half_life)
    assert random_walk_half_life > 10
    assert random_walk_half_life > estimated * 5


def test_pairs_backtest_reports_rolling_spread_half_life_diagnostics():
    import numpy as np

    rng = np.random.default_rng(20261230)
    common = np.cumsum(rng.normal(0, 0.005, 360))
    spread = np.zeros(360)
    innovations = rng.normal(0, 0.02, 360)
    for i in range(1, len(spread)):
        spread[i] = 0.45 * spread[i - 1] + innovations[i]
    response = client.post(
        "/v1/strategies/pairs-backtest",
        json={
            "asset_a": "ETH/USDT",
            "asset_b": "BTC/USDT",
            "prices_a": np.exp(common + spread).tolist(),
            "prices_b": np.exp(common).tolist(),
            "timeframe": "1h",
            "lookback": 120,
        },
    )
    assert response.status_code == 200
    metrics = response.json()["metrics"]
    assert metrics["validSpreadHalfLifeWindows"] > 0
    assert metrics["validSpreadHalfLifeWindows"] + metrics["invalidSpreadHalfLifeWindows"] == response.json()["barsEvaluated"]
    assert metrics["medianSpreadHalfLifeBars"] > 0
    assert metrics["p90SpreadHalfLifeBars"] >= metrics["medianSpreadHalfLifeBars"]



def test_regime_diagnostics_detect_hedge_ratio_instability():
    import numpy as np

    rng = np.random.default_rng(20261231)
    common = np.cumsum(rng.normal(0, 0.02, 150))
    spread = np.zeros(150)
    innovations = rng.normal(0, 0.003, 150)
    for i in range(1, len(spread)):
        spread[i] = 0.35 * spread[i - 1] + innovations[i]

    stable_a = 1.0 * common + spread
    stable_cv, _, stable_segments = quant_app._regime_stability_diagnostics(stable_a, common)
    changing_beta = np.repeat([0.5, 1.0, 1.5], 50)
    unstable_a = changing_beta * common + spread
    unstable_cv, _, unstable_segments = quant_app._regime_stability_diagnostics(unstable_a, common)

    assert stable_segments == 3
    assert unstable_segments == 3
    assert np.isfinite(stable_cv)
    assert np.isfinite(unstable_cv)
    assert unstable_cv > stable_cv
    assert unstable_cv > 0.15


def test_market_condition_diagnostics_detects_trend_and_reports_volatility():
    import numpy as np

    rng = np.random.default_rng(20270102)
    trending = np.arange(180, dtype=float) * 0.01 + rng.normal(0, 0.001, 180)
    ranging = np.cumsum(rng.normal(0, 0.01, 180))
    trend_vol, trend_score = quant_app._market_condition_diagnostics(trending, 365.0 * 24.0)
    range_vol, range_score = quant_app._market_condition_diagnostics(ranging, 365.0 * 24.0)

    assert np.isfinite(trend_vol) and trend_vol > 0
    assert np.isfinite(range_vol) and range_vol > 0
    assert abs(trend_score) > abs(range_score)


def test_pairs_backtest_reports_subwindow_regime_diagnostics():
    import numpy as np

    rng = np.random.default_rng(20270101)
    common = np.cumsum(rng.normal(0, 0.005, 360))
    spread = np.zeros(360)
    innovations = rng.normal(0, 0.02, 360)
    for i in range(1, len(spread)):
        spread[i] = 0.4 * spread[i - 1] + innovations[i]
    response = client.post(
        "/v1/strategies/pairs-backtest",
        json={
            "asset_a": "ETH/USDT",
            "asset_b": "BTC/USDT",
            "prices_a": np.exp(common + spread).tolist(),
            "prices_b": np.exp(common).tolist(),
            "timeframe": "1h",
            "lookback": 120,
        },
    )
    assert response.status_code == 200
    metrics = response.json()["metrics"]
    assert metrics["regimeDiagnosticWindows"] > 0
    assert metrics["medianSubwindowHedgeRatioCV"] is not None
    assert "medianSubwindowHalfLifeCV" in metrics
    assert metrics["marketConditionWindows"] > 0
    assert metrics["medianReferenceAnnualizedVolatility"] > 0
    assert metrics["p90ReferenceAnnualizedVolatility"] >= metrics["medianReferenceAnnualizedVolatility"]
    assert metrics["medianAbsoluteReferenceTrendScore"] >= 0
    assert 0 <= metrics["positiveReferenceTrendWindowsPct"] <= 100
    buckets = metrics["conditionalNetPerformanceByReferenceVolatility"]
    assert set(buckets) == {"low", "medium", "high"}
    assert sum(bucket["bars"] for bucket in buckets.values()) == response.json()["barsEvaluated"]
    for bucket in buckets.values():
        if bucket["bars"]:
            assert bucket["compoundedNetReturnPct"] is not None
            assert 0 <= bucket["positiveNetBarsPct"] <= 100

    trend_buckets = metrics["conditionalNetPerformanceByReferenceTrendDirection"]
    assert set(trend_buckets) == {"positive", "negative", "neutralOrUnavailable"}
    assert sum(bucket["bars"] for bucket in trend_buckets.values()) == response.json()["barsEvaluated"]
    for bucket in trend_buckets.values():
        if bucket["bars"]:
            assert bucket["compoundedNetReturnPct"] is not None
            assert bucket["meanNetReturnPctPerBar"] is not None
            assert 0 <= bucket["positiveNetBarsPct"] <= 100


def test_pairs_backtest_rejects_invalid_pair_universe_boundaries():
    base_payload = {
        "asset_a": "ETH/USDT",
        "asset_b": "BTC/USDT",
        "prices_a": [100.0] * 120,
        "prices_b": [80.0] * 120,
    }
    # Bounds are inclusive at 1 and 1000; malformed values fail schema validation.
    for invalid_size in (0, 1001, 1.5):
        response = client.post(
            "/v1/strategies/pairs-backtest",
            json={**base_payload, "pair_universe_size": invalid_size},
        )
        assert response.status_code == 422, f"pair_universe_size={invalid_size} should be rejected"
