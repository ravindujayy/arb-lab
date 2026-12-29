# External Quant Repository Audit and Integration Plan

Date: 2026-12-28
Target branch: `integration/three-frameworks-paper`
Scope: research, data quality, backtesting, diagnostics and portfolio risk only.

## Non-negotiable architecture constraint

Preserve the AutoHedge Director -> **Execution-Agent** handoff, the Execution-Agent itself, its prompt, and its order-generation process exactly. Do not remove, replace, bypass, reorder or silently modify execution logic. This audit does not authorize live trading, exchange credentials, wallet access, private-key handling or order submission. Keep `main` untouched and PR #31 in draft until separately approved.

## Executive assessment

These nine repositories are not nine independent alpha engines. They serve different purposes:

- Research/backtesting methodology: Freqtrade and selected scripts from quant-trading.
- Exchange market-data abstraction: CCXT.
- Portfolio-level risk and allocation: Riskfolio-Lib.
- Full trading platforms with their own execution stacks: StockSharp and HowTrader.
- Resource directories rather than deployable engines: EliteQuant and Quant-Developers-Resources.
- Newsletter landing repository rather than a code library: sunday-quant-scientist.

The best path is to borrow validated research methods and isolated analytics, not combine multiple live trading engines. More frameworks or indicators do not automatically create an edge.

## Repository-by-repository findings

### 1. Freqtrade — https://github.com/freqtrade/freqtrade

**What it offers:** A mature Python crypto-bot codebase with historical backtesting, dry-run, strategy parameter optimisation (Hyperopt), FreqAI adaptive modelling, trade analysis, and dedicated lookahead/recursive-indicator analysis. Its README lists Binance Spot support and warns users to understand dry-run behaviour before risking capital.

**Useful ideas for Arb Lab:**
- Add explicit lookahead-bias checks and recursive-indicator stability checks to strategy CI.
- Expand trade-level diagnostics and compare strategy returns against matched baselines.
- Use walk-forward and cost-aware evaluation around any parameter research.
- Treat FreqAI as a later research benchmark, not an automatic strategy upgrade.

**Do not import:** Its complete bot runtime, exchange order lifecycle, wallet/account configuration, Telegram control or execution engine. Those would duplicate and potentially interfere with the existing architecture and the preserved AutoHedge Execution-Agent flow.

**Decision:** Adopt selected validation concepts and test patterns; do not embed Freqtrade as a second trading bot.

### 2. quant-trading — https://github.com/je-suis-tm/quant-trading

**What it offers:** A collection of research scripts covering momentum/technical indicators, MACD, Bollinger patterns, breakouts, RSI, pair trading/cointegration, options and quantamental experiments.

**Important limitation:** Its README explicitly says many examples assume frictionless trading without slippage, surcharges or illiquidity. That makes raw historical returns unsuitable as evidence of a tradable edge.

**Useful ideas for Arb Lab:**
- Add selected hypotheses as isolated research candidates only: volatility breakout, Bollinger regime/pattern, and cointegration/pairs diagnostics where the instruments and market structure support them.
- Rebuild candidates using Arb Lab's completed-candle, next-bar execution convention and identical fees/slippage.
- Require a minimum sample size, parameter freeze, untouched holdout and matched benchmark before promotion.

**Do not copy results or assume profitability.** Review each script, dependencies and license before adapting any implementation.

**Decision:** Research idea library, not a production dependency.

### 3. CCXT — https://github.com/ccxt/ccxt

**What it offers:** A unified JavaScript/TypeScript/Python and other-language API across 100+ exchanges, with public/private REST and WebSocket methods and normalized market data.

**Useful ideas for Arb Lab:**
- A future read-only market-data adapter for cross-exchange OHLCV, ticker, market metadata and data-quality comparison.
- Normalize exchange symbols, timestamps, precision metadata and rate-limit handling behind a provider interface.
- Cross-venue price/volume consistency checks, with explicit source provenance.

**Important boundary:** For the current Binance Spot research matrix, the existing direct public Binance client is sufficient. Adding CCXT now would add dependency and normalization work without necessarily improving the existing data. If added later, expose public market-data methods only; do not enable private account, order or withdrawal methods.

**Decision:** Defer until multi-exchange research or a measurable data-quality need exists.

### 4. Riskfolio-Lib — https://github.com/dcajasn/Riskfolio-Lib

**What it offers:** Python portfolio optimisation built around CVXPY/Pandas, including risk parity and many downside/tail/drawdown risk measures such as CVaR, CDaR and related measures.

**Useful ideas for Arb Lab:**
- Portfolio-level exposure and allocation research across symbols/strategies.
- Compare equal-weight allocation with risk-budgeted and risk-parity alternatives.
- Add tail-risk constraints (CVaR/expected shortfall), drawdown-aware constraints and correlation concentration reporting.
- Estimate covariance and risk inputs using training data only, then freeze weights before holdout evaluation.

**Important limitation:** Portfolio optimisation does not create alpha. No optimiser should be allowed to amplify weak or negative strategy returns. Expected returns and covariance estimates are unstable, especially with a small number of crypto assets and short histories.

**Decision:** High-value future research module, but only after strategy-level candidates demonstrate repeatable net performance and adequate trade samples.

### 5. StockSharp — https://github.com/StockSharp/StockSharp

**What it offers:** A broad C# trading platform with market connectors, visual strategy design, data storage/loading (Hydra), charting, strategy testing and live trading APIs.

**Useful ideas for Arb Lab:** Data cataloguing, reusable market-data storage, explicit strategy-test reports and connector abstraction.

**Why not integrate its runtime:** It is a separate C# platform with its own order and broker connector stack. Arb Lab is currently a TypeScript/Python research system; adding StockSharp would substantially increase operational complexity and overlap with execution responsibilities.

