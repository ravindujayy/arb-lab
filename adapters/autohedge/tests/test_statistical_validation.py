import unittest

from adapters.autohedge.statistical_validation import (
    apply_benjamini_hochberg,
    run_statistical_validation,
)


class StatisticalValidationTests(unittest.TestCase):
    def test_insufficient_sample_is_not_promoted(self):
        result = run_statistical_validation([{"net_pnl": 1.0}] * 12)
        self.assertEqual(result["status"], "insufficient_sample")
        self.assertFalse(result["positive_expectancy_screen"])
        self.assertIsNotNone(result["confidence_interval_95"])

    def test_hac_interval_and_sample_gate(self):
        trades = [{"net_pnl": 2.0 + ((index % 5) - 2) * 0.05} for index in range(60)]
        result = run_statistical_validation(trades)
        self.assertEqual(result["status"], "screenable")
        self.assertEqual(result["sample_size"], 60)
        self.assertLess(result["confidence_interval_95"][0], result["mean_net_pnl"])
        self.assertGreater(result["confidence_interval_95"][1], result["mean_net_pnl"])
        self.assertEqual(result["method"].split()[0], "Newey-West")

    def test_benjamini_hochberg_adjusts_entire_test_family(self):
        rows = [
            {"p_value_two_sided_approx": 0.001, "positive_expectancy_screen": True},
            {"p_value_two_sided_approx": 0.04, "positive_expectancy_screen": True},
            {"p_value_two_sided_approx": 0.5, "positive_expectancy_screen": False},
        ]
        apply_benjamini_hochberg(rows)
        self.assertLessEqual(rows[0]["multiple_testing_q_value"], rows[1]["multiple_testing_q_value"])
        self.assertFalse(rows[1]["positive_expectancy_after_multiple_testing"])

    def test_rejects_non_finite_pnl(self):
        with self.assertRaises(ValueError):
            run_statistical_validation([{"net_pnl": float("nan")}])


if __name__ == "__main__":
    unittest.main()
