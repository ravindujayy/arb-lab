# AutoHedge Binance Spot market-data layer

This adds deterministic, public Binance Spot OHLCV context to AutoHedge's
existing Director task. It does not modify the upstream agent definitions,
handoffs, Execution-Agent prompt, or order-generation flow.

## Data path

1. Validate the symbol through Binance `exchangeInfo`: active `TRADING`,
   Spot-enabled, USDT quote.
2. Fetch public klines from `/api/v3/klines`.
3. Exclude the currently forming candle and reject malformed, duplicate,
   non-finite or insufficient data.
4. Calculate EMA20/50/200, RSI14, ATR14, 30-bar realized volatility,
   previous-20-bar volume ratio, 49-bar support/resistance and a transparent
   EMA-alignment regime label.
5. Append the JSON evidence and source timestamp to the task passed to the
   existing AutoHedge instance.

No API key is required for these public market-data endpoints. The module
does not request account balances, wallet details or exchange permissions.

## Usage

Apply the strategy prompt overlay before importing upstream workers, then
build the enriched task and call the same existing AutoHedge entry point:

```python
import autohedge.prompts as prompts
from adapters.autohedge.strategy_overlay import apply_strategy_overlay

apply_strategy_overlay(prompts)

from autohedge.main import AutoHedge
from adapters.autohedge.binance_market_data import build_autohedge_task

task = build_autohedge_task(
    "Analyze the strongest available Spot opportunities. "
    "Use the evidence, explain risks, and reject weak setups.",
    symbols=["BTCUSDT", "ETHUSDT", "SOLUSDT"],
    interval="1h",
    limit=500,
)

bot = AutoHedge(output_type="str")
result = bot.run(task)
print(result)
```

This invokes the original Director workflow, including its original
Execution-Agent handoff and order-generation behavior. The market-data layer
does not alter that flow. Use a staging/paper environment while validating
the strategy; do not attach live wallet/exchange secrets to this data module.

## Limitations

- This is a deterministic indicator snapshot, not a strategy backtest and not
  a prediction.
- The regime label is a simple EMA alignment heuristic, not a calibrated
  probability.
- Support/resistance are simple rolling extrema, not order-book liquidity.
- Spread, slippage, fees, funding, correlation and portfolio exposure are not
  inferred from candles. Those must be supplied by separate validated
  components before calculating net expectancy or sizing.
- Only completed candles are included. Results depend on interval and data
  window. Compare multiple intervals explicitly rather than mixing them.
- No performance or profitability improvement is claimed without out-of-sample
  tests and paper-trading evidence.

Install `httpx` in the AutoHedge runtime. All tests are offline and mock
network access.
