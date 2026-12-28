# Nine-repository quant integration plan

This branch is the integration workspace for the nine repositories supplied for Arb Lab. It is intentionally not merged into `main`.

## Design rule

Arb Lab remains the system of record. External projects provide market data, candidate strategies, research, backtests or portfolio analytics. They do not become competing order managers.

The existing Director-Agent must retain its handoff to the **Execution-Agent**, which generates trade orders. Do not remove, replace, bypass or silently rewrite that handoff. Strategy-quality work may improve research and risk context supplied to the Director, Quant, Risk and Sentiment agents; it must not change the execution-agent prompt or its wiring without an explicit separate decision.

## Repository-by-repository integration

| Upstream repository | Intended role in Arb Lab | Integration form | Status in this branch |
|---|---|---|---|
| `ccxt/ccxt` | Normalized exchange market data and later exchange metadata comparison | Isolated Python quant-stack service; public OHLCV only initially | Implemented in `adapters/quant-stack`; deployment still required |
| `dcajasn/Riskfolio-Lib` | Historical portfolio risk allocation using CVaR | Same isolated Python service; returns in, suggested weights out | Implemented as research-only endpoint; not yet connected to an Arb Lab portfolio ledger |
| `freqtrade/freqtrade` | Strategy research, historical data handling, backtesting, hyperparameter search and FreqAI experiments | Separate pinned Python runner exports JSON; isolated report normalizer and candidate gate | Report normalizer and CI tests implemented; Freqtrade runner/runtime not deployed |
| `je-suis-tm/quant-trading` | Candidate pair-trading, statistical-arbitrage, momentum and mean-reversion research | Selectively port strategies into Arb Lab's existing backtest contract | Pairs baseline implemented; further strategies require code review and realistic cost model |
| `51bitquant/howtrader` | Event-driven strategy and backtest research | Separate Python runner exports native CTA statistics; isolated normalizer and candidate gate | Statistics normalizer and CI tests implemented; Howtrader runtime not deployed |
| `StockSharp/StockSharp` | Optional cross-asset market-data and strategy research where a required venue is unsupported elsewhere | Separate .NET service only if a measured data/connectivity gap justifies it | Deferred due to runtime and language overhead |
| `EliteQuant/EliteQuant` | Quant research reading list and reference map | Curated knowledge, no runtime dependency | Reference only |
| `cybergeekgyan/Quant-Developers-Resources` | Quant engineering, statistics, time-series and risk reference material | Curated knowledge, no runtime dependency | Reference only |
| `quant-science/sunday-quant-scientist` | Practical educational notebooks and research patterns | Selectively reproduce tested methods in Arb Lab | Reference only |

## Implemented quant-stack API

The Python service is at `adapters/quant-stack/`.

- `GET /health`
- `POST /v1/market/snapshot` — CCXT public OHLCV, completed candles only.
- `POST /v1/portfolio/optimize` — Riskfolio-Lib historical CVaR minimum-risk weights.
- `POST /v1/strategies/pairs-backtest` — rolling OLS/z-score pairs research with explicit fees, slippage and borrow.

Arb Lab exposes the service through:

- `GET /api/quant-stack/status`
- `POST /api/quant-stack/market/snapshot`
- `POST /api/quant-stack/portfolio/optimize`
- `POST /api/quant-stack/strategies/pairs-backtest`

Set server-side secrets:

- `QUANT_STACK_ADAPTER_URL`
- `QUANT_STACK_ADAPTER_API_KEY`

Set `QUANT_STACK_API_KEY` in the adapter service to the same secret. Use private HTTPS in deployment. Do not place credentials in the frontend or commit them.

## Freqtrade report validation

The isolated report normalizer is in `adapters/freqtrade/`. It consumes a parsed Freqtrade JSON backtest report; it does not run Freqtrade itself. A separate pinned Freqtrade environment must produce and retain the original export, strategy source, sanitized config, data range, timeframe, exchange, fee assumptions and version identifiers.

The normalizer reports trade count, win rate, net profit, max drawdown and profit factor. It only marks a candidate eligible for **human review** if the configured trade-count, drawdown and profit-factor thresholds pass and independently evidenced out-of-sample, walk-forward, adverse-cost stress and PAPER/shadow checks all pass. Missing metrics fail closed. Every result has `executionAllowed: false`. It is not connected to the Director or Execution-Agent yet.

