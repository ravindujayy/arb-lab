# Three-framework PAPER signal integration

This branch introduces the first isolated signal-intake boundary for TradingAgents, Vibe-Trading, and AutoHedge.

## Current scope

- A typed, framework-neutral signal contract.
- Schema, source, symbol, timestamp, expiry, duplicate, and risk-policy validation.
- A per-process idempotency gate.
- Unit tests for accepted and rejected signal cases.

## Safety boundary

This module validates research proposals only. It does not submit exchange orders, connect wallets, or mutate the existing arbitrage, AI paper, adaptive, scalp, or forward-shadow ledgers. The caller must provide a Binance Spot USDT symbol allowlist populated from verified exchange metadata. The gate defaults to a maximum proposed risk fraction of 1% per signal.

The included HYPEUSDT, TAOUSDT, and APTUSDT test fixtures only demonstrate allowlist behavior; they do not assert that these pairs are currently enabled on Binance Spot.

## Not yet implemented

- HTTP routes and framework-specific adapters.
- Durable signal history and cross-restart idempotency.
- Live exchange metadata refresh and UI monitoring.
- Historical backtests or performance claims.

Those follow after this boundary is reviewed and tested in the project runtime.
