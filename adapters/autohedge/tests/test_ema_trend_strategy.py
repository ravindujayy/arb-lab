import unittest
from unittest.mock import patch

from adapters.autohedge.ema_trend_strategy import generate_ema_trend_signals


def make_bars(closes):
    return [
        {
            "open_time": i * 60_000,
            "open": close,
            "high": close * 1.002,
            "low": close * 0.998,
            "close": close,
            "volume": 1000.0,
        }
        for i, close in enumerate(closes)
    ]


class EmaTrendStrategyTests(unittest.TestCase):
    def test_warmup_has_no_trade_signals(self):
        bars = make_bars([100 + i * 0.1 for i in range(150)])
        signals = generate_ema_trend_signals(bars)
        self.assertEqual(len(signals), len(bars))
        self.assertTrue(all(signal == "HOLD" for signal in signals))

    def test_signal_series_is_prefix_stable_no_future_data(self):
        closes = [100 + i * 0.15 for i in range(220)]
        full = make_bars(closes)
        prefix = make_bars(closes[:210])
        full_signals = generate_ema_trend_signals(full)
        prefix_signals = generate_ema_trend_signals(prefix)
        self.assertEqual(full_signals[:len(prefix_signals)], prefix_signals)

    def test_only_supported_signal_values_are_emitted(self):
        bars = make_bars([100 + i * 0.2 for i in range(240)])
        signals = generate_ema_trend_signals(bars)
        self.assertEqual(len(signals), len(bars))
        self.assertTrue(set(signals).issubset({"LONG", "FLAT", "HOLD"}))

    def test_holdout_start_resets_position_state_but_keeps_indicator_warmup(self):
        bars = make_bars([120.0] * 205)
        count = len(bars)
        # Simulate EMA-200 warm-up: indicators become available at index 200.
        fast = [None] * 200 + [110.0] * (count - 200)
        medium = [None] * 200 + [105.0] * (count - 200)
        slow = [None] * 200 + [100.0] * (count - 200)
        rsi = [60.0] * count
        with patch("adapters.autohedge.ema_trend_strategy._ema_series",
                   side_effect=[fast, medium, slow]), \
             patch("adapters.autohedge.ema_trend_strategy._rsi_series", return_value=rsi):
            full = generate_ema_trend_signals(bars)
        with patch("adapters.autohedge.ema_trend_strategy._ema_series",
                   side_effect=[fast, medium, slow]), \
             patch("adapters.autohedge.ema_trend_strategy._rsi_series", return_value=rsi):
            holdout = generate_ema_trend_signals(bars, start_index=201)
        self.assertEqual(full[200], "LONG")
        self.assertEqual(full[201], "HOLD")
        self.assertEqual(holdout[200], "HOLD")
        self.assertEqual(holdout[201], "LONG")

    def test_rejects_invalid_period_order(self):
        with self.assertRaises(ValueError):
            generate_ema_trend_signals(make_bars([100 + i for i in range(220)]),
                                       fast_period=50, medium_period=20, slow_period=200)


if __name__ == "__main__":
    unittest.main()
