import unittest

from adapters.autohedge.historical_backtest import BacktestError, run_backtest


def make_bars(count=80):
    bars = []
    price = 100.0
    for i in range(count):
        price += 0.25
        bars.append({
            "open_time": i * 60_000,
            "open": price,
            "high": price * 1.002,
            "low": price * 0.998,
            "close": price,
            "volume": 1000.0,
        })
    return bars


class HistoricalBacktestTests(unittest.TestCase):
    def test_long_signal_executes_next_bar_and_reports_costs(self):
        bars = make_bars()
        signals = ["HOLD"] * len(bars)
        signals[2] = "LONG"
        signals[30] = "FLAT"
        result = run_backtest(bars, signals, take_profit_pct=0.20)
        self.assertEqual(result["engine"], "arb-lab-deterministic-spot-backtest-v1")
        self.assertEqual(result["trades"][0]["entry_time"], bars[3]["open_time"])
        self.assertEqual(result["trades"][0]["exit_reason"], "signal_flat_next_open")
        self.assertGreater(result["metrics"]["fees_paid"], 0)
        self.assertTrue(result["not_live_trading"])

    def test_stop_first_when_stop_and_target_both_touch(self):
        bars = make_bars(12)
        signals = ["HOLD"] * len(bars)
        signals[1] = "LONG"
        bars[3]["low"] = 90.0
        bars[3]["high"] = 120.0
        result = run_backtest(bars, signals)
        self.assertEqual(result["trades"][0]["exit_reason"], "stop_loss")

    def test_rejects_spot_short_and_bad_bar_count(self):
        bars = make_bars()
        signals = ["HOLD"] * len(bars)
        signals[0] = "SHORT"
        with self.assertRaises(BacktestError):
            run_backtest(bars, signals)
        with self.assertRaises(BacktestError):
            run_backtest(bars[:2], signals[:2])

    def test_reports_out_of_sample_and_benchmarks(self):
        bars = make_bars(100)
        signals = ["HOLD"] * len(bars)
        signals[3] = "LONG"
        result = run_backtest(bars, signals)
        self.assertIsNotNone(result["out_of_sample"])
        self.assertIn("buy_and_hold_return_percent", result["benchmarks"])
        self.assertIn("max_drawdown_percent", result["metrics"])


if __name__ == "__main__":
    unittest.main()
