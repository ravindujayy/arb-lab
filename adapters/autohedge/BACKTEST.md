# Historical Binance Spot backtesting

The deterministic engine in `historical_backtest.py` accepts validated OHLCV
bars and close-of-bar signals. `fetch_binance_spot_bars` retrieves public
Binance Spot USDT candles and excludes the currently forming candle.

## Execution and accounting assumptions

- Signals are observed only after a candle closes and execute at the next
  candle's open.
- Spot-only, long-only positions. `SHORT` is rejected; it is not simulated
  as a short sale.
- Default starting cash is 10,000 quote units, 0.10% fee per side, 5 bps
  slippage per side, 1% equity risk per trade and a 20% position-notional cap.
- Default stop loss is 2% and take profit is 4%, measured from the slipped
  entry fill.
- Stops and targets are checked against candle high/low. If both are touched
  in one candle, stop loss is assumed first.
- Any open position is liquidated at the final completed candle close.

## Example

The caller must supply a signal for every candle. A signal at index `i` is
known only after candle `i` closes.

```python
from adapters.autohedge.historical_backtest import (
    fetch_binance_spot_bars,
    run_backtest,
)

bars = fetch_binance_spot_bars("BTCUSDT", interval="1h", limit=1000)

# Replace this illustrative HOLD-only list with a separately validated,
# no-look-ahead strategy signal series of exactly the same length.
signals = ["HOLD"] * len(bars)

report = run_backtest(bars, signals)
print(report["metrics"])
print(report["out_of_sample"])
print(report["benchmarks"])
```

## Reported outputs

Net return, trade count, win rate, average net trade P&L, profit factor,
maximum drawdown, exposure, fees, estimated slippage, trade ledger, equity
curve, buy-and-hold benchmark, no-trade benchmark and a chronological
out-of-sample holdout.

## Important limitations

This engine does not invent a strategy or convert an LLM's prose into signals.
The signal series must be produced separately and must be audited for
look-ahead bias. OHLCV cannot reveal the sequence of intrabar prices; the
stop-first rule is deliberately conservative but cannot recreate tick-level
fills. Spread, market impact, latency, partial fills, liquidity, taxes and
exchange-specific fee tiers are not modeled. A historical result is not proof
of future profitability and does not authorize live trading.

The engine has no wallet, private-key, exchange-order, or live execution
integration. It does not modify AutoHedge's Director, Execution-Agent,
Execution-Agent prompt, or handoff wiring.