**Decision:** Do not add as a dependency or execution subsystem. Borrow data-management and testing concepts only if a concrete gap appears.

### 6. EliteQuant — https://github.com/EliteQuant/EliteQuant

**What it offers:** A curated directory of quantitative trading platforms, libraries, models, data sources and educational resources. It is not itself a unified trading engine.

**Useful ideas:** Discovery index for future research candidates (for example, established backtesting, factor-analysis and performance-analysis libraries).

**Decision:** Reference catalogue only. Evaluate any linked project independently for maintenance, API fit, licence, testability and compatibility before adoption.

### 7. Quant-Developers-Resources — https://github.com/cybergeekgyan/Quant-Developers-Resources

**What it offers:** An educational/resource collection covering probability, statistics, stochastic processes, econometrics, volatility, Monte Carlo, machine learning, portfolio optimisation, market microstructure and risk.

**Useful ideas for Arb Lab:** Use as a research checklist for model validation, volatility estimation, Monte Carlo uncertainty, data quality and market microstructure assumptions.

**Decision:** Knowledge/reference material, not runtime code or an alpha source.

### 8. sunday-quant-scientist — https://github.com/quant-science/sunday-quant-scientist

**What it offers:** The repository README is a newsletter landing page and signup link; it does not expose a quant strategy library or backtesting engine.

**Decision:** No code integration. It may be a reading source, but it should not be represented as an algorithmic trading framework.

### 9. HowTrader — https://github.com/51bitquant/howtrader

**What it offers:** A Python crypto quantitative trading framework forked from vn.py, including event-driven gateways, Binance Spot/USDT gateways, CTA strategies, TradingView webhook support, data management/recording and risk-manager components.

**Useful ideas for Arb Lab:** Event-driven market-data ingestion, data recording, reconnect handling, order/trade event sequencing, Decimal-based precision and separation of data capture from strategy research.

**Important boundary:** The repository includes live exchange gateway and trading configuration instructions, including Spot API credentials and trading permissions. Do not import its live gateway, webhook-to-order flow, order manager or execution runtime. These overlap with the protected AutoHedge execution architecture and are outside the current paper/research scope.

**Decision:** Borrow data-recorder and event-integrity concepts only; no gateway or order-path integration.

## Recommended integration order

### Priority A — immediate research-quality improvements

1. **Trade-level diagnostics:** For each trade, capture entry/exit timestamps, side, holding period, gross/net P&L, fees, slippage estimate, MAE/MFE, exit reason and strategy/version.
2. **Market-regime attribution:** Label each completed candle using predeclared, lagged features: trend strength/slope, realised volatility, ATR percentile, range/trend state and volume regime. Attribute trades to the regime known at entry; never classify a trade using future candles.
3. **Robustness checks inspired by Freqtrade:** Lookahead-bias checks, recursive indicator stability, missing/duplicate candle checks, timestamp continuity, and parameter/seed sensitivity.
4. **Failure analysis:** Report whether losses cluster by symbol, timeframe, regime, volatility, trade duration, entry/exit rule or execution-cost assumption.
5. **Statistical uncertainty:** Report trade counts and confidence intervals/bootstrapped uncertainty where appropriate. Avoid declaring an edge from a handful of trades.

### Priority B — strategy research after diagnostics

- Add selected quant-trading hypotheses as new, versioned, isolated strategies.
- Keep signal generation deterministic and based only on completed candles.
- Use identical market dates, costs, position sizing and matched benchmarks for every candidate.
- Freeze strategy rules before an untouched final evaluation period.
- Include realistic fees, slippage, spread and conservative fill assumptions where data supports them.

### Priority C — portfolio-level research

- Only after a strategy has credible out-of-sample net performance, test Riskfolio-style allocation across assets/strategies.
- Compare equal-weight, risk-parity and downside-risk-constrained allocations.
- Estimate all portfolio inputs using training windows only and evaluate weights on later untouched windows.
- Preserve the existing account/ledger boundaries and 1% maximum proposed risk policy.

### Deferred

- CCXT multi-exchange adapter until multi-venue data is needed.
- StockSharp and HowTrader execution/platform runtimes: not integrated.
- EliteQuant, Quant-Developers-Resources and Sunday Quant Scientist: reference material only.

## Acceptance gates before any strategy is considered a candidate

A strategy must pass all of the following before even paper-candidate promotion:
- No lookahead or timestamp leakage.
- Adequate number of independent trades and coverage across multiple market regimes.
- Positive net expectancy after realistic costs, not just positive gross return.
- Performance compared with matched buy-and-hold and cash benchmarks.
- Stable results across walk-forward windows and reasonable cost stress.
- Drawdown and tail risk within predeclared limits.
- No single symbol, fold or parameter profile responsible for nearly all returns.
- A final untouched evaluation period not used for parameter selection.

Passing these gates is still not proof of future profitability and does not authorize live execution.

## Current Version 7 context

The latest Version 7 study tested 15 Binance Spot symbol/timeframe configurations and three strategy families. Reported average holdout returns were negative for EMA trend (-6.78%), Donchian breakout (-6.25%) and RSI mean-reversion (-0.90%). RSI was least negative, but its holdout sample was only 149 trades. The nine predeclared parameter profiles were evaluated on the same holdout, so their results are descriptive sensitivity analysis, not independent validation.

This evidence argues for diagnosis and data/model validation before adding more indicators or tuning parameters.

## Explicit non-change statement

This audit adds no exchange execution capability. It does not modify AutoHedge's Director, its handoff to the **Execution-Agent**, the Execution-Agent prompt, the Execution-Agent itself, or its order-generation process. No live orders, wallet/private-key connections or main-branch changes are part of this plan.
