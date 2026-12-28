import unittest
from unittest.mock import patch

from adapters.autohedge.cost_sensitivity import run_cost_sensitivity


class CostSensitivityTests(unittest.TestCase):
    def test_runs_fixed_strategy_under_three_cost_scenarios(self):
        fake = {
            "status": "success",
            "folds_completed": 5,
            "aggregation": {"mean_fold_net_return_percent": 1.0},
            "fold_results": [],
        }
        with patch("adapters.autohedge.cost_sensitivity.run_walk_forward", return_value=fake) as runner:
            result = run_cost_sensitivity([{"close": 1}], initial_cash=10000)
        self.assertEqual(len(result["scenarios"]), 3)
        self.assertEqual(runner.call_count, 3)
        self.assertEqual(
            [x["slippage_bps"] for x in result["scenarios"]],
            [5.0, 10.0, 20.0],
        )
        self.assertEqual(
            [x["fee_rate"] for x in result["scenarios"]],
            [0.001, 0.001, 0.0015],
        )
        self.assertEqual(result["profitable_scenarios"], 3)
        self.assertTrue(result["not_live_trading"])

    def test_preserves_insufficient_history_status(self):
        fake = {
            "status": "insufficient_history",
            "folds_completed": 0,
            "reason": "not enough bars",
        }
        with patch("adapters.autohedge.cost_sensitivity.run_walk_forward", return_value=fake):
            result = run_cost_sensitivity([])
        self.assertTrue(all(x["status"] == "insufficient_history" for x in result["scenarios"]))
        self.assertEqual(result["profitable_scenarios"], 0)


if __name__ == "__main__":
    unittest.main()
