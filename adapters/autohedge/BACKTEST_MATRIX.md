# Multi-market fixed-strategy backtest matrix

Run from the repository root:

```bash
python -m adapters.autohedge.backtest_matrix
```

Defaults are BTCUSDT, ETHUSDT, BNBUSDT, SOLUSDT, XRPUSDT across 1h, 4h and 1d candles, starting at 2018-01-01 UTC and paginating Binance's public Spot klines in batches of at most 1,000 until the latest completed candle (or the 100,000-candle safety cap). Each market is fetched sequentially with a small pause between pages to avoid unnecessary request bursts. Binance listing dates differ; the report records the actual first and last candle for each market.

A smaller smoke run:

```bash
python -m adapters.autohedge.backtest_matrix --symbols BTCUSDT,ETHUSDT --intervals 1h,4h --start-date 2024-01-01 --limit 500 --output data/smoke-matrix.json
```

The `--limit` option is a per-market maximum total candle count, not the Binance page size. Use `--start-date YYYY-MM-DD` to choose another UTC starting point. The version 10 JSON report retains failed markets, full-period metrics, separate in-sample and out-of-sample metrics, period-matched buy-and-hold comparisons, fee/slippage assumptions and the exact requested configuration. A failed fetch is never converted into a zero return. Each pair/timeframe is a separate hypothetical portfolio starting with the configured initial cash.

## Evaluation methodology

The chronological split is 70% in-sample and 30% out-of-sample. Each segment starts with independent configured capital. The report records each segment's actual first and last candle. Buy-and-hold is calculated separately over exactly the same candles as its corresponding strategy segment, with the same fee and slippage assumptions; do not compare a holdout strategy return against a full-history benchmark.

For the out-of-sample segment, EMA/RSI indicators retain prior-candle warm-up, but the strategy's in-position state is reset at the chronological boundary. This prevents a pre-holdout position from being mistaken for an open position in the independently initialized holdout portfolio. The ranking is descriptive only and sorted by out-of-sample net return, then lower out-of-sample maximum drawdown. It also reports the matching out-of-sample buy-and-hold return and trade count.

Three fixed-rule research candidates are evaluated side-by-side. Each candidate now receives its own identical chronological 70/30 holdout, period-matched buy-and-hold benchmark, independent starting capital, and separate out-of-sample ranking; the legacy top-level holdout/ranking fields remain EMA aliases for compatibility. Candidates are not ranked against each other using different dates or cost assumptions. The candidates are: the existing EMA20/50/200 + RSI momentum baseline; a Donchian breakout (20-bar prior high entry, 10-bar prior low exit); and an RSI mean-reversion rule (RSI14 <=30 entry, RSI14 >=55 exit, with a close-above-SMA200 entry filter and close-below-SMA200 protective exit). These parameters are declared before evaluation and are not optimized on the holdout. In addition to the single 70/30 holdout, version 5 runs five consecutive rolling-origin test folds for each candidate after a 50% initial-history/warm-up period. Each fold computes indicators only through its own end date, uses earlier candles for indicator warm-up, resets the strategy position and starts with independent capital. The report gives each fold's date range and period-matched buy-and-hold result, plus equal-weight mean/median fold returns, profitable-fold count, trade-weighted win rate and worst fold drawdown. These are descriptive independent-fold statistics, not a compounded account curve. If there are too few candles after the 200-candle EMA warm-up to form five test folds of at least three bars, the report marks walk-forward as `insufficient_history` rather than fabricating zero returns. Version 5 additionally reruns each candidate's same fixed rules and folds under baseline costs (0.10% fee and 5 bps slippage per side), moderate costs (0.10% fee and 10 bps slippage), and stressed costs (0.15% fee and 20 bps slippage). Only execution-cost assumptions change; signals and strategy parameters remain fixed. These are illustrative stresses, not exchange-specific execution estimates. A chronological holdout or rolling walk-forward result is not proof of future performance. Review each candidate's trade count, win rate, profit factor, drawdown, cost sensitivity and matching buy-and-hold results together; do not select a strategy from return ranking alone. A candidate's rules must be frozen before examining holdout results; any later rule change requires a fresh untouched evaluation period.

## Safety and limitations

