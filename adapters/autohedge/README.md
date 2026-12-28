# AutoHedge strategy-quality overlay

This overlay improves the analysis and decision quality upstream of the
existing Execution-Agent. It does **not** remove, replace, bypass, reorder or
rewrite the Execution-Agent, its prompt, or the Director's handoff capability.

## What changes

- Director: market-regime-first workflow, competing hypotheses, candidate
  ranking by conservative net expectancy, explicit rejection/no-trade criteria.
- Quant: strict data-quality checks, multi-timeframe analysis, cost-aware
  expectancy, walk-forward validation, sample-size disclosure and calibrated
  confidence.
- Risk: stop-distance sizing, tail-risk and correlation review, portfolio
  concentration, drawdown awareness, and explicit no-trade conditions.
- Sentiment: timestamped source provenance, fact-versus-rumor separation,
  catalyst novelty and duplicate/staleness checks.

## What does not change

- `EXECUTION_PROMPT` is not overwritten.
- `execution_agent` is not modified.
- `ALL_AGENTS` remains intact.
- `director_agent` retains its existing handoff list, including
  `Execution-Agent`.
- The overlay does not add exchange credentials, wallet keys, signing code,
  order-routing code or new execution APIs.

## Loading order

The overlay must be applied to the upstream `autohedge.prompts` module
**before** importing `autohedge.workers`, because upstream workers instantiate
their agents at module import time:

```python
import autohedge.prompts as prompts
from adapters.autohedge.strategy_overlay import apply_strategy_overlay

apply_strategy_overlay(prompts)

# Import only after applying the overlay. This constructs the existing
# upstream agents with the improved research prompts while retaining the
# original execution prompt and handoff wiring.
from autohedge import workers
```

This is a prompt/decision-quality improvement, not proof of profitability.
The current upstream Quant-Agent is an LLM agent; these instructions do not
magically create a verified OHLCV computation engine. A production rollout
must connect timestamped market data and deterministic indicator/backtest
calculations, then verify every reported metric against that data.

## Validation required before paper or live use

1. Confirm the effective `EXECUTION_PROMPT` hash matches the pinned upstream
   version.
2. Confirm `execution_agent` remains in `ALL_AGENTS` and the Director can
   still hand off to it.
3. Run chronological walk-forward tests with realistic fees, spread and
   slippage; compare against buy-and-hold and no-trade baselines.
4. Report net expectancy, profit factor, max drawdown, expected shortfall,
   trade count, exposure and parameter sensitivity by regime.
5. Paper trade across trending, ranging, high-volatility and low-liquidity
   periods. Do not claim a profit improvement until replicated out of sample.

Never paste API keys, wallet private keys or seed phrases into chat or source
control. Use deployment secrets and keep wallet/signing material separate
from research and backtest services.
