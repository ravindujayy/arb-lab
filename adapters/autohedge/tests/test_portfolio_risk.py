import unittest

from adapters.autohedge.portfolio_risk import analyze_portfolio_curves


def curve(start, values):
    return [{"timestamp": start + i * 86400000, "equity": value} for i, value in enumerate(values)]


class PortfolioRiskTests(unittest.TestCase):
    def test_aligns_dates_and_caps_inverse_volatility_weights(self):
        curves = {
            "BTC": curve(0, [100, 102, 101, 105, 104, 108]),
            "ETH": curve(0, [100, 101, 100, 102, 101, 103]),
            "BNB": curve(0, [100, 100.5, 100.2, 101, 100.8, 102]),
        }
        result = analyze_portfolio_curves(curves, max_asset_weight=0.5)
        self.assertEqual(result["status"], "descriptive_only")
        self.assertEqual(result["common_observations"], 5)
        self.assertAlmostEqual(sum(result["weights"].values()), 1.0)
        self.assertLessEqual(max(result["weights"].values()), 0.5)
        self.assertIn("cvar_95_percent", result["equal_weight"])
        self.assertTrue(result["not_an_allocation_recommendation"])

    def test_requires_common_timestamps(self):
        result = analyze_portfolio_curves({
            "A": curve(0, [100, 101, 102]),
            "B": curve(999, [100, 102, 104]),
        })
        self.assertEqual(result["status"], "insufficient_history")

    def test_requires_two_assets(self):
        result = analyze_portfolio_curves({"A": curve(0, [100, 101, 102])})
        self.assertEqual(result["status"], "insufficient_assets")

    def test_rejects_bad_cap(self):
        with self.assertRaises(ValueError):
            analyze_portfolio_curves({}, max_asset_weight=0)


if __name__ == "__main__":
    unittest.main()
