# Quant research knowledge catalogue

These repositories are references for Arb Lab research and engineering. Treat their contents as candidate methods, not proven profitable strategies.

## Candidate strategy families to study

- **Statistical arbitrage / pairs:** cointegration and spread stationarity, rolling hedge-ratio stability, z-score entry/exit, half-life, borrow and short availability, funding, legging risk and correlated liquidation risk.
- **Trend / momentum:** multi-timeframe trend, volatility-scaled sizing, breakout confirmation, regime filters, time stops and trailing exits.
- **Mean reversion:** volatility-aware bands, regime-specific entry thresholds, liquidity and spread filters, time stops and stop-loss validation.
- **Market making / execution research:** maker fill probability, queue position, adverse selection, partial fills, cancel latency, fee tier and inventory risk.
- **Portfolio construction:** CVaR and drawdown-aware constraints, correlation clustering, concentration caps, turnover penalties and robust estimates.
- **Event-driven research:** explicit event timestamps, deterministic replay, idempotent event handling and reproducible strategy state.

## Source repositories

- Freqtrade: https://github.com/freqtrade/freqtrade
- Quant Trading: https://github.com/je-suis-tm/quant-trading
- CCXT: https://github.com/ccxt/ccxt
- Riskfolio-Lib: https://github.com/dcajasn/Riskfolio-Lib
- StockSharp: https://github.com/StockSharp/StockSharp
- EliteQuant: https://github.com/EliteQuant/EliteQuant
- Quant Developers Resources: https://github.com/cybergeekgyan/Quant-Developers-Resources
- Sunday Quant Scientist: https://github.com/quant-science/sunday-quant-scientist
- Howtrader: https://github.com/51bitquant/howtrader

## Review checklist before adopting a method

1. What is the hypothesis and why should the edge exist?
2. Is the data point-in-time and free from survivorship/look-ahead bias?
3. Does the backtest include actual venue costs and realistic fills?
4. Is the result stable across symbols, regimes and time windows?
5. Does walk-forward/out-of-sample performance survive?
6. What is the max drawdown, tail risk, time under water and loss clustering?
7. Does the method add diversification after correlation is considered?
8. Can Arb Lab reproduce the result with a fixed seed, pinned version and saved data provenance?
9. Does the candidate respect Arb Lab's risk gateway and Director-to-Execution-Agent architecture?

Never copy a headline backtest return into a promotion decision without reproducing the underlying test.