This runner uses only public market data. The breakout and mean-reversion candidates are research hypotheses, not optimized or approved trading strategies. It does not access an account, wallet, private key, or order endpoint. Fees and slippage are estimates; spread, market impact, latency, partial fills, liquidity and taxes are not modeled. It does not change AutoHedge's Director-to-Execution-Agent handoff, the Execution-Agent, its prompt, or its order-generation flow.


## Parameter sensitivity diagnostics

Version 7 evaluates three predeclared nearby parameter profiles for each of the
three strategy families on the same chronological holdout candles. EMA profiles
vary the fast/medium/slow periods; Donchian profiles vary entry/exit lookbacks;
RSI profiles vary entry/exit thresholds and the trend filter period. Every
profile uses the same holdout dates, starting cash, fees and slippage.

The report includes every profile's net return, maximum drawdown, trade count
and profit factor, plus descriptive mean/median and positive-profile counts.
No profile is selected or promoted. Because all variants reuse the same
holdout, this is a sensitivity diagnostic, not independent validation; choosing
parameters from these results would contaminate the holdout. A future parameter
change requires a fresh untouched evaluation period. This stage does not alter
the Director-to-Execution-Agent handoff or order-generation flow.


## Version 8 — market-regime and trade diagnostics

Version 8 adds trade-level diagnostics to every candidate's full-period and
chronological holdout results. Each trade is attributed to the market regime
known at the prior completed candle close, before its next-open entry. Regimes
use a fixed 20-bar close-to-close return threshold (3%) for uptrend/downtrend
versus range, and a 14-bar ATR/close threshold (1.5%) for high versus normal
volatility. The thresholds are descriptive, fixed in advance and not optimized
as trading filters.

For every trade, the report adds entry regime, holding-bar count, candle-range
maximum adverse excursion (MAE) and maximum favorable excursion (MFE). MAE/MFE
exclude the exit candle unless the trade exits at the final completed close;
this avoids using unknown price movement after an open/intrabar exit. It
also reports the fraction of candles spent in each regime, then aggregates
net P&L, win rate, average winner/loser, profit factor, holding time, MAE/MFE
and sample warnings by entry regime and exit reason. Full-period and
holdout diagnostics are separate. Holdout trade simulation starts with
independent capital and strategy state, and its regime labels still use
pre-holdout candles for warm-up.

Regime labels at the beginning of a series are marked
`insufficient_history`. MAE/MFE are estimates from candle highs/lows, not
tick-level paths. The engine cannot infer exact intrabar order, and these
diagnostics do not model spread, market impact, partial fills, liquidity or
latency. Small samples are flagged (fewer than 30 trades); no regime is
promoted as a profitable filter based on these summaries.

The research inspirations are deliberately scoped: Freqtrade-style
lookahead/indicator validation and trade analysis; quant-trading-style
hypothesis testing; and riskfolio-style portfolio analytics deferred until
strategy-level evidence is credible. CCXT and HowTrader are reserved for
future read-only data normalization and event-integrity work. No external
execution engine or live exchange gateway is imported.

This version does not modify AutoHedge's Director, its handoff to the
**Execution-Agent**, the Execution-Agent prompt, or its order-generation
process. It does not enable live trading, account access, wallet access or
private-key handling.


## Version 9 — MACD momentum research candidate

Version 9 adds a fourth fixed-rule candidate inspired by the momentum research
examples catalogued in quant-trading: MACD (12, 26, 9) crossover with a
200-bar simple-moving-average trend filter. A LONG proposal requires a
bullish MACD/signal-line cross while the completed close is above the trend
average. An open research position exits on a bearish cross or a completed
close below the trend average. Signals are generated at completed candle close
and simulated at the next candle open, matching the other candidates.

The candidate is included in the same 70/30 chronological holdout, period-
matched buy-and-hold comparison, five-fold expanding-history walk-forward,
baseline/moderate/stress cost scenarios, entry-regime trade diagnostics and
descriptive parameter sensitivity. Three nearby MACD profiles are predeclared
for sensitivity reporting only. All profiles reuse the same holdout and cannot
be used to select a winner.

The MACD candidate is a hypothesis, not a performance improvement claim. It
adds another research comparison, not another execution path. The full
candidate set must be judged by net results after costs, trade sample size,
drawdown, fold consistency, regime coverage and comparison with buy-and-hold.
No strategy is promoted based on in-sample fit or a reused holdout.