## Howtrader statistics validation

The isolated adapter is in `adapters/howtrader/`. It consumes the dictionary returned by Howtrader's CTA `BacktestingEngine.calculate_statistics()` and normalizes trade count, test duration, total/annual return, max drawdown percentage, Sharpe, net PnL, commission, slippage and turnover. It does not install or run Howtrader, and does not connect its CTA live engine, TradingView webhook listener or exchange credentials. Howtrader's native statistics do not include profit factor, so the adapter does not invent one. Candidate eligibility for human review requires the configured trade-count, duration, drawdown and Sharpe thresholds plus independent out-of-sample, walk-forward, adverse-cost stress and PAPER validation. Every result has `executionAllowed: false`.

## Strategy quality and drawdown controls

The first Quant Trading-derived strategy baseline is a rolling OLS/z-score pairs backtest. It applies a close-time decision to the next bar, charges estimated turnover costs and borrow, and reports net return, estimated costs, max drawdown, annualized Sharpe/Sortino, win rate and exposure. It does not prove cointegration or model order-book fills; those remain mandatory validation layers.

All candidate strategies must pass the same evaluation pipeline before being promoted:

1. Verify symbol, venue, candle timestamps and data completeness.
2. Exclude unfinished candles and prevent look-ahead/data leakage.
3. Include venue-specific fees, spread, slippage, funding, borrow, gas, latency and liquidity where applicable.
4. Use chronological train/validation/test splits and walk-forward evaluation.
5. Include out-of-sample results, trade count, exposure, turnover, profit factor, expectancy, Sharpe/Sortino, max drawdown, tail loss and capacity.
6. Run parameter and cost sensitivity; reject fragile strategies whose edge disappears under modest adverse assumptions.
7. Test across market regimes and correlated assets; avoid counting highly correlated strategies as independent diversification.
8. Keep candidate allocations as recommendations. Arb Lab's existing hard risk limits, exposure limits, circuit breakers and pause controls remain authoritative.
9. Promote only after reproducible PAPER/shadow evidence. Keep a versioned rollback path.

A higher gross win rate is not the objective. The objective is durable net expectancy with controlled drawdown after realistic costs.

## Important limits

- CCXT's unified API does not guarantee every exchange exposes identical symbols, candle histories, precision, market types or rate limits.
- Riskfolio weights are historical optimization outputs, not forecasts or guaranteed allocations. Use only synchronized, sufficiently long returns.
- Freqtrade and Howtrader must run isolated from Arb Lab's own order path. Do not let their live execution or exchange credential systems become a second executor.
- Freqtrade's configured backtest fees do not guarantee realistic fills; independent spread, slippage, funding, liquidity and market-impact stress remain necessary.
- Quant Trading scripts must be audited for look-ahead bias and frictionless assumptions before reuse.
- StockSharp is a substantial .NET subsystem and should be justified by a real venue/data need.
- The three knowledge repositories are not executable trading engines.
- The previous TradingAgents, Vibe-Trading and AutoHedge adapters are not considered deployed merely because their code exists. They need their own runtime, credentials, health checks and end-to-end staging validation.
- AutoHedge's Director-to-Execution-Agent handoff and order-generation behavior must remain intact.

## Acceptance gate

No repository is called "working" until its runtime is deployed, health-checked, called with real inputs, and its output is validated in Arb Lab. No strategy is called profitable until its net-of-cost out-of-sample and PAPER evidence is reproducible. No live trading or wallet signing is enabled by this integration branch.


## Unified strategy candidate evaluation

The engine-agnostic gate is implemented in `server/integrations/strategyEvaluation.ts`, with deterministic tests in `tests/strategyEvaluation.test.ts`. It accepts a normalized evidence contract from independent backtest/report adapters; it does not run an engine, create signals, write to the paper ledger or submit orders.

All return and drawdown fields use **fractions** (for example, `0.10` means 10%), avoiding ambiguous percentage-point comparisons. The default review policy requires at least 100 trades and 30 test days, positive net return after costs, maximum drawdown no greater than 10%, and Sharpe of at least 0.75. Profit factor is checked against 1.10 only when a source actually supplies it.

