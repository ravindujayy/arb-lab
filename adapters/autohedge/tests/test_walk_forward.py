import unittest
from unittest.mock import patch

from adapters.autohedge.walk_forward import run_walk_forward


def make_bars(count):
    rows = []
    for index in range(count):
        price = 100.0 + index * 0.1
        rows.append({
            "open_time": index * 60_000,
            "open": price,
            "high": price + 0.5,
            "low": price - 0.5,
            "close": price + 0.1,
            "volume": 100.0,
        })
    return rows


class WalkForwardTests(unittest.TestCase):
    def test_runs_contiguous_independent_folds_with_matched_benchmarks(self):
        def signals(rows, *, start_index=0):
            output = ["HOLD"] * len(rows)
            if len(rows) - start_index >= 3:
                output[start_index] = "LONG"
                output[-2] = "FLAT"
            return output

        with patch("adapters.autohedge.walk_forward.generate_ema_trend_signals", side_effect=signals):
            result = run_walk_forward(make_bars(250), folds=5)

        self.assertEqual(result["status"], "success")
        self.assertEqual(result["folds_completed"], 5)
        self.assertEqual(result["aggregation"]["total_trades"], 5)
        self.assertEqual(result["aggregation"]["profitable_folds"], 5)
        folds = result["fold_results"]
        for previous, current in zip(folds, folds[1:]):
            self.assertEqual(
                previous["last_candle_open_time_ms"] + 60_000,
                current["first_candle_open_time_ms"],
            )
        for fold in folds:
            self.assertEqual(fold["metrics"]["initial_equity"], 10_000.0)
            self.assertEqual(fold["buy_and_hold"]["initial_equity"], 10_000.0)
            self.assertEqual(fold["bar_count"], fold["metrics"]["bars"])
        self.assertTrue(result["not_live_trading"])

    def test_reports_insufficient_history_without_fake_zero_returns(self):
        result = run_walk_forward(make_bars(210), folds=5)
        self.assertEqual(result["status"], "insufficient_history")
        self.assertEqual(result["folds_completed"], 0)
        self.assertNotIn("aggregation", result)

    def test_rejects_invalid_fold_count(self):
        with self.assertRaises(ValueError):
            run_walk_forward(make_bars(250), folds=1)


if __name__ == "__main__":
    unittest.main()
