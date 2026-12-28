# Three-framework PAPER signal integration

This branch adds an isolated research-signal intake and Spot paper-trading path for:

- TradingAgents
- Vibe-Trading
- AutoHedge

## Implemented in Arb Lab

- Typed framework-neutral signal contract.
- Signal schema, source, symbol, timestamp, expiry, duplicate and risk validation.
- Binance Spot USDT symbol allowlist populated from live `exchangeInfo`.
- Configurable external adapter clients for research and backtest requests.
- HTTP endpoints for adapter status/health, research, backtest, signal intake, paper state and paper marking.
- A dedicated persistent paper ledger at `data/framework-paper-state.json` by default.
- Spot-only simulated fills using Binance Spot ticker prices, fee assumption, stop-loss checks and drawdown halt.
- Focused validation tests and GitHub Actions workflow.

## Safety boundary

This module never submits exchange orders, connects a wallet, signs transactions or mutates the existing arbitrage, AI paper, adaptive, scalp or forward-shadow ledgers.

The new paper account starts with USD 10,000, is long-only, limits proposed signal risk to 1% of equity, caps each position at 20% of equity, allows up to five open positions, assumes 0.10% fees per side, requires a stop-loss for new long positions, and halts new entries after a 10% drawdown from starting equity. These are simulation settings, not recommended live-trading settings or a claim about exchange fee tier.

Signals with `SHORT` direction are accepted for research history but are not opened in the Spot paper ledger. A `FLAT` signal closes an existing long position for that symbol.

## External framework runtimes

The three upstream projects are separate runtimes, not compatible Node libraries. Arb Lab therefore requires one adapter service per framework. See [three-framework-adapters-and-paper.md](./three-framework-adapters-and-paper.md) for environment variables and the exact HTTP contract.

Until adapter URLs are configured and their health checks succeed, the upstream frameworks are not connected. The Arb Lab paper ledger and direct signal intake can still be tested independently.

## Important limits

- No framework backtest has been run by this integration.
- No performance, win-rate or profitability claim is made.
- The Binance Spot symbol allowlist is fetched live and cached for ten minutes.
- Paper prices/fills use Binance Spot ticker responses; if Binance is unavailable, the paper action fails closed.
- The paper state is stored in a local JSON file. For multi-instance deployments, configure a durable shared store before scaling horizontally; this first implementation is designed for a single Arb Lab server process.