Every candidate must also explicitly evidence costs included, chronological out-of-sample validation, walk-forward validation, adverse-cost stress, PAPER/shadow validation, no-lookahead verification and completed-candle-only data. Missing or invalid evidence fails closed. An eligible result means **eligible for human review only**; `executionAllowed` is always `false`. Its score is a transparent ranking aid, not a probability or profit forecast.

This evaluator is not yet wired into the Director-Agent or Execution-Agent. Any later integration must preserve the Director → Execution-Agent handoff, retain Arb Lab's existing hard risk limits and circuit breakers, and keep final order generation exclusively with the Execution-Agent.


### Research-engine candidate adapters

`server/integrations/strategyCandidateAdapters.ts` maps the research-only output contracts from the rolling-OLS pairs backtest, Freqtrade report normalizer and Howtrader statistics normalizer into the shared evaluator's fraction-based evidence schema. Percentage-point returns and drawdowns are divided by 100 exactly once at this boundary.

The adapters reject reports with an unexpected mode or any execution-capable flag. Missing metrics are errors, not zeroes or estimated values. Freqtrade's normalizer does not guarantee a Sharpe ratio or sample duration, so a separately computed Sharpe and explicit sample-day metadata are required. Howtrader duration is taken from its reported `totalDays`; its missing profit factor remains absent. Walk-forward evidence is no longer accepted as a free-form boolean: the adapter requires a passing `CHRONOLOGICAL_WALK_FORWARD_RESEARCH_ONLY` report whose candidate ID, strategy version and summed test duration exactly match the candidate being adapted. It also checks the report mode, execution-disabled flag, minimum fold count, fold results and trade-count consistency, then derives `walkForwardPassed` from that report. Other validation attestations remain separate and must be backed by retained evidence; the adapter does not infer them.

These are pure data adapters only. They are not yet wired to the Director-Agent, signal gateway, paper ledger or Execution-Agent.


### Paper ledger evidence collector

A read-only collector is implemented in `server/integrations/paperValidationEvidence.ts`. It consumes a snapshot shaped like the existing FrameworkPaperStore read model and derives per-framework closed-trade counts, realized net PnL, profit factor where computable, sample duration and realized-equity drawdown. It matches BUY/SELL records chronologically and excludes open positions and unmatched exits from completed-trade counts. The existing SELL realized-PnL field is used because the paper store already subtracts entry and exit fees there.

This is deliberately a **ledger-quality diagnostic**, not proof that a strategy is ready for promotion. The current ledger does not persist exact strategy ID/version on trades, daily equity snapshots, spread/slippage/market-impact, funding/borrow costs or exchange fill records. Therefore the report sets Sharpe to null, marks those evidence dimensions missing, and always returns `eligibleForHumanReview: false` and `executionAllowed: false`. It also flags a history at the 2,000-record retention cap and unmatched entry/exit records.

The collector is not yet wired to an HTTP endpoint or the candidate evaluator. That integration requires a trusted server-side evidence store with immutable report IDs and strategy-version attribution; client-supplied booleans must never be accepted as proof. It does not modify the paper ledger, create signals or orders, or change the Director → Execution-Agent handoff.


The paper store has now been extended compatibly for new records: each new BUY position/trade and its eventual SELL carries the originating signal ID, strategy ID, strategy version and timeframe. Existing persisted records remain readable and are explicitly grouped as legacy/unattributed; no history is fabricated or rewritten. Mark-to-market cycles also persist one latest account-equity point per UTC day (up to 3,650 days), and the evidence endpoint returns those account-level snapshots. The endpoint exposes up to the full 2,000-trade retention window rather than truncating it to 500. Account-level daily equity is not misrepresented as strategy-level Sharpe evidence.


### Paper ledger matching integrity

The evidence collector now uses collision-safe tuple encoding for source/strategy identity and requires an exact BUY/SELL quantity match (with a small floating-point tolerance) before counting a completed round trip. A mismatched or partial SELL remains unmatched rather than being incorrectly paired with an entry. This matches the current paper store's full-position close behavior; if partial closes are introduced later, the ledger and collector must be upgraded to track remaining quantities explicitly before those records can count as completed trades.


