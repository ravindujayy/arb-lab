# Three-framework integration and PAPER operation

This feature branch adds an isolated adapter boundary for the upstream projects:

- TradingAgents — research and specialist-agent analysis.
- Vibe-Trading — research, strategy backtesting and its own paper-account research workflows.
- AutoHedge — director/quant/risk multi-agent analysis.

The upstream projects are separate runtimes, not Node modules that can safely be imported into Arb Lab. TradingAgents is a Node CLI/research agent, Vibe-Trading is a Python/FastAPI application, and AutoHedge is a Python/Swarms application. Arb Lab therefore talks to a small, separately deployed adapter service for each framework. The adapters must expose the protocol below; Arb Lab does not pretend a framework is connected merely because its GitHub repository is known.

## Server secrets

Set these only in the Arb Lab server environment / deployment secrets. Never put secrets in frontend code or commit them.

| Framework | Adapter base URL | Optional bearer secret |
|---|---|---|
| TradingAgents | `TRADINGAGENTS_ADAPTER_URL` | `TRADINGAGENTS_ADAPTER_API_KEY` |
| Vibe-Trading | `VIBE_TRADING_ADAPTER_URL` | `VIBE_TRADING_ADAPTER_API_KEY` |
| AutoHedge | `AUTOHEDGE_ADAPTER_URL` | `AUTOHEDGE_ADAPTER_API_KEY` |

URLs must use HTTPS. HTTP is accepted only for localhost/loopback development. Credentials, query strings and fragments are not accepted in adapter URLs.

Optional paper state location: `FRAMEWORK_PAPER_STATE_PATH`. Default: `data/framework-paper-state.json`.

## Adapter HTTP contract

Each adapter is an independent process, with the original framework and its own model/data dependencies installed in that process.

### GET /health

Return JSON such as:

```json
{ "ok": true, "name": "vibe-trading-adapter", "version": "1.0.0" }
```

### POST /v1/research

Arb Lab sends:

```json
{
  "symbol": "BTCUSDT",
  "timeframe": "1h",
  "lookbackBars": 500,
  "objective": "Find a conservative trend-following opportunity",
  "mode": "PAPER_SIGNAL_ONLY",
  "executionAllowed": false
}
```

The adapter must call the actual framework in research-only mode and return one structured proposal:

```json
{
  "signal": {
    "signalId": "unique-id",
    "source": "vibe-trading",
    "symbol": "BTCUSDT",
    "timeframe": "1h",
    "direction": "LONG",
    "confidence": 0.82,
    "generatedAt": "2026-12-28T10:00:00.000Z",
    "expiresAt": "2026-12-28T10:05:00.000Z",
    "strategyId": "strategy-name",
    "strategyVersion": "1.0.0",
    "riskFraction": 0.005,
    "stopLossPct": 2,
    "rationale": "Brief evidence and cost-aware rationale"
  }
}
```

Arb Lab overwrites the returned `source` and `symbol` with the selected adapter and requested, exchange-verified pair. It then validates freshness, expiry, uniqueness and risk before the proposal can reach the isolated paper ledger.

### POST /v1/backtest

Arb Lab sends `symbol`, `timeframe`, `startTime`, `endTime`, `strategy`, `initialCapitalUsd`, and `executionMode: "BACKTEST_ONLY"`. The adapter returns its actual run ID, metrics, trade log, data provenance and warnings. Arb Lab stores the returned JSON response for the caller; it does not fabricate metrics.

## Arb Lab endpoints

- `GET /api/integrations/frameworks/status`
- `GET /api/integrations/frameworks/adapters/health`
- `GET /api/integrations/frameworks/symbols`
- `POST /api/integrations/frameworks/research`
- `POST /api/integrations/frameworks/backtest`
- `POST /api/integrations/frameworks/signals`
- `GET /api/integrations/frameworks/signals`
- `GET /api/integrations/frameworks/paper`
- `POST /api/integrations/frameworks/paper/tick`

## Isolated Spot PAPER rules

- Dedicated ledger and state file; existing arbitrage, AI paper, adaptive, scalp and forward-shadow ledgers are not reused or rewritten.
- Starting paper cash is USD 10,000.
- Binance Spot `exchangeInfo` must confirm a symbol is USDT-quoted, `TRADING`, and Spot-enabled before signal intake.
- Binance Spot ticker price is used for paper fills and marking; if Binance price data is unavailable, the action fails closed.
- Long-only Spot simulation. `SHORT` proposals are retained as signals but are not opened.
- Maximum proposed signal risk is 1% of equity; position notional is capped at 20% of equity; maximum five simultaneous positions.
- Simulated fee assumption is 0.10% per side. This is a configurable-model assumption, not a claim about the user's Binance fee tier.
- Stop-loss is required for new long positions; the mark-to-market endpoint checks stop-losses.
- A 10% drawdown from starting equity halts new entries.
- No exchange order endpoint, wallet, signing key or live trading path is used.

## Current limitation

The adapter clients and Arb Lab API are implemented in this branch. The three upstream runtimes are **not yet deployed or authenticated**, and the adapter services must be built/configured to this contract before research/backtest calls can reach them. A framework status of `NOT_CONFIGURED` is expected until its adapter URL is set. This branch does not claim backtest results or a live connection without an actual adapter response.


