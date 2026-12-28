# Deterministic EMA trend baseline

`ema_trend_strategy.py` adds one transparent, deterministic research baseline
for evaluating the historical Spot backtester. It is not presented as an
optimized or profitable strategy.

## Rules

- Warm-up until EMA20/EMA50/EMA200 and RSI14 are available.
- Enter long when close > EMA20 > EMA50 > EMA200 and RSI14 is 50–70.
- Exit when close falls below EMA50, EMA20 falls below EMA50, or RSI14
  reaches 78.
- Otherwise HOLD. No short signals are generated.
- Every signal uses only the current and earlier completed candles. The
  backtester executes the close-of-bar signal at the next candle open.

These are fixed baseline thresholds, not parameters selected by optimizing
the test period. Evaluate against buy-and-hold and cash-only baselines, with
fees and slippage included. Report both full-period and chronological
out-of-sample results; do not describe either as a guarantee of future returns.

## Example

```python
from adapters.autohedge.historical_backtest import fetch_binance_spot_bars, run_backtest
from adapters.autohedge.ema_trend_strategy import generate_ema_trend_signals

bars = fetch_binance_spot_bars("BTCUSDT", interval="1h", limit=1000)
signals = generate_ema_trend_signals(bars)
report = run_backtest(bars, signals)
print(report["metrics"])
print(report["out_of_sample"])
print(report["benchmarks"])
```

This strategy is a baseline for code-path validation, not a vetted trading
recommendation. It may underperform buy-and-hold or lose money after costs.
