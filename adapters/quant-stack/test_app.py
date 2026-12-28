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