## Native Vibe-Trading adapter

A first implementation is included at `adapters/vibe-trading/`. It is a separate FastAPI service; it is not part of the Arb Lab Node process.

- Set `VIBE_TRADING_BASE_URL` to the private Vibe-Trading API base URL.
- Set `VIBE_TRADING_API_KEY` to the upstream Vibe-Trading API bearer key.
- Set `VIBE_ADAPTER_API_KEY` to a separate secret shared with Arb Lab's `VIBE_TRADING_ADAPTER_API_KEY`.
- Set `VIBE_ALLOWED_RUNS_ROOT` to the Vibe runtime's mounted read-only run directory when submitting file-backed research actions.
- Install `adapters/vibe-trading/requirements.txt` and run the service as described in its README.

The adapter health check calls only `GET /api/research-lab/catalog`. Its backtest bridge calls only `POST /api/research-lab/jobs`, polls the returned job, and retrieves the report with its SHA-256 digest. It does not call live trading, paper-account mutation, wallet or exchange order routes.

For Vibe-Trading, Arb Lab backtest requests must include `nativeAction` and `nativeRequest`. Allowed actions are `walk_forward`, `cost_sensitivity`, `factor_audit` and `replay`; the native request must satisfy the exact upstream Pydantic schema. The `execution` research-lab action is deliberately excluded. `/v1/research` returns an explicit unsupported response because the verified upstream API does not provide a generic structured Spot signal. Therefore Vibe-Trading research reports are not automatically converted into paper trades.

This adapter code is committed but **not deployed or connected**. A staging deployment, real API credentials in deployment secrets, a read-only run-directory mount and an end-to-end report-integrity test are still required.


## Native TradingAgents research adapter

A pinned Node.js sidecar is included at `adapters/tradingagents/`. Its Docker build checks out upstream TradingAgents release 1.0.4 at commit `d25ed9596a620534371509bad36966af32d732e0`, builds the upstream TypeScript engine and starts the research adapter.

- Configure `TRADINGAGENTS_MODEL_BASE_URL`, `TRADINGAGENTS_MODEL_ID`, and the optional `TRADINGAGENTS_MODEL_API_KEY` in the sidecar deployment.
- Optionally configure `TRADINGAGENTS_TAURIC_API_KEY` for Tauric data capabilities.
- Configure `TRADINGAGENTS_ADAPTER_API_KEY` on the sidecar and the matching `TRADINGAGENTS_ADAPTER_API_KEY` in the Arb Lab server environment.
- Set Arb Lab's `TRADINGAGENTS_ADAPTER_URL` to the sidecar's private HTTPS URL.

The adapter exposes `GET /health` and `POST /v1/analyze`. Arb Lab exposes the report through `POST /api/integrations/frameworks/analyze` with source `tradingagents`, a Binance Spot USDT symbol, timeframe and lookback bars. The response is research-only and never enters the framework paper ledger.

The adapter's `POST /v1/research` intentionally returns HTTP 501 because the upstream engine is a research assistant, not a structured trading-signal API. `POST /v1/backtest` also returns HTTP 501: this upstream release does not provide a deterministic Binance Spot backtest interface through its programmatic engine. No prose-to-signal parsing, metrics fabrication, exchange orders, wallet access or signing is implemented.

The model endpoint and crypto data provider must actually support the requested symbol/timeframe. The adapter returns the engine's answer, evidence provenance, usage and completion status; it does not guarantee data coverage or profitability. The sidecar is committed but not deployed or configured.


## AutoHedge strategy-quality overlay

The AutoHedge overlay is available in `adapters/autohedge/`. It improves the
Director, Quant, Risk and Sentiment prompts while deliberately preserving the
upstream `EXECUTION_PROMPT`, `execution_agent`, `ALL_AGENTS` and Director
handoff capability. The Director can still hand work to the **Execution-Agent**
to generate trade orders. Order-execution behavior and handoff order are not
changed by this overlay.

Apply the overlay before importing `autohedge.workers`; see
`adapters/autohedge/README.md`. It is not yet deployed or end-to-end tested.
The overlay is a decision-quality enhancement, not a proven profitability
claim. Real OHLCV-based calculations, cost-aware walk-forward tests and
paper-trading validation are required before assessing performance.


### AutoHedge deterministic Binance Spot market-data layer

`adapters/autohedge/binance_market_data.py` validates active Binance Spot
USDT symbols through public `exchangeInfo`, fetches completed klines, and
calculates EMA20/50/200, RSI14, ATR14, 30-bar realized volatility, previous
20-bar volume ratio, rolling support/resistance and a transparent EMA regime
label. It appends this evidence to the task passed to the existing AutoHedge
entry point. Usage and limitations are documented in
`adapters/autohedge/MARKET_DATA.md`.

This is analysis-only market data. It does not change AutoHedge's Director
handoffs or the original Execution-Agent prompt/order-generation behavior.
The module is not a backtester, does not calculate net profitability, and
does not claim predictive accuracy. Offline unit tests validate parsing,
completed-candle filtering and indicator calculations.
