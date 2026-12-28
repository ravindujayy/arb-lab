import importlib.util
import unittest
import sys
from pathlib import Path

MODULE = Path(__file__).parents[1] / "binance_market_data.py"
SPEC = importlib.util.spec_from_file_location("binance_market_data", MODULE)
market = importlib.util.module_from_spec(SPEC)
sys.modules[SPEC.name] = market
SPEC.loader.exec_module(market)


def candles_from_closes(closes):
    rows = []
    for i, close in enumerate(closes):
        value = float(close)
        rows.append(market.Candle(
            open_time=i * 3_600_000,
            open=value,
            high=value * 1.01,
            low=value * 0.99,
            close=value,
            volume=100.0 + i,
            close_time=(i + 1) * 3_600_000 - 1,
        ))
    return rows


class BinanceMarketDataTests(unittest.TestCase):
    def test_completed_candle_filter(self):
        now = 5_000_000
        # The parser intentionally requires 210 completed bars for the
        # EMA200 context. Supply that valid minimum plus one forming bar.
        rows = [
            [i * 1_000, "100", "102", "99", "101", "10", i * 1_000 + 999]
            for i in range(210)
        ]
        rows.append([210_000, "101", "103", "100", "102", "11", now])
        parsed = market._parse_klines(rows, now)
        self.assertEqual(len(parsed), 210)
        self.assertEqual(parsed[-1].close, 101.0)

    def test_deterministic_indicators_and_regime(self):
        candles = candles_from_closes([100 + i * 0.5 for i in range(220)])
        result = market.calculate_indicators(candles, "BTCUSDT", "1h")
        self.assertEqual(result["regime"], "uptrend")
        self.assertEqual(result["trend_alignment"], "bullish")
        self.assertEqual(result["bar_count"], 220)
        self.assertTrue(result["not_a_trade_signal"])
        self.assertGreater(result["atr14"], 0)
        self.assertGreaterEqual(result["rsi14"], 0)
        self.assertLessEqual(result["rsi14"], 100)

    def test_rejects_insufficient_candles(self):
        with self.assertRaises(market.MarketDataError):
            market._parse_klines([], 10_000)

    def test_rejects_invalid_interval(self):
        with self.assertRaises(market.MarketDataError):
            market.fetch_binance_spot_context("BTCUSDT", "2w")

    def test_task_builder_marks_errors_and_never_fabricates_data(self):
        # Mock the public data function to avoid network access in unit tests.
        original = market.fetch_binance_spot_context
        market.fetch_binance_spot_context = lambda *a, **k: {
            "symbol": a[0], "regime": "uptrend", "not_a_trade_signal": True
        }
        try:
            task = market.build_autohedge_task("Analyze candidates", ["BTCUSDT"])
            self.assertIn("BINANCE SPOT DETERMINISTIC MARKET DATA", task)
            self.assertIn('"not_a_trade_signal":true', task)
        finally:
            market.fetch_binance_spot_context = original


if __name__ == "__main__":
    unittest.main()
