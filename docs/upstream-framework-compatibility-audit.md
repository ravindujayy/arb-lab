# Upstream framework compatibility audit

Audit date: 2026-12-28

This audit checks the upstream repository source rather than assuming that a README description implies a callable trading API. It informs the next implementation phase of Arb Lab PR #31.

## Executive decision

| Framework | Verified upstream interface | Arb Lab integration decision |
|---|---|---|
| TradingAgents | Node.js package/CLI. Its source exports a programmatic `createEngine(settings)`; `Engine.ask(question)` returns a streamed turn/event interface. | Build a Node sidecar adapter around the engine. Treat output as research text with citations first; do not convert prose into an executable signal until a strict, evidence-backed structured output contract is implemented and tested. |
| Vibe-Trading | Python FastAPI app. Authenticated research-lab catalog/job/report routes; separate authenticated paper-account routes. Research-lab actions include `execution`, `cost_sensitivity`, `walk_forward`, `factor_audit`, and `replay`. | Best candidate for first native service adapter, but its research-lab is not a generic spot-signal endpoint. Use native backtest/research job APIs for supported actions and preserve report hashes/provenance. Do not treat its paper-account API as Arb Lab's ledger. |
| AutoHedge | Python/Swarms multi-agent app. `AutoHedge.run(task)` invokes the director agent; agent chain includes quant, risk, sentiment and an execution-agent handoff. README states Solana autonomous trading support. | Keep disabled from execution. If used, create a separately deployed research-only fork/wrapper with execution handoff removed, wallet/private-key environment absent, and network egress restricted. Do not run upstream autonomous mode as an Arb Lab signal provider. |

## Verified source-level details

### TradingAgents

- Current upstream package is Node.js, requires Node >=22, and exposes a `tradingagents` CLI.
- `src/engine/factory.ts` exports `createEngine(settings)`.
- `src/engine/engine.ts` exposes `Engine.ask(question, options)`; the returned turn has events and an outcome.
- The documented product is agentic financial research. It is not a native Binance Spot order executor or a ready-made signal REST API.
- Research sources/providers and model credentials must be configured inside its own runtime. The adapter must preserve citations and distinguish source-backed observations from model-generated interpretation.

Primary upstream files:
- https://github.com/TauricResearch/TradingAgents/blob/main/README.md
- https://github.com/TauricResearch/TradingAgents/blob/main/src/engine/factory.ts
- https://github.com/TauricResearch/TradingAgents/blob/main/src/engine/engine.ts
- https://github.com/TauricResearch/TradingAgents/blob/main/src/headless/run.ts

### Vibe-Trading

- `agent/api_server.py` creates the FastAPI application and registers route modules.
- Research-lab endpoints are authenticated:
  - `GET /api/research-lab/catalog`
  - `POST /api/research-lab/jobs` (write-authenticated, asynchronous job submission)
  - `GET /api/research-lab/jobs/{job_id}`
  - `GET /api/research-lab/jobs/{job_id}/report`
- The research-lab catalog is backed by typed request models. Supported actions in the inspected source are `execution`, `cost_sensitivity`, `walk_forward`, `factor_audit`, and `replay`. These actions require their own typed evidence/strategy inputs; they are not interchangeable with a generic `symbol/timeframe -> LONG/SHORT` signal request.
- Separate paper-account endpoints include `GET /api/paper-accounts`, `POST /api/paper-accounts`, `GET /api/paper-accounts/{account_id}`, and history. Mutations require settings-write authorization and are simulated account operations.
- The upstream project includes live-trading routes as well. Arb Lab's Vibe adapter must not call those routes.

Primary upstream files:
- https://github.com/HKUDS/Vibe-Trading/blob/main/agent/api_server.py
- https://github.com/HKUDS/Vibe-Trading/blob/main/agent/src/api/research_lab_routes.py
- https://github.com/HKUDS/Vibe-Trading/blob/main/agent/src/research_lab/models.py
- https://github.com/HKUDS/Vibe-Trading/blob/main/agent/src/research_lab/service.py
- https://github.com/HKUDS/Vibe-Trading/blob/main/agent/src/api/paper_trade_routes.py

### AutoHedge

- `AutoHedge.run(task)` delegates to `director_agent.run(task=task)`.
- The director can hand off to sentiment, risk, execution and quantitative agents.
- The upstream execution agent is prompted to generate order parameters. The repository README describes autonomous Solana trading support.
- The public README's wallet variable is `WALLET_PRIVATE_KEY`. It must never be supplied to an Arb Lab research adapter. Do not mount wallet files or Solana signing material into the adapter container.
- A natural-language response is not a validated signal. Any research-only adapter must return untrusted narrative/recommendations as research artifacts, not translate them into trades.

Primary upstream files:
- https://github.com/The-Swarm-Corporation/AutoHedge/blob/main/README.md
- https://github.com/The-Swarm-Corporation/AutoHedge/blob/main/autohedge/main.py
- https://github.com/The-Swarm-Corporation/AutoHedge/blob/main/autohedge/workers.py
- https://github.com/The-Swarm-Corporation/AutoHedge/blob/main/autohedge/prompts.py

## Required adapter rollout order

1. **Vibe-Trading**: implement a dedicated bridge against only its authenticated research-lab endpoints. Validate supported actions and payload schemas from the live `/api/research-lab/catalog`; persist upstream job ID, report digest, raw report and provenance. Do not call live routes.
2. **TradingAgents**: implement a Node sidecar using the programmatic engine API. First return research answer, usage, completion status and citations. A separate, deterministic parser/schema gate is required before any proposed signal can enter Arb Lab's paper ledger.
3. **AutoHedge**: keep disabled until a reviewed research-only fork removes execution handoffs and has no wallet/signing secrets. Network egress should be allow-listed to market/news research sources only.

## Acceptance checks before enabling any adapter

- Adapter health endpoint reports the actual upstream version and configuration status.
- Adapter has no access to exchange order endpoints, wallets, signing keys or live-trading routes.
- Research and backtest responses include source identifiers, timestamps, data provenance and warnings.
- Unsupported actions fail closed; no fabricated signal, metrics, stop loss or confidence score.
- A real adapter response is tested end-to-end in a staging environment before Arb Lab paper ingestion is enabled.
- Paper ingestion remains behind Arb Lab's existing signal gate and isolated paper ledger.
- Existing arbitrage and other paper systems remain unchanged.

## Current deployment status

This is a source audit and implementation plan only. No upstream framework runtime has been installed or deployed, no adapter URL/API key has been configured, no model call has been made, and no trade/backtest result is claimed. Arb Lab PR #31 remains a draft and must not be merged on the strength of this audit alone.
