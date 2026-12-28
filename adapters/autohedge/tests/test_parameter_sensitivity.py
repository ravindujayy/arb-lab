import unittest

from adapters.autohedge.parameter_sensitivity import run_parameter_sensitivity


def make_bars(count):
    rows = []
    for i in range(count):
        close = 100.0 + i * 0.03 + (i % 9) * 0.15
        rows.append({
            "open_time": i * 60_000,
            "open": close - 0.02,
            "high": close + 0.2,
            "low": close - 0.2,
            "close": close,
            "volume": 100.0,
        })
    return rows


class ParameterSensitivityTests(unittest.TestCase):
    def test_reports_all_predeclared_profiles_without_selecting_a_winner(self):
        bars = make_bars(420)
        split = 300
        result = run_parameter_sensitivity(bars, split)

        self.assertEqual(result["status"], "success")
        self.assertEqual(result["method"], "five_strategy_three_predeclared_profiles_same_chronological_holdout")
        self.assertEqual(result["holdout_first_candle_open_time_ms"], bars[split]["open_time"])
        self.assertEqual(result["holdout_last_candle_open_time_ms"], bars[-1]["open_time"])
        self.assertEqual(set(result["strategies"]), {
            "ema_trend", "donchian_breakout", "rsi_mean_reversion", "macd_momentum", "bollinger_breakout"
        })
        for strategy in result["strategies"].values():
            self.assertEqual(strategy["variant_count"], 3)
            self.assertEqual(len(strategy["variants"]), 3)
            self.assertGreaterEqual(strategy["positive_variant_count"], 0)
            self.assertTrue(all("net_return_percent" in item for item in strategy["variants"]))
        self.assertTrue(result["not_live_trading"])
        self.assertTrue(any("reuse the same chronological holdout" in note for note in result["limitations"]))

    def test_rejects_split_without_a_usable_holdout(self):
        with self.assertRaises(ValueError):
            run_parameter_sensitivity(make_bars(20), 18)


if __name__ == "__main__":
    unittest.main()
