import unittest

from adapters.autohedge.trade_diagnostics import (
    classify_market_regimes,
    run_trade_diagnostics,
)


def make_bars(count=80, *, start=100.0, step=0.2):
    rows = []
    for i in range(count):
        close = start + i * step
        rows.append({
            "open_time": i * 60_000,
            "open": close - 0.05,
            "high": close + 0.5,
            "low": close - 0.5,
            "close": close,
            "volume": 100.0 + i,
        })
    return rows


class TradeDiagnosticsTests(unittest.TestCase):
    def test_regimes_use_trailing_history_and_warmup_label(self):
        bars = make_bars()
        regimes = classify_market_regimes(bars)
        self.assertEqual(regimes[0]["regime"], "insufficient_history")
        self.assertEqual(regimes[19]["regime"], "insufficient_history")
        self.assertNotEqual(regimes[20]["regime"], "insufficient_history")
        self.assertEqual(regimes[20]["regime"], "normal_volatility_uptrend")
        self.assertEqual(len(regimes), len(bars))

    def test_regime_labels_are_prefix_invariant_no_future_data(self):
        bars = make_bars()
        full = classify_market_regimes(bars)
        for end in range(21, len(bars) + 1):
            prefix = classify_market_regimes(bars[:end])
            self.assertEqual(prefix[-1], full[end - 1])

    def test_trade_is_attributed_to_previous_completed_bar(self):
        bars = make_bars()
        bars[34]["high"] = 500.0
        bars[34]["low"] = 1.0
        trades = [{
            "entry_time": bars[30]["open_time"],
            "exit_time": bars[34]["open_time"],
            "entry_price": bars[30]["open"],
            "exit_price": bars[34]["close"],
            "net_pnl": 12.5,
            "exit_reason": "take_profit",
        }]
        report = run_trade_diagnostics(bars, trades)
        trade = report["trades"][0]
        self.assertEqual(trade["entry_regime_timestamp"], bars[29]["open_time"])
        self.assertEqual(trade["holding_bars"], 5)
        self.assertGreaterEqual(trade["mfe_percent"], trade["mae_percent"])
        self.assertLess(trade["mfe_percent"], 100.0)
        self.assertGreater(trade["mae_percent"], -100.0)
        self.assertEqual(report["overall"]["trade_count"], 1)
        self.assertEqual(
            sum(row["bars"] for row in report["regime_bar_distribution"].values()),
            len(bars),
        )
        self.assertEqual(report["overall"]["sample_warning"], "Small sample: fewer than 30 trades.")
        self.assertEqual(report["by_exit_reason"]["take_profit"]["trade_count"], 1)
        self.assertTrue(report["not_live_trading"])

    def test_rejects_trade_timestamps_not_in_data(self):
        bars = make_bars()
        with self.assertRaises(ValueError):
            run_trade_diagnostics(bars, [{
                "entry_time": -1,
                "exit_time": bars[5]["open_time"],
                "entry_price": 100.0,
                "net_pnl": 1.0,
            }])

    def test_rejects_exit_before_entry(self):
        bars = make_bars()
        with self.assertRaises(ValueError):
            run_trade_diagnostics(bars, [{
                "entry_time": bars[10]["open_time"],
                "exit_time": bars[5]["open_time"],
                "entry_price": 100.0,
                "net_pnl": 1.0,
            }])


if __name__ == "__main__":
    unittest.main()