### Assumption-based execution-cost stress

A standalone, pure research calculator is implemented in `server/integrations/executionCostStress.ts`. It applies explicit per-side slippage and market-impact assumptions, half-spread on entry and exit, and conditional adverse funding (perpetuals) or borrow (short margin) estimates. A configurable stress multiplier scales all estimated friction. The report recalculates net PnL, profit factor and chronological drawdown after those costs.

Inputs are deliberately explicit and validated; missing, negative or non-finite assumptions/trade fields fail closed. Spot trades are not charged funding or borrow. Every result is labelled `ASSUMPTION_BASED_COST_STRESS_ONLY`, carries the exact assumptions used, states its limitations and has `executionAllowed: false`. These estimates are not exchange fills, measured spreads, verified funding rates or an order-book market-impact simulation. The calculator is not connected to the paper ledger, signal intake, Director-Agent or Execution-Agent. Tests run in the dedicated `Execution Cost Stress Research` workflow.


### Chronological walk-forward validation

A pure validator is implemented in `server/integrations/walkForwardValidation.ts`, with tests in `tests/walkForwardValidation.test.ts`. It accepts explicit UTC train/test boundaries and timestamped closed research trades. Each trade is attributed by its exit timestamp to exactly one test window; training-window and out-of-window trades are rejected rather than silently included. Test windows must be chronological and non-overlapping, and each fold must have valid train-before-test boundaries.

Each test fold is evaluated independently with the assumption-based spread, slippage, impact, funding and borrow stress calculator. The report retains per-fold trade count, test duration, stressed net PnL/return, estimated costs and drawdown. Defaults require at least three folds, ten closed trades per fold, drawdown no greater than 10%, and positive mean fold return after stressed costs. A policy can additionally require every fold to be positive. The mean return is explicitly an arithmetic mean of independent fold returns, not a compounded portfolio return.

Important limitation: this validator does not fit or refit strategy parameters. Train boundaries are metadata; the external strategy runner must separately prove that each fold's model fitting and parameter selection used only information available before that fold's test start. This report is research-only, always has `executionAllowed: false`, and does not connect to signals, the paper ledger, Director-Agent or Execution-Agent.


## Research evidence provenance envelope

The first provenance layer is implemented in `server/integrations/researchEvidenceProvenance.ts`. It creates a canonical SHA-256 envelope binding a candidate ID/version to a strategy-source hash, runner ID/version/build hash, venue/symbol/timeframe/data range/candle count/dataset hash, and the normalized report hash. It rejects malformed hashes, invalid date ranges, empty datasets and non-finite/non-JSON report values. The envelope is explicitly `RESEARCH_EVIDENCE_PROVENANCE_ONLY` with `executionAllowed: false`; tests cover determinism and tamper detection.

Important limitation: hashing detects later modification but does not authenticate the runner or prove that a dataset/source was genuinely used. Runner identity and source/data provenance remain claims until a restricted authenticated ingestion path and independently attested runner are deployed. This module is not connected to Director-Agent, Execution-Agent, order generation, strategy promotion or live trading.

## Authenticated evidence ingestion and append-only storage

`server/integrations/researchEvidenceStore.ts` adds a server-only runner registry loaded from `RESEARCH_RUNNER_KEYS_JSON` (JSON map of runner ID to a random secret of at least 32 characters). `POST /api/research/evidence` requires a matching Bearer token and runner ID; with no configured keys, ingestion fails closed. Authenticated reports are validated, hashed, and written as create-only files named by their record hash. Existing records are never overwritten; reads verify both report and record integrity. Read-only endpoints are `GET /api/research/evidence` and `GET /api/research/evidence/:recordSha256`.

`RESEARCH_EVIDENCE_STORE_DIR` selects the storage directory (default `data/research-evidence`, ignored by Git). The store is append-only at the application layer, but local filesystem persistence may be ephemeral on hosted deployments and is not a substitute for durable object storage, database access controls, backups, key rotation, or independent runner attestation. Bearer authentication proves possession of a configured shared secret only; it does not prove that the claimed code or dataset was actually executed. These routes do not call the Director-Agent, Execution-Agent, order generation, strategy promotion, or live trading.


