import unittest
from unittest.mock import patch

from adapters.autohedge.historical_backtest import (
    BacktestError, Bar, fetch_binance_spot_history, normalize_bars, run_backtest,
)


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
    @patch("time.sleep", return_value=None)
    @patch("httpx.Client")
    def test_paginated_history_fetches_multiple_1000_candle_pages(self, client_factory, _sleep):
        class Response:
            def __init__(self, payload):
                self.payload = payload

            def raise_for_status(self):
                return None

            def json(self):
                return self.payload

        class FakeClient:
            def __init__(self):
                self.kline_calls = 0

            def __enter__(self):
                return self

            def __exit__(self, *_args):
                return False

            def get(self, url, params=None):
                if url.endswith("exchangeInfo"):
                    return Response({"symbols": [{
                        "status": "TRADING",
                        "quoteAsset": "USDT",
                        "isSpotTradingAllowed": True,
                    }]})
                self.kline_calls += 1
                start = int(params["startTime"])
                count = 1000 if self.kline_calls == 1 else 5
                rows = []
                for i in range(count):
                    timestamp = start + i * 60_000
                    price = 100.0 + i * 0.01
                    rows.append([
                        timestamp, str(price), str(price * 1.01),
                        str(price * 0.99), str(price), "10",
                        timestamp + 59_999, "100", 1, "5", "50", "0",
                    ])
                return Response(rows)

        fake = FakeClient()
        client_factory.return_value = fake
        bars = fetch_binance_spot_history(
            "BTCUSDT", "1m", start_time_ms=1_000_000, max_candles=1200
        )
        self.assertEqual(len(bars), 1005)
        self.assertEqual(fake.kline_calls, 2)
        self.assertGreater(bars[-1].open_time, bars[0].open_time)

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

    def test_reports_single_level_out_of_sample_and_benchmarks(self):
        bars = make_bars(100)
        signals = ["HOLD"] * len(bars)
        signals[3] = "LONG"
        result = run_backtest(bars, signals)
        self.assertIsNotNone(result["out_of_sample"])
        self.assertIn("buy_and_hold_return_percent", result["benchmarks"])
        self.assertIn("max_drawdown_percent", result["metrics"])

    def test_out_of_sample_uses_independent_reset_signals(self):
        bars = make_bars(100)
        full_signals = ["HOLD"] * len(bars)
        holdout_signals = ["HOLD"] * 30
        holdout_signals[0] = "LONG"
        holdout_signals[10] = "FLAT"
        result = run_backtest(
            bars,
            full_signals,
            out_of_sample_signals=holdout_signals,
            take_profit_pct=0.20,
        )
        self.assertEqual(result["metrics"]["trade_count"], 0)
        self.assertEqual(result["out_of_sample"]["trade_count"], 1)

    def test_out_of_sample_does_not_create_nested_holdouts(self):
        bars = make_bars(100)
        result = run_backtest(bars, ["HOLD"] * len(bars))
        self.assertNotIn("out_of_sample", result["out_of_sample"])

    def test_bar_objects_receive_the_same_validation_as_dicts(self):
        bars = make_bars(5)
        normalized = normalize_bars([
            Bar(
                open_time=row["open_time"],
                open=row["open"],
                high=row["high"],
                low=row["low"],
                close=row["close"],
                volume=row["volume"],
            )
            for row in bars
        ])
        self.assertEqual(len(normalized), 5)
        invalid = Bar(open_time=0, open=100, high=99, low=98, close=100, volume=1)
        with self.assertRaises(BacktestError):
            normalize_bars([invalid, *normalize_bars(bars[1:])])


if __name__ == "__main__":
    unittest.main()
