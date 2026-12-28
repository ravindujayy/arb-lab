# Freqtrade report adapter (research only)

This folder integrates **exported Freqtrade backtest evidence** into Arb Lab's candidate-review process. It does not install or run the Freqtrade engine, load exchange credentials, run hyperopt, or create orders.

## Workflow

Run Freqtrade in a separate, pinned environment with historical data and a dry-run/backtesting configuration. Export its JSON report (Freqtrade's backtest command exports results by default; see the official [backtesting documentation](https://www.freqtrade.io/en/stable/backtesting/)). Preserve the ZIP/JSON, strategy source, sanitized config, data range, timeframe, exchange, fee assumptions and commit/version identifiers for reproducibility.

Then call `normalize_freqtrade_report(report, checks=PromotionChecks(...))` with the parsed JSON object and independently evidenced Arb Lab validation results.

## Candidate gate

A report is eligible for **human review only** when all are true:
- at least the configured minimum closed trades (default 100);
- maximum drawdown no greater than the configured ceiling (default 10%);
- profit factor at least 1.10;
- out-of-sample validation verified;
- walk-forward validation passed;
- adverse-cost stress passed;
- PAPER/shadow validation passed.

Missing or ambiguous report metrics fail closed. Multiple strategies require an explicit strategy name. The adapter marks `executionAllowed: false` on every result.

## Important caveats

Freqtrade's backtest includes its configured fees, but a backtest is not a fill simulator. Add realistic spread, slippage, funding/borrow, liquidity, latency and market-impact stress in Arb Lab's independent validation. Verify the exact Freqtrade version and exported schema before normalizing reports from a new release. Human review is not an approval to trade.
