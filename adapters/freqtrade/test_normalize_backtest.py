import pytest

from normalize_backtest import (
    FreqtradeReportError,
    PromotionChecks,
    normalize_freqtrade_report,
)


@pytest.fixture
def report():
    return {
        "strategy": {
            "TrendResearch": {
                "total_trades": 240,
                "wins": 142,
                "losses": 98,
                "profit_total": 0.18,
                "profit_factor": 1.34,
                "max_drawdown_account": 0.075,
            }
        }
    }


def all_checks():
    return PromotionChecks(True, True, True, True)


def test_good_report_is_only_eligible_for_human_review(report):
    result = normalize_freqtrade_report(report, checks=all_checks())
    assert result["candidateEligibleForHumanReview"] is True
    assert result["executionAllowed"] is False
    assert result["metrics"]["netProfitPct"] == pytest.approx(18.0)
    assert result["metrics"]["maxDrawdownPct"] == pytest.approx(7.5)


def test_failed_validation_blocks_candidate(report):
    checks = PromotionChecks(True, True, False, False)
    result = normalize_freqtrade_report(report, checks=checks)
    assert result["candidateEligibleForHumanReview"] is False
    assert "cost_stress_not_passed" in result["rejectionReasons"]
    assert "paper_validation_not_passed" in result["rejectionReasons"]


def test_drawdown_and_trade_count_gate(report):
    result = normalize_freqtrade_report(
        report, checks=all_checks(), minimum_trades=300, maximum_drawdown_pct=5
    )
    assert result["candidateEligibleForHumanReview"] is False
    assert "insufficient_trade_count" in result["rejectionReasons"]
    assert "drawdown_limit_exceeded" in result["rejectionReasons"]


def test_ambiguous_multi_strategy_report_requires_name(report):
    report["strategy"]["SecondStrategy"] = report["strategy"]["TrendResearch"]
    with pytest.raises(FreqtradeReportError, match="Specify strategy_name"):
        normalize_freqtrade_report(report, checks=all_checks())


def test_missing_required_metric_fails_closed(report):
    del report["strategy"]["TrendResearch"]["profit_factor"]
    with pytest.raises(FreqtradeReportError, match="profit_factor"):
        normalize_freqtrade_report(report, checks=all_checks())