This version does not modify AutoHedge's Director, its handoff to the
**Execution-Agent**, the Execution-Agent prompt, or its order-generation
process. It does not enable live trading, account access, wallet access or
private-key handling.


## Version 10 — Bollinger-band breakout research candidate

Version 10 adds a fifth fixed-rule candidate inspired by Bollinger-band and volatility-breakout examples catalogued in quant-trading. The rule enters when a completed close breaks above the upper Bollinger band calculated from the prior 20 completed closes, with a 200-bar SMA trend confirmation. It exits when a completed close falls below the prior middle band or the SMA trend filter. Signals are simulated at the next candle open, matching the other candidates.

Three predeclared nearby profiles (15/2.0/150, 20/2.0/200, and 25/2.2/250 for band period / standard-deviation multiplier / trend period) are included in descriptive parameter sensitivity. The candidate receives the same chronological holdout, period-matched buy-and-hold comparison, walk-forward folds, cost stresses and lagged regime trade diagnostics. This is a new research hypothesis, not a performance improvement claim. The reused holdout is not used to select a profile.

No changes are made to AutoHedge Director, its handoff to the **Execution-Agent**, the Execution-Agent prompt, or its order-generation process. No live trading or account access is enabled.


## Version 11 — statistical validation and multiple-testing control

Version 11 attaches a trade-level expectancy diagnostic to every strategy's independent chronological holdout. It estimates mean net trade P&L, a 95% confidence interval and an approximate two-sided p-value using a Newey-West heteroskedasticity/autocorrelation-consistent variance estimate with Bartlett weights. The normal approximation is explicitly a screening aid; trade outcomes can be non-stationary and dependent, and the sample is not guaranteed to be representative. A positive expectancy screen is withheld below 30 holdout trades and requires the lower confidence bound to exceed zero.

The report then applies Benjamini-Hochberg false-discovery-rate adjustment across the full family of evaluated strategy × market/timeframe tests. The adjusted q-value and post-adjustment screen are descriptive safeguards against selecting a lucky result from many comparisons. They do not prove future profitability, correct data snooping from prior development, remove regime shifts, or compensate for unmodeled spreads, market impact, latency, partial fills, liquidity and taxes. No candidate is promoted to execution by these statistics.


## Version 12 — portfolio risk diagnostics

Version 12 adds Riskfolio-Lib-inspired descriptive portfolio analytics across symbols sharing the same candle interval. For each strategy and interval, the runner aligns independent holdout equity curves on common candle timestamps and reports an equal-weight portfolio alongside a capped inverse-volatility weighting illustration. It also reports the asset correlation matrix, annualized volatility estimate, maximum drawdown and empirical 95% CVaR. The inverse-volatility cap defaults to 40% per asset.

These weights are calculated retrospectively from the same holdout sample being described. They are not out-of-sample weights, an optimiser recommendation, or evidence that allocation improves returns. The module deliberately avoids adding a solver or searching allocations for the best historical result. Missing common timestamps or insufficient assets produce an explicit insufficient-data status. Strategies with weak or statistically unsupported results remain research-only; portfolio weighting cannot create alpha. No order routing, wallet access, live allocation or AutoHedge execution changes are included.


## Phase 17 — read-only cross-exchange data intelligence

Run a point-in-time public quote comparison from the repository root:

```bash
python -m adapters.autohedge.cross_exchange_data --symbol BTCUSDT --output data/btc-cross-exchange.json
```

The module queries public Binance Spot, Coinbase Exchange and Kraken ticker endpoints for explicitly mapped USDT pairs. It normalizes bid/ask/last prices, calculates quoted spread and deviation from the cross-venue median, records failed venues, and flags wide spreads or outlier quotes. A result with fewer than two responding venues is explicitly marked insufficient. Unsupported product mappings are rejected rather than guessed. The module does not import CCXT or expose private exchange methods; it follows CCXT's unified-market-data concept using narrow public-only HTTP requests.

Source timestamps are retained only where the venue provides one. The local observation time is not treated as proof of upstream feed freshness. This is a market-data quality diagnostic, not executable arbitrage: depth, fees, latency, market impact, transfer costs and venue-specific trading restrictions are not modeled. It must not be used to create or route orders. AutoHedge Director-to-Execution-Agent handoff and all execution code remain untouched.