### Stored evidence → candidate evaluation (fail-closed)

- `POST /api/research/evidence/:recordSha256/evaluate` loads the record from the server-side evidence store and verifies its envelope/hash before evaluation.
- The request must bind the exact `candidateId`, `strategyVersion`, and `strategySourceSha256`; mismatches are rejected.
- Candidate metrics and validation assertions are read from the stored runner report's `candidateEvidence` object, not copied from the evaluation request.
- The response labels its trust level as `AUTHENTICATED_SHARED_SECRET_RUNNER_ASSERTION` and explicitly sets `independentlyVerified: false`.
- **This endpoint always forces `eligibleForHumanReview: false` and `executionAllowed: false`** until independent validation artifacts and runner/data execution attestation are implemented. It is an evidence-binding and diagnostics step, not strategy approval.
- A configured shared secret authenticates possession only. It does not prove that the claimed strategy source, dataset, or validation process actually ran.
- This endpoint is not connected to Director-Agent, Execution-Agent, order generation, strategy promotion, or live trading.


### Independent recomputation of research artifacts

- Stored evidence may include an `independentArtifacts` bundle containing the original walk-forward inputs/report, execution-cost stress inputs/report, and paper-ledger snapshot/report.
- The server recomputes walk-forward results using the existing chronological validator, recomputes cost stress from trade-level inputs, and regenerates the paper report from the supplied ledger snapshot. Stored summaries must match exactly.
- Paper attribution is checked against the exact candidate ID and strategy version, with at least one matched closed round trip and no unmatched entry/exit records.
- This is independent recomputation by the server, not independent provenance: the inputs still originate from the authenticated runner submission. A runner could fabricate both inputs and matching outputs.
- The evaluator still forces `eligibleForHumanReview: false` and `executionAllowed: false`. Train-only fitting, no-lookahead, completed-candle integrity, exchange fills and durable independent data capture remain unproven.


## Strategy fragility audit (diagnostics only)

`server/integrations/strategyFragilityAudit.ts` adds a trade-level diagnostic for recurring failure modes highlighted by bot operators and independent strategy reviews:

- **Cost erosion:** recomputes net PnL consistency from gross PnL less supplied estimated costs and reports costs relative to gross winning PnL.
- **Lucky-trade dependence:** measures the largest single winner's share of all gross winning PnL and flags excessive concentration.
- **Regime overfitting:** reports trade count and net PnL by caller-supplied regime, requiring minimum regime breadth and a minimum number of profitable regimes.
- **Data integrity:** rejects duplicate trade IDs, non-UTC/malformed timestamps, negative costs, non-finite values and inconsistent gross/cost/net arithmetic.

Default diagnostic thresholds are 100 trades, three regimes, ten trades per regime, at least two profitable regimes, and no single trade contributing more than 20% of gross winning PnL. These are configurable research defaults, not universal market truths. Regime labels must come from a documented point-in-time classifier; this module does not invent or infer them.

The audit is intentionally **not wired to order generation or candidate promotion**. It always returns `eligibleForHumanReview: false` and `executionAllowed: false`. Its input costs are estimates, not verified fills; passing the audit does not prove a durable edge, no-lookahead, independent out-of-sample performance or future profitability.


## Research evidence storage deployment

The authenticated research evidence API stores immutable, integrity-checked JSON records on the server filesystem. The store directory is selected by the server-side `RESEARCH_EVIDENCE_STORE_DIR` setting; if unset, it defaults to `data/research-evidence` under the process working directory.

For hosted deployments, configure this variable to an explicitly mounted persistent volume path. A container's writable layer or ephemeral filesystem is not durable across redeployments, restarts or instance replacement. Do not treat successful API writes as durable evidence until a restart/redeployment retention check has passed. The repository does not assume a hosting provider or provision a volume automatically; the mount and backup policy must be configured in the selected hosting environment.

Keep the volume private to the server process, restrict filesystem permissions, and include the evidence directory in a tested backup/restore procedure. Do not expose it as static web content. Evidence read/list/evaluate routes require the configured research-runner authentication and fail closed when credentials are absent.

