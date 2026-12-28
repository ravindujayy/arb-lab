# Vibe-Trading research adapter for Arb Lab

This is a separately deployed, research-only bridge between Arb Lab and the
upstream HKUDS/Vibe-Trading FastAPI application.

## Safety boundary

- No live-trading routes are called.
- No Vibe-Trading paper-account mutation routes are called.
- No wallet, exchange credentials, signing keys or order APIs are used.
- `/v1/research` intentionally returns HTTP 501. The verified upstream API
  exposes typed research jobs, not a generic LONG/SHORT Spot signal endpoint.
- `/v1/backtest` accepts only `walk_forward`, `cost_sensitivity`,
  `factor_audit` and `replay` native research actions. The action-specific
  request must match Vibe-Trading's Pydantic schema.
- For file-backed actions, `run_dir` must resolve below
  `VIBE_ALLOWED_RUNS_ROOT`.

## Environment

- `VIBE_TRADING_BASE_URL`: private/internal URL of the Vibe-Trading API.
- `VIBE_TRADING_API_KEY`: upstream Vibe-Trading `API_AUTH_KEY` / supported
  `VIBE_TRADING_API_KEY` bearer credential.
- `VIBE_ADAPTER_API_KEY`: separate bearer credential used by Arb Lab.
- `VIBE_ALLOWED_RUNS_ROOT`: optional but required for actions that read
  `run_dir`; set it to the mounted, read-only Vibe-Trading runs root.

Do not expose the upstream Vibe-Trading server directly to the public internet
if it can be avoided. Put this adapter and Vibe-Trading on a private network,
use HTTPS at the ingress, and store all keys in deployment secrets.

## Run locally

```bash
python -m venv .venv
. .venv/bin/activate
pip install -r requirements.txt
uvicorn adapter:app --host 127.0.0.1 --port 8781
```

Arb Lab should point `VIBE_TRADING_ADAPTER_URL` to this service and set
`VIBE_TRADING_ADAPTER_API_KEY` to the same value as `VIBE_ADAPTER_API_KEY`.

## Request

`POST /v1/backtest`:

```json
{
  "symbol": "BTCUSDT",
  "timeframe": "1h",
  "startTime": "2024-01-01T00:00:00Z",
  "endTime": "2024-12-31T00:00:00Z",
  "strategy": "Vibe native walk-forward validation",
  "initialCapitalUsd": 10000,
  "nativeAction": "walk_forward",
  "nativeRequest": {
    "run_dir": "/srv/vibe/runs/existing-run",
    "candidates": [{"name": "baseline", "parameters": {}}],
    "train_bars": 500,
    "test_bars": 100,
    "max_folds": 5
  }
}
```

The example is illustrative; the native request must refer to a real Vibe
backtest run and satisfy the upstream schema. The adapter returns the actual
job ID, report digest, raw report and provenance. It does not manufacture
metrics or infer a signal from report prose.
