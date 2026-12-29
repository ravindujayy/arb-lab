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

## Docker Compose deployment (local/private)

Docker Compose is the preferred repeatable local deployment. From this directory, create a strong random secret and place it in a local `.env` file (do not commit that file):

```bash
openssl rand -hex 32
```

Create `.env` with the generated value:

```dotenv
QUANT_STACK_API_KEY=<paste-generated-secret>
```

Then build and start the service:

```bash
docker compose up --build -d
docker compose ps
docker compose logs --tail=100 quant-stack
```

The Compose port is bound to `127.0.0.1:8080`, not all network interfaces. The container runs as an unprivileged user. Its health check calls the authenticated `/health` endpoint, so keep the same secret configured in the container environment.

Verify readiness and authentication locally:

```bash
set -a; . ./.env; set +a
curl --fail-with-body \\
  -H "Authorization: Bearer ${QUANT_STACK_API_KEY}" \\
  http://127.0.0.1:8080/health
```

An unauthenticated request should return HTTP 401. If the service starts without a configured key, it intentionally returns HTTP 503 rather than allowing access. Stop it with `docker compose down`.

For a remote Arb Lab deployment, do not publish port 8080 directly to the internet. Place the adapter behind a private network or an HTTPS reverse proxy with access restrictions, then set `QUANT_STACK_ADAPTER_URL` and `QUANT_STACK_ADAPTER_API_KEY` as server-side secrets in Arb Lab. The adapter key must match `QUANT_STACK_API_KEY`.

## Endpoints

- `GET /health`
- `POST /v1/market/snapshot` — public OHLCV via CCXT; the still-forming candle is excluded.
- `POST /v1/portfolio/optimize` — Riskfolio-Lib historical CVaR minimisation from aligned return series.
- `POST /v1/strategies/pairs-backtest` — rolling OLS/z-score pairs research with a trailing-window Engle–Granger cointegration gate, fee, slippage and borrow-cost assumptions; uses prior bars for each decision and next-bar returns. Set `pair_universe_size` to the full number of candidate pairs screened in the same selection process; the entry threshold uses Bonferroni-adjusted alpha `0.05 / pair_universe_size` (default 1 for a single pre-specified pair).

All endpoints report `executionAllowed: false`. The market-data client is instantiated without credentials and does not submit orders.

## Arb Lab server configuration

Set these as server-side deployment secrets, never in the browser:

- `QUANT_STACK_PROXY_API_KEY` — strong random inbound bearer key required by every `/api/quant-stack/*` request to the Arb Lab server. Generate it with `openssl rand -hex 32`. Requests without the exact `Authorization: Bearer <key>` header receive HTTP 401; if the secret is unset, the proxy fails closed with HTTP 503.
- `QUANT_STACK_ADAPTER_URL` — private HTTPS base URL for this service.
- `QUANT_STACK_ADAPTER_API_KEY` — outbound server-to-adapter key; must match `QUANT_STACK_API_KEY` in this service.

The proxy key and adapter key protect different network boundaries. Do not reuse the adapter key as the inbound proxy key. Any internal service or operator calling the Arb Lab proxy must attach the proxy bearer header. The key is not a browser/client-side setting.

HTTP is accepted only for loopback development. Do not expose this service publicly without HTTPS and a strong API key.

## Remaining repository integrations

This service is not a claim that the other upstream repositories are installed. Freqtrade and Howtrader require isolated strategy/backtest runners; StockSharp is a separate .NET runtime; the Quant Trading repository supplies candidate strategy implementations; EliteQuant, Quant-Developers-Resources and Sunday Quant Scientist are research/knowledge sources. Their work should be admitted through the same evidence, cost, walk-forward and risk gates rather than importing multiple competing order managers into Arb Lab.

The pairs endpoint now applies a rolling Engle–Granger cointegration filter and a Bonferroni adjustment across the caller-declared candidate-pair universe. It also reports trailing-window AR(1) spread half-life diagnostics (valid-window count, median and 90th percentile), plus three-subwindow hedge-ratio and half-life dispersion metrics. These are descriptive diagnostics only and do not gate entries; they are not formal regime detection or proof of future stability. The response additionally summarizes trailing asset_b reference-market realized annualized volatility (median and p90) and standardized signed trend strength (median absolute score and positive-window percentage). These metrics use only prior observations, are not categorical regime labels, and do not gate trades. The backtest also reports compounded net return, mean per-bar net return and positive-bar percentage for low/medium/high reference-volatility buckets. Bucket cutoffs are expanding one-third/two-third quantiles from earlier decision windows only; the first 30 windows default to medium. These conditional summaries are descriptive and not validated trade filters. It also reports conditional net performance by prior-window reference trend direction (positive, negative, or neutral/unavailable score), with the score calculated only from observations preceding each decision bar; these buckets are descriptive and do not change entries. This does not correct for repeated overlapping time-window tests or guarantee future cointegration. It remains a simplified close-to-close research simulator, not a complete execution simulator. Require multiple-window walk-forward validation, realistic market-impact assumptions and PAPER evidence before promotion. No profitability or drawdown improvement is claimed until reproducible, out-of-sample and PAPER results are measured inside Arb Lab.