The stored-evidence evaluation path now also recomputes an optional `independentArtifacts.fragilityAuditInput` bundle and compares it with the supplied summary. Missing, malformed or mismatched fragility evidence is reported as a rejection reason; the audit does not independently authenticate the underlying trades or regime labels. The evaluator continues to force human-review eligibility and execution permission to false.


### Market-data integrity gate

A standalone diagnostic is implemented in `server/integrations/marketDataIntegrity.ts`. It checks OHLCV shape and price consistency, duplicate and out-of-order timestamps, missing intervals, unfinished/future candles, implausible fetch clocks and live-data staleness. Live defaults fail closed on stale, open, duplicated, out-of-order or gapped candles. Historical replay can explicitly set `requireFresh=false` so old test windows are not incorrectly rejected for age; structural checks remain enabled by default.

The report is diagnostic only and always sets `executionAllowed: false`. The live OHLCV fetch boundary in `server/ai/marketData.ts` now removes only the final forming candle (which exchanges commonly include), rejects unfinished candles in earlier rows, runs this gate on completed candles before returning data to downstream consumers, and tries the next configured exchange source when a feed fails integrity. This protects consumers of that shared candle-fetch function; it does not claim that every independent data source or ticker path is covered. A later integration must place it at the shared market-data boundary and preserve completed-candle semantics. It does not create or alter orders, add a second pause manager, or change the Director → Execution-Agent order-generation handoff.


## Community-derived failure-mode research (diagnostics only)

The following Reddit discussions were reviewed as practitioner anecdotes and hypothesis sources, not independently verified performance evidence:

- https://www.reddit.com/r/CryptoTradingBot/comments/1ymg87z/ai_trading_bot/
- https://www.reddit.com/r/Daytrading/comments/1yk9nv2/been_building_a_crypto_trading_bot_in_my_spare/
- https://www.reddit.com/r/ai_trading/comments/1ysk537/my_ai_trading_bot_made_472_trades_six_of_them/
- https://www.reddit.com/r/CryptoTradingBot/comments/1uokl69/we_analyzed_100_crypto_trading_bots/
- https://www.reddit.com/r/ai_trading/comments/1xm1jjp/ive_spent_weeks_building_crypto_trading_bots_with/

Research implications for Arb Lab:

1. **Measure expectancy, not win rate.** Report net expectancy per closed trade after fees, spread, slippage, funding/borrow and impact assumptions. A high win rate can conceal a small number of account-damaging losses.
2. **Expose tail-loss concentration.** The fragility audit now reports the sum of the ten largest gross losses as a fraction of gross winning PnL. Its default diagnostic threshold is 1.0; exceeding it flags that the ten largest losses would consume more than all gross winners. This is a historical warning, not a future-loss bound or a position-sizing control.
3. **Use matched random-entry baselines.** Compare each candidate against random entries using the same exits, sizing, data window and cost model. A signal that cannot beat a fair baseline has not demonstrated incremental edge.
4. **Pre-register the experiment.** Freeze strategy source/version, parameters, data range, validation splits, cost assumptions and pass/fail thresholds before evaluation. Record every later change as a new candidate version; do not repeatedly tune against the same holdout.
5. **Validate beyond a single backtest.** Combine chronological walk-forward and untouched forward tests with adverse-cost stress, parameter sensitivity, market-regime coverage, Monte Carlo/trade-order resampling and multiple-testing-aware statistics where sample size permits.
6. **Treat risk controls as independent safety boundaries.** Research must explicitly test position sizing, concurrent exposure, daily/account drawdown limits, stop-trigger/fill assumptions, stale-data handling and restart/rollback behavior. A stop instruction in a strategy report is not evidence that an exchange stop was accepted or filled.
7. **Do not let AI override a failed thesis.** Strategy explanations or conversational instructions must not supersede predeclared invalidation criteria, hard risk limits or circuit breakers. Parameter changes after losses require a new version and a fresh validation path.

The short two-week performance report's EMA/ADX trend filter, 15-minute pullback confirmation, RSI/volume/VWAP checks and ATR-based stops are recorded only as a candidate hypothesis for controlled testing. They are not adopted as a production strategy based on self-reported short-window results.

