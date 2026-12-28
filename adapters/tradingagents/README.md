# TradingAgents research adapter for Arb Lab

A separate Node.js sidecar that embeds the upstream TradingAgents engine. It is
pinned to upstream commit
`d25ed9596a620534371509bad36966af32d732e0` (release 1.0.4 at audit time).

## Safety and scope

- `GET /health`: authenticated status/configuration check.
- `POST /v1/analyze`: one bounded, research-only question using the actual
  TradingAgents engine. Returns answer, completion status, usage, evidence
  provenance and warnings.
- `POST /v1/research`: returns HTTP 501. No generic structured Spot signal API
  exists in the upstream engine.
- `POST /v1/backtest`: returns HTTP 501. This release does not expose a
  deterministic Binance Spot backtest API through its programmatic engine.
- No exchange order, wallet, signing or live-trading code is included.
- The adapter does not parse research prose into a signal or submit a paper trade.

The engine uses an OpenAI-compatible model endpoint and TradingAgents' built-in
Yahoo/Polymarket data providers. An optional Tauric key enables Tauric data
capabilities. Data provider coverage for crypto pairs is not guaranteed; if the
pair/timeframe is unavailable, the answer must say so.

## Environment

Required:
- `TRADINGAGENTS_ADAPTER_API_KEY`: bearer secret shared with Arb Lab's
  `TRADINGAGENTS_ADAPTER_API_KEY`.
- `TRADINGAGENTS_MODEL_BASE_URL`: OpenAI-compatible API base URL, e.g.
  `https://api.openai.com/v1`.
- `TRADINGAGENTS_MODEL_ID`: exact model identifier accepted by that endpoint.

Optional:
- `TRADINGAGENTS_MODEL_API_KEY`: model endpoint credential.
- `TRADINGAGENTS_TAURIC_API_KEY`: optional Tauric data API key.

Arb Lab configuration:
- `TRADINGAGENTS_ADAPTER_URL`: base URL of this adapter.
- `TRADINGAGENTS_ADAPTER_API_KEY`: same secret as
  `TRADINGAGENTS_ADAPTER_API_KEY` in this service.

## Deploy

Build and run with Docker:

```bash
docker build -t arb-lab-tradingagents-adapter .
docker run --rm -p 8782:8782 \
  -e TRADINGAGENTS_ADAPTER_API_KEY \
  -e TRADINGAGENTS_MODEL_BASE_URL \
  -e TRADINGAGENTS_MODEL_ID \
  -e TRADINGAGENTS_MODEL_API_KEY \
  arb-lab-tradingagents-adapter
```

Store secrets in the deployment platform, not in source control or chat.
Deploy privately behind HTTPS. Configure the Arb Lab Node server with the
adapter URL and the matching adapter key.

## Example request

```json
{
  "symbol": "BTCUSDT",
  "timeframe": "4h",
  "lookbackBars": 500,
  "objective": "Assess trend structure and major risks."
}
```

This is not a backtest or a trade signal. The returned report contains the
actual model answer and source evidence recorded by TradingAgents. Do not
interpret it as verified trading performance.
