# Howtrader statistics adapter (research only)

This adapter consumes the statistics dictionary returned by Howtrader's CTA `BacktestingEngine.calculate_statistics()`. The documented engine workflow is to configure symbol, interval, date range, fees, slippage, size, tick size and capital, then load data, run the backtest, calculate results and calculate statistics. See the upstream [Howtrader repository and backtesting example](https://github.com/51bitquant/howtrader).

## Scope

- No Howtrader runtime is installed in Arb Lab.
- No exchange credentials, TradingView webhook listener, CTA live engine or order API is connected.
- Input is a serialized statistics dictionary from a separate research run.
- Output is normalized metrics plus a conservative candidate gate.
- Every output includes `executionAllowed: false`.

## Candidate gate

Default thresholds: at least 100 trades, at least 30 backtest days, maximum drawdown no greater than 10%, and Sharpe at least 0.75. It additionally requires independently evidenced out-of-sample, walk-forward, adverse-cost stress and PAPER validation. A pass means human review only.

Howtrader's native statistics include total trade count, total return, annual return, max drawdown percentage, Sharpe, net PnL, commissions, slippage and turnover. They do **not** expose profit factor in the native statistics dictionary; this adapter does not invent it.

## Reproducibility

Store the original statistics export alongside the strategy source/version, data source, exchange and market type, symbol, interval, start/end timestamps, timezone, capital, rate, slippage, size and price tick. Validate that the data is complete, candles are closed, and all fees and execution assumptions are realistic. Howtrader's example uses explicit rate and slippage parameters; zero slippage must not be accepted as a realistic assumption without evidence.

Human review is not an approval to trade. Any later strategy promotion must remain within Arb Lab's existing risk limits and Director-Agent → Execution-Agent handoff.
