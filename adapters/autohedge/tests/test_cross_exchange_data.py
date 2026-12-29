import unittest

from adapters.autohedge.cross_exchange_data import (
    CrossExchangeDataError,
    _normalize,
    analyze_cross_exchange_quotes,
)


class CrossExchangeDataTests(unittest.TestCase):
    def setUp(self):
        self.quotes = [
            _normalize("binance", 99.9, 100.1, 100.0, source_timestamp_ms=10, observed_at_ms=11),
            _normalize("coinbase", 100.0, 100.2, 100.1, source_timestamp_ms=10, observed_at_ms=11),
            _normalize("kraken", 99.8, 100.0, 99.9, source_timestamp_ms=None, observed_at_ms=11),
        ]

    def test_normalizes_quotes_and_flags_missing_source_timestamp(self):
        result = analyze_cross_exchange_quotes("BTCUSDT", self.quotes, now_ms=11)
        self.assertEqual(result["status"], "cross_checked")
        self.assertEqual(result["quote_count"], 3)
        kraken = next(q for q in result["quotes"] if q["exchange"] == "kraken")
        self.assertFalse(kraken["source_timestamp_available"])
        self.assertTrue(result["read_only_public_data"])
        self.assertTrue(result["not_for_execution"])

    def test_flags_wide_spread_and_price_deviation(self):
        quotes = self.quotes + [
            _normalize("other", 110, 112, 111, source_timestamp_ms=10, observed_at_ms=11)
        ]
        result = analyze_cross_exchange_quotes(
            "BTCUSDT", quotes, max_spread_bps=10, max_price_deviation_bps=100, now_ms=11
        )
        self.assertEqual(result["status"], "quality_warning")
        self.assertTrue(any(q["quality_status"] == "flagged" for q in result["quotes"]))

    def test_insufficient_venues_is_explicit(self):
        result = analyze_cross_exchange_quotes("BTCUSDT", self.quotes[:1], now_ms=11)
        self.assertEqual(result["status"], "insufficient_venues")


    def test_flags_stale_source_timestamp(self):
        stale = [
            _normalize("old_a", 99.9, 100.1, 100.0, source_timestamp_ms=1, observed_at_ms=11),
            _normalize("old_b", 100.0, 100.2, 100.1, source_timestamp_ms=1, observed_at_ms=11),
        ]
        result = analyze_cross_exchange_quotes("BTCUSDT", stale, now_ms=200_000)
        self.assertEqual(result["status"], "quality_warning")
        self.assertTrue(all("stale_quote" in q["quality_reasons"] for q in result["quotes"]))

    def test_rejects_duplicate_venue(self):
        with self.assertRaises(CrossExchangeDataError):
            analyze_cross_exchange_quotes("BTCUSDT", [self.quotes[0], self.quotes[0]])

    def test_rejects_inverted_market(self):
        with self.assertRaises(CrossExchangeDataError):
            _normalize("bad", 101, 100, 100, source_timestamp_ms=None, observed_at_ms=1)


if __name__ == "__main__":
    unittest.main()
