import unittest

from adapters.autohedge.research_strategies import (
    generate_donchian_breakout_signals,
    generate_rsi_mean_reversion_signals,
    generate_macd_momentum_signals,
    generate_bollinger_breakout_signals,
)


def make_bars(count, close=100.0):
    return [{
        "open_time": i * 60_000,
        "open": close, "high": close + 0.25,
        "low": close - 0.25, "close": close, "volume": 100.0,
    } for i in range(count)]


class ResearchStrategyTests(unittest.TestCase):
    def test_donchian_breakout_uses_prior_completed_bars_only(self):
        bars = make_bars(25)
        bars[20].update({"open": 101.0, "high": 102.0, "close": 101.5, "low": 100.5})
        signals = generate_donchian_breakout_signals(bars)
        self.assertEqual(signals[20], "LONG")
        changed_future = [dict(row) for row in bars]
        changed_future[24].update({"open": 1.0, "high": 500.0, "low": 0.5, "close": 400.0})
        changed = generate_donchian_breakout_signals(changed_future)
        self.assertEqual(changed[20], signals[20])

    def test_donchian_requires_valid_fixed_periods(self):
        with self.assertRaises(ValueError):
            generate_donchian_breakout_signals(make_bars(30), entry_period=10, exit_period=10)

    def test_rsi_candidate_returns_one_supported_action_per_bar(self):
        bars = make_bars(230)
        signals = generate_rsi_mean_reversion_signals(bars)
        self.assertEqual(len(signals), len(bars))
        self.assertTrue(set(signals).issubset({"LONG", "FLAT", "HOLD"}))
        self.assertTrue(all(value == "HOLD" for value in signals[:199]))

    def test_macd_candidate_has_valid_actions_and_warmup(self):
        bars = make_bars(260)
        signals = generate_macd_momentum_signals(bars)
        self.assertEqual(len(signals), len(bars))
        self.assertTrue(set(signals).issubset({"LONG", "FLAT", "HOLD"}))
        self.assertTrue(all(value == "HOLD" for value in signals[:199]))

    def test_macd_signals_are_prefix_invariant(self):
        bars = make_bars(260)
        full = generate_macd_momentum_signals(bars)
        prefix = generate_macd_momentum_signals(bars[:240])
        self.assertEqual(prefix, full[:240])

    def test_macd_rejects_invalid_period_order(self):
        with self.assertRaises(ValueError):
            generate_macd_momentum_signals(make_bars(260), fast_period=26, slow_period=12)

    def test_bollinger_candidate_is_prefix_invariant(self):
        bars = make_bars(260)
        for i in range(220, 260):
            close = 100.0 + (i - 219) * 1.5
            bars[i].update({"open": close - 0.1, "high": close + 0.3, "low": close - 0.3, "close": close})
        full = generate_bollinger_breakout_signals(bars)
        prefix = generate_bollinger_breakout_signals(bars[:245])
        self.assertEqual(prefix, full[:245])
        self.assertTrue(set(full).issubset({"LONG", "FLAT", "HOLD"}))

    def test_bollinger_rejects_invalid_parameters(self):
        with self.assertRaises(ValueError):
            generate_bollinger_breakout_signals(make_bars(260), stddev_multiplier=0)

    def test_rsi_candidate_rejects_invalid_thresholds(self):
        with self.assertRaises(ValueError):
            generate_rsi_mean_reversion_signals(make_bars(230), entry_rsi=60, exit_rsi=50)


if __name__ == "__main__":
    unittest.main()
