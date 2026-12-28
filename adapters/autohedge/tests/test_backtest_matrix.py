import unittest
from types import SimpleNamespace
from unittest.mock import patch

from adapters.autohedge.backtest_matrix import run_matrix


class BacktestMatrixTests(unittest.TestCase):
    @patch("adapters.autohedge.backtest_matrix.run_parameter_sensitivity")
    @patch("adapters.autohedge.backtest_matrix.run_cost_sensitivity")
    @patch("adapters.autohedge.backtest_matrix.run_walk_forward")
    @patch("adapters.autohedge.backtest_matrix.fetch_binance_spot_history")
    @patch("adapters.autohedge.backtest_matrix.generate_bollinger_breakout_signals")
    @patch("adapters.autohedge.backtest_matrix.generate_macd_momentum_signals")
    @patch("adapters.autohedge.backtest_matrix.generate_rsi_mean_reversion_signals")
    @patch("adapters.autohedge.backtest_matrix.generate_donchian_breakout_signals")
    @patch("adapters.autohedge.backtest_matrix.generate_ema_trend_signals")
    @patch("adapters.autohedge.backtest_matrix.run_backtest")
    @patch("adapters.autohedge.backtest_matrix.analyze_portfolio_curves")
    @patch("adapters.autohedge.backtest_matrix.run_statistical_validation")
    @patch("adapters.autohedge.backtest_matrix.run_trade_diagnostics")
    def test_runs_each_market_and_preserves_period_aligned_metrics(self, portfolio, statistical, diagnostics, backtest, ema_signals, donchian_signals, rsi_signals, macd_signals, bollinger_signals, fetch, walk_forward, cost_sensitivity, parameter_sensitivity):
        bars = [
            SimpleNamespace(open_time=i * 60_000, open=100.0 + i, close=101.0 + i)
            for i in range(10)
        ]
        fetch.return_value = bars
        ema_signals.return_value = ["HOLD"] * 10
        donchian_signals.return_value = ["HOLD"] * 10
        rsi_signals.return_value = ["HOLD"] * 10
        macd_signals.return_value = ["HOLD"] * 10
        bollinger_signals.return_value = ["HOLD"] * 10
        walk_forward.return_value = {"status": "success", "folds_completed": 5}
        cost_sensitivity.return_value = {"scenarios": [{"name": "baseline"}, {"name": "moderate"}, {"name": "stress"}]}
        parameter_sensitivity.return_value = {"status": "success", "strategies": {}}
        diagnostics.return_value = {"overall": {"trade_count": 0}, "by_entry_regime": {}, "not_live_trading": True}
        statistical.return_value = {"status": "insufficient_sample", "sample_size": 0, "p_value_two_sided_approx": None, "positive_expectancy_screen": False, "not_live_trading": True}
        portfolio.return_value = {"status": "descriptive_only", "not_live_trading": True}
        backtest.return_value = {
            "metrics": {"net_return_percent": 1.0, "max_drawdown_percent": 2.0, "trade_count": 3},
            "out_of_sample": {"net_return_percent": 0.5, "max_drawdown_percent": 1.0, "trade_count": 1},
            "benchmarks": {"buy_and_hold_return_percent": 0.2},
            "cost_model": {"fee_rate_per_side": 0.001},
            "trades": [],
            "equity_curve": [{"timestamp": 0.0, "equity": 10000.0}, {"timestamp": 60000.0, "equity": 10010.0}, {"timestamp": 120000.0, "equity": 10005.0}],
        }
        result = run_matrix(["BTCUSDT", "ETHUSDT"], ["1h", "4h"], limit=500)
        self.assertEqual(result["summary"]["requested_markets"], 4)
        self.assertEqual(result["summary"]["successful_markets"], 4)
        self.assertEqual(len(result["oos_ranking"]), 4)
        self.assertEqual(fetch.call_count, 4)
        self.assertEqual(walk_forward.call_count, 20)
        self.assertEqual(cost_sensitivity.call_count, 20)
        self.assertEqual(parameter_sensitivity.call_count, 4)
        self.assertEqual(diagnostics.call_count, 40)
        self.assertEqual(statistical.call_count, 20)
        self.assertEqual(portfolio.call_count, 10)
        self.assertIn("portfolio_risk_by_interval_strategy", result)
        self.assertEqual(result["portfolio_risk_by_interval_strategy"]["1h"]["ema_trend"]["status"], "descriptive_only")
        self.assertEqual(result["results"][0]["parameter_sensitivity"]["status"], "success")
        self.assertIn("trade_diagnostics", result["results"][0]["strategy_comparison"]["ema_trend"])
        self.assertIn("statistical_validation", result["results"][0]["strategy_comparison"]["ema_trend"])
        self.assertEqual(result["results"][0]["strategy_comparison"]["ema_trend"]["trade_diagnostics"]["holdout"]["overall"]["trade_count"], 0)
        self.assertEqual(len(result["results"][0]["walk_forward_cost_sensitivity"]["scenarios"]), 3)
        self.assertEqual(result["results"][0]["walk_forward"]["folds_completed"], 5)
        self.assertEqual(set(result["results"][0]["strategy_comparison"]), {"ema_trend", "donchian_breakout", "rsi_mean_reversion", "macd_momentum", "bollinger_breakout"})
        self.assertEqual(ema_signals.call_count, 8)
        self.assertEqual(donchian_signals.call_count, 8)
        self.assertEqual(rsi_signals.call_count, 8)
        self.assertEqual(macd_signals.call_count, 8)
        self.assertEqual(bollinger_signals.call_count, 8)
        self.assertEqual(ema_signals.call_args_list[1].kwargs, {"start_index": 7})
        self.assertEqual(backtest.call_count, 60)
        self.assertEqual(backtest.call_args_list[0].kwargs["out_of_sample_signals"], ["HOLD"] * 3)
        self.assertEqual(backtest.call_args_list[1].kwargs["_include_out_of_sample"], False)
        self.assertEqual(backtest.call_args_list[2].kwargs["_include_out_of_sample"], False)
        row = result["results"][0]
        self.assertEqual(row["in_sample"]["first_candle_open_time_ms"], bars[0].open_time)
        self.assertEqual(row["in_sample"]["last_candle_open_time_ms"], bars[6].open_time)
        self.assertEqual(row["out_of_sample"]["first_candle_open_time_ms"], bars[7].open_time)
        self.assertEqual(row["out_of_sample"]["last_candle_open_time_ms"], bars[-1].open_time)
        for candidate in ("ema_trend", "donchian_breakout", "rsi_mean_reversion", "macd_momentum", "bollinger_breakout"):
            holdout = row["strategy_comparison"][candidate]["chronological_holdout"]
            self.assertEqual(holdout["first_candle_open_time_ms"], bars[7].open_time)
            self.assertEqual(holdout["last_candle_open_time_ms"], bars[-1].open_time)
            self.assertIn("net_return_percent", holdout["metrics"])
        self.assertEqual(set(result["oos_ranking_by_strategy"]), {"ema_trend", "donchian_breakout", "rsi_mean_reversion", "macd_momentum", "bollinger_breakout"})
        self.assertIn("net_return_percent", row["out_of_sample"]["buy_and_hold"])
        self.assertEqual(
            result["oos_ranking"][0]["oos_buy_and_hold_return_percent"],
            row["out_of_sample"]["buy_and_hold"]["net_return_percent"],
        )
        self.assertTrue(result["not_live_trading"])

    @patch("adapters.autohedge.backtest_matrix.fetch_binance_spot_history")
    def test_failed_market_is_reported_not_dropped(self, fetch):
        fetch.side_effect = RuntimeError("market data unavailable")
        result = run_matrix(["BTCUSDT"], ["1h"])
        self.assertEqual(result["summary"]["failed_markets"], 1)
        self.assertEqual(result["results"][0]["status"], "failed")
        self.assertIn("market data unavailable", result["results"][0]["error"])

    def test_rejects_non_usdt_symbol(self):
        with self.assertRaises(ValueError):
            run_matrix(["BTCBUSD"], ["1h"])


if __name__ == "__main__":
    unittest.main()
