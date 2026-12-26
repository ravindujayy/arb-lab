# Paperclip AI Trading Research Team Charter

## Mission
Improve the evidence quality and risk-adjusted performance of Arb Lab through reproducible research, realistic PAPER execution, and conservative risk controls. Profitability is a hypothesis to test, not a promised outcome.

## Proposed Paperclip org
Paperclip is the orchestration/control plane. It assigns bounded tasks, records agent work and costs, and enforces review/approval gates. It does not replace Arb Lab's strategy engine, exchange-data logic, execution simulator, or portfolio risk manager.

- **Research Director (planner):** prioritizes work against evidence gaps; creates scoped tasks; cannot alter runtime trading settings.
- **Quant Research Agent:** proposes hypotheses and tests causal feature/forecast quality, calibration, regime stability, and out-of-sample robustness.
- **Backtest & Validation Agent:** runs purged/embargoed walk-forward tests, multiple-testing corrections, stress tests, and reproducibility checks.
- **Execution & Cost Agent:** audits maker/taker fill assumptions, spread, slippage, fees, funding settlement, partial fills, missed fills, and stop gaps.
- **Risk & Portfolio Agent:** reviews correlated exposure, drawdown, sizing, concentration, and risk limits; may recommend stricter limits but may not relax them.
- **Code Engineer Agent:** implements approved, isolated changes on feature branches and adds tests.
- **Independent Reviewer Agent:** reviews diffs, test coverage, leakage, accounting, and whether evidence supports claims; does not author the same change.
- **Human Owner (Ravindu):** approves strategy changes, risk-limit changes, runtime mutations, PR merges, and any deployment decisions.

## Research workflow
1. Open a task with a falsifiable hypothesis, baseline, affected code, and measurable acceptance criteria.
2. Use point-in-time/casual data only; split train, validation, and test chronologically with purging/embargo as applicable.
3. Include realistic execution and all costs (fees, spread, slippage, funding, fill probability, adverse selection).
4. Report gross and net results, trade count, exposure, turnover, drawdown, expectancy, uncertainty intervals, and baseline comparison.
5. Check multiple-testing/selection bias and robustness across symbols, regimes, time windows, and parameter perturbations.
6. Independent review plus CI must pass before a PR is presented for human approval.
7. No agent may merge PRs, deploy, alter PAPER runtime state, change live credentials, or unlock LIVE trading.

## Hard safety policy
- PAPER only; LIVE remains locked.
- No exchange order-submission endpoints or real-money actions are part of agent tasks.
- Agents may read sanitized PAPER reports and historical market data; secrets and credentials must not be copied into task artifacts.
- Default-deny tool permissions. Give agents only scoped repository access and necessary read-only data access.
- Human approval required for PR merge, strategy/threshold edits, position sizing/risk limit changes, runtime state changes, or any environment/deployment changes.
- Stop/pause controls remain available to the human owner.
- No optimizing against the holdout set; any touched holdout is retired and replaced.
- Do not claim a strategy is profitable based on in-sample, paper snapshots, or a small number of trades.

## Budget and cadence (initial suggestion)
- Heartbeat cadence: research tasks on demand, scheduled reports no more than daily at first.
- Agent cost caps: set small per-agent and company-wide caps in Paperclip before enabling schedules.
- Use bounded task execution; no unbounded self-delegation or auto-hiring.
- Report blockers and costs with every completed task.

## Acceptance criteria for a candidate strategy
A candidate is only eligible for extended PAPER observation when it has:
- Positive net expectancy after all modeled costs in untouched out-of-sample periods.
- Adequate sample size and uncertainty intervals; report when evidence is inconclusive.
- Robustness across multiple symbols and market regimes, without one symbol/window dominating.
- Calibrated forecasts or explicitly labeled uncalibrated scores.
- Realistic fills and accounting reconciliation.
- Drawdown and correlated exposure within owner-approved limits.
- Independent review and green CI.

Passing these criteria is not a guarantee of future profits and does not authorize LIVE trading.

## Integration phases
1. **Governance first:** configure Paperclip locally/private, create the org and agents, use approval gates and cost budgets.
2. **Read-only research:** agents receive sanitized reports, market-data snapshots, and repository read access; generate tasks and research artifacts.
3. **Branch-based engineering:** Code Engineer can propose isolated PRs; CI and independent reviewer required; human merges.
4. **PAPER observation:** scheduled analysis can monitor PAPER outcomes and report anomalies, but cannot change runtime settings.
5. **No LIVE phase in this charter.**

## Paperclip references
- Project: https://github.com/paperclipai/paperclip
- Website: https://paperclip.ing/
- Paperclip coordinates agent runtimes through adapters and provides task assignment, heartbeats, budgets, and approvals. It is an orchestration layer, not a trading edge by itself.
