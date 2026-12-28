# Arb Lab Quant Stack adapter

This isolated Python service is the first runtime layer for the nine-repository quant integration. It combines two components that are useful together:

- **CCXT** for normalized public market data from supported exchanges.
- **Riskfolio-Lib** for historical CVaR-minimizing portfolio allocation research.

It is deliberately a separate process from Arb Lab's TypeScript server. It has no exchange credentials, wallet, signing key, order route, or live execution capability.

## Run locally

```bash
cd adapters/quant-stack
python -m venv .venv
# Activate the virtual environment, then:
pip install -r requirements.txt
export QUANT_STACK_API_KEY="replace-with-a-long-random-secret"
uvicorn app:app --host 127.0.0.1 --port 8080
```

On Windows PowerShell, set the environment variable with:

```powershell
$env:QUANT_STACK_API_KEY="replace-with-a-long-random-secret"
uvicorn app:app --host 127.0.0.1 --port 8080
```

## Endpoints

- `GET /health`
- `POST /v1/market/snapshot` — public OHLCV via CCXT; the still-forming candle is excluded.
- `POST /v1/portfolio/optimize` — Riskfolio-Lib historical CVaR minimisation from aligned return series.
- `POST /v1/strategies/pairs-backtest` — rolling OLS/z-score pairs research with fee, slippage and borrow-cost assumptions; uses prior bars for each decision and next-bar returns.

All endpoints report `executionAllowed: false`. The market-data client is instantiated without credentials and does not submit orders.

## Arb Lab server configuration

Set these as server-side deployment secrets, never in the browser:

- `QUANT_STACK_ADAPTER_URL` — private HTTPS base URL for this service.
- `QUANT_STACK_ADAPTER_API_KEY` — must match `QUANT_STACK_API_KEY` in this service.

HTTP is accepted only for loopback development. Do not expose this service publicly without HTTPS and a strong API key.

## Remaining repository integrations

This service is not a claim that the other upstream repositories are installed. Freqtrade and Howtrader require isolated strategy/backtest runners; StockSharp is a separate .NET runtime; the Quant Trading repository supplies candidate strategy implementations; EliteQuant, Quant-Developers-Resources and Sunday Quant Scientist are research/knowledge sources. Their work should be admitted through the same evidence, cost, walk-forward and risk gates rather than importing multiple competing order managers into Arb Lab.

The pairs endpoint is a research baseline, not a cointegration test or a complete execution simulator. Add stationarity/half-life tests and multi-window walk-forward validation before any promotion. No profitability or drawdown improvement is claimed until reproducible, out-of-sample and PAPER results are measured inside Arb Lab.
