import pytest

from normalize_backtest import HowtraderReportError, normalize_howtrader_statistics


@pytest.fixture
def stats():
    return {
        "total_trade_count": 220,
        "total_days": 180,
        "total_return": 16.4,
        "annual_return": 33.2,
        "max_ddpercent": -7.6,
        "sharpe_ratio": 1.21,
        "total_net_pnl": 16400,
        "total_commission": 820,
        "total_slippage": 410,
        "total_turnover": 250000,
        "capital": 100000,
        "end_balance": 116400,
    }


def all_checks():
    return dict(
        out_of_sample_verified=True,
        walk_forward_passed=True,
        adverse_cost_stress_passed=True,
        paper_validation_passed=True,
    )


def test_native_stats_normalize_for_human_review_only(stats):
    result = normalize_howtrader_statistics(stats, **all_checks())
    assert result["candidateEligibleForHumanReview"] is True
    assert result["executionAllowed"] is False
    assert result["metrics"]["maxDrawdownPct"] == pytest.approx(7.6)
    assert result["metrics"]["netReturnPct"] == pytest.approx(16.4)


def test_missing_validation_blocks_candidate(stats):
    result = normalize_howtrader_statistics(stats)
    assert result["candidateEligibleForHumanReview"] is False
    assert "out_of_sample_not_verified" in result["rejectionReasons"]
    assert "paper_validation_not_passed" in result["rejectionReasons"]


def test_drawdown_and_sharpe_thresholds(stats):
    stats["max_ddpercent"] = -14
    stats["sharpe_ratio"] = 0.2
    result = normalize_howtrader_statistics(stats, **all_checks())
    assert "drawdown_limit_exceeded" in result["rejectionReasons"]
    assert "sharpe_below_threshold" in result["rejectionReasons"]


def test_short_backtest_fails_duration_gate(stats):
    stats["total_days"] = 20
    result = normalize_howtrader_statistics(stats, **all_checks())
    assert "insufficient_backtest_duration" in result["rejectionReasons"]


def test_missing_metric_fails_closed(stats):
    del stats["max_ddpercent"]
    with pytest.raises(HowtraderReportError, match="max_ddpercent"):
        normalize_howtrader_statistics(stats, **all_checks())


def test_non_finite_metric_fails_closed(stats):
    stats["sharpe_ratio"] = float("nan")
    with pytest.raises(HowtraderReportError, match="Non-finite"):
        normalize_howtrader_statistics(stats, **all_checks())