These findings add research and audit requirements only. They do not change order generation, order execution, the Director-Agent → **Execution-Agent** handoff, or any existing execution wiring. The Execution-Agent remains responsible for generating trade orders. No Reddit result is treated as independently verified, and no strategy is promoted on community claims alone.


### Execution reconciliation diagnostics

A pure snapshot comparator is implemented in `server/integrations/executionReconciliation.ts`. It detects duplicate exchange order IDs and client order IDs, invalid order state, overfills, status/filled-quantity contradictions, stale open orders, terminal orders that retain partial fills, duplicate position rows, and exchange-versus-ledger quantity drift. Critical discrepancies are marked `requiresRiskReview: true`; terminal partial fills are retained as warnings because the filled quantity still represents real exposure.

This is deliberately a diagnostic primitive, not a live venue connector. It does not submit, amend or cancel orders, and it does not autonomously pause or resume trading. It consumes caller-supplied exchange and ledger snapshots; it cannot establish that those snapshots are authentic, complete or synchronized. Production adoption requires authenticated exchange reads, durable client-order idempotency before submission, fill-level reconciliation, and escalation through the existing authoritative risk controls.

The existing Director-Agent → Execution-Agent order-generation handoff is unchanged. This work does not introduce another order manager or connect research adapters to live execution.


### Candle cadence and duration integrity

The market-data integrity gate also rejects overlapping/irregular candle starts (positive spacing shorter than the requested interval) and candles whose close timestamp does not match the requested interval duration. A series can be strictly increasing and contain no exact duplicate timestamps while still overlapping; such rows must not pass merely because they are ordered. This is a structural check only and does not authenticate exchange data or establish that a venue's candle history is complete.


### Adaptive PAPER intent idempotency hardening

The existing adaptive PAPER store now checks a candidate intent against both its persisted idempotency-key history and currently open positions. It no longer truncates the persisted key history to the most recent 1,000 entries, avoiding a replay window caused by old keys being discarded. A new position and its key must be written successfully before the entry is reported as opened; on a persistence failure, the in-memory position and key are rolled back and the entry fails closed. Regression tests cover persisted-key duplicates, open-position duplicates, new candle intents and legacy positions without keys.

This remains a **single-process, local-file PAPER safeguard**, not a production exchange idempotency guarantee. The current adaptive store writes local JSON state and does not provide a database uniqueness constraint or cross-instance atomic reservation. Before any live order path can rely on idempotency, the Execution-Agent's actual submission boundary must atomically reserve a durable client-order ID, persist every state transition, and recover uncertain submissions by querying the venue before retrying. No new order manager was introduced, and the Director-Agent → Execution-Agent order-generation handoff is unchanged.


### Adaptive PAPER total market-data outage breaker

The adaptive PAPER scheduler now enters its existing emergency-pause state if every monitored symbol fails evaluation in the same cycle (including data-fetch or ticker failures). It records a circuit-breaker event and requires the existing manual recovery path to clear the pause. Partial symbol failures remain visible in the error field and are retried on the next cycle rather than causing a global pause. This is PAPER-only behavior and does not close positions automatically; existing stop/exit processing occurs before the breaker check. Unit tests cover total outages, partial outages, empty universes and invalid counts.


### Adaptive PAPER risk configuration sanitization

Adaptive risk settings are now sanitized against the existing baseline hard ceilings when the persisted active config is loaded, when candidate configs are applied, and when historical configs are restored through rollback. Non-finite or malformed numeric values fall back to the baseline; negative values are bounded to zero (the stricter fail-closed setting), and values above ceilings are bounded downward. Zero and other valid tighter limits are preserved; the sanitizer never raises a stricter risk threshold. Discrete concurrency/correlation caps are integer-normalized, and the trailing-stop flag accepts only a boolean. This preserves/tightens the current baseline limits (risk per trade 0.9%, total exposure 60%, single position 22%, 3 concurrent positions, daily loss 3%, drawdown 12%, correlation cap 2) rather than loosening them. Tests exercise ceiling clamps, malformed inputs and preservation of valid tighter settings. These guards are config-level safety checks, not a guarantee of fills, realized loss bounds, or profitability. The Director-Agent → Execution-Agent order-generation handoff remains unchanged.
