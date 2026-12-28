# Multi-market EMA backtest matrix

Run from the repository root:

```bash
python -m adapters.autohedge.backtest_matrix
```

Defaults are BTCUSDT, ETHUSDT, BNBUSDT, SOLUSDT, XRPUSDT across 1h, 4h and 1d candles, requesting up to 1,000 completed candles per market. Each market is fetched sequentially from Binance's public Spot API to avoid unnecessary request bursts.

A smaller smoke run:

```bash
python -m adapters.autohedge.backtest_matrix --symbols BTCUSDT,ETHUSDT --intervals 1h,4h --limit 500 --output data/smoke-matrix.json
```

The JSON report retains failed markets, per-market full-period and chronological holdout metrics, buy-and-hold comparison, fee/slippage assumptions and the exact requested configuration. A failed fetch is never converted into a zero return. Each pair/timeframe is a separate hypothetical portfolio starting with the configured initial cash. For the holdout, EMA/RSI indicators retain their prior-candle warm-up, but the strategy's in-position state is reset at the chronological boundary; this prevents a pre-holdout position from being mistaken for an open position in the independently initialized holdout portfolio.

The ranking is descriptive only and sorted by holdout net return, then full-period drawdown. It is not a strategy-selection guarantee; compare trade counts, drawdown, profit factor, and buy-and-hold as well. The EMA/RSI parameters are fixed and not optimized on the holdout.

This runner uses only public market data. It does not access an account, wallet, private key, or order endpoint. It does not change AutoHedge's Director-to-Execution-Agent handoff or order-generation flow.
