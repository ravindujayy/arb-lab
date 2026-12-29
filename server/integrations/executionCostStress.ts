/**
 * Conservative, assumption-based execution-cost stress for research trades.
 * This module is analytical only: it never changes the paper ledger or creates orders.
 */
export interface ExecutionCostAssumptions {
  /** Full quoted spread in basis points; half-spread is charged on each leg. */
  spreadBps: number;
  /** Adverse slippage charged independently on entry and exit. */
  slippageBpsPerSide: number;
  /** Adverse market-impact estimate charged independently on each leg. */
  marketImpactBpsPerSide: number;
  /** Adverse funding rate per 8-hour interval; used only for perpetuals. */
  fundingBpsPer8h: number;
  /** Borrow rate per 24 hours; used only for short margin exposure. */
  borrowBpsPerDay: number;
  /** Multiplier applied to all estimated friction for the stress scenario. */
  stressMultiplier: number;
}
export interface ExecutionCostTrade {
  id: string;
  realizedPnlUsd: number;
  entryNotionalUsd: number;
  exitNotionalUsd: number;
  holdingHours: number;
  exposure: 'LONG' | 'SHORT';
  marketType: 'SPOT' | 'PERPETUAL' | 'MARGIN';
}
export interface ExecutionCostStressReport {
  mode: 'ASSUMPTION_BASED_COST_STRESS_ONLY';
  executionAllowed: false;
  assumptions: ExecutionCostAssumptions;
  tradeCount: number;
  grossLedgerPnlUsd: number;
  estimatedSpreadUsd: number;
  estimatedSlippageUsd: number;
  estimatedMarketImpactUsd: number;
  estimatedFundingUsd: number;
  estimatedBorrowUsd: number;
  totalEstimatedCostsUsd: number;
  stressedNetPnlUsd: number;
  stressedReturnOnStartingCapital: number;
  stressedProfitFactor: number | null;
  stressedMaxDrawdownFraction: number;
  limitations: string[];
}
const finiteNonNegative = (n: number) => Number.isFinite(n) && n >= 0;
function validateAssumptions(a: ExecutionCostAssumptions): void {
  for (const [key, value] of Object.entries(a)) {
    if (!finiteNonNegative(value)) throw new Error(`Invalid execution cost assumption: ${key}`);
  }
  if (a.stressMultiplier < 1 || a.stressMultiplier > 10) {
    throw new Error('stressMultiplier must be between 1 and 10.');
  }
}
function validateTrade(t: ExecutionCostTrade): void {
  if (!t.id || !Number.isFinite(t.realizedPnlUsd) ||
      !finiteNonNegative(t.entryNotionalUsd) || t.entryNotionalUsd <= 0 ||
      !finiteNonNegative(t.exitNotionalUsd) || t.exitNotionalUsd <= 0 ||
      !finiteNonNegative(t.holdingHours) ||
      !['LONG', 'SHORT'].includes(t.exposure) ||
      !['SPOT', 'PERPETUAL', 'MARGIN'].includes(t.marketType)) {
    throw new Error('Invalid execution cost trade; missing or non-finite fields fail closed.');
  }
}
export function stressExecutionCosts(
  trades: ExecutionCostTrade[],
  assumptions: ExecutionCostAssumptions,
  startingCapitalUsd: number,
): ExecutionCostStressReport {
  validateAssumptions(assumptions);
  if (!Array.isArray(trades) || !Number.isFinite(startingCapitalUsd) || startingCapitalUsd <= 0) {
    throw new Error('Trades and positive starting capital are required.');
  }
  trades.forEach(validateTrade);
  const totals = { spread: 0, slippage: 0, impact: 0, funding: 0, borrow: 0 };
  const stressedPnls = trades.map((t) => {
    const legs = t.entryNotionalUsd + t.exitNotionalUsd;
    const halfSpread = legs * assumptions.spreadBps / 2 / 10_000;
    const slippage = legs * assumptions.slippageBpsPerSide / 10_000;
    const impact = legs * assumptions.marketImpactBpsPerSide / 10_000;
    const funding = t.marketType === 'PERPETUAL'
      ? ((t.entryNotionalUsd + t.exitNotionalUsd) / 2) *
        assumptions.fundingBpsPer8h / 10_000 * (t.holdingHours / 8)
      : 0;
    const borrow = t.marketType === 'MARGIN' && t.exposure === 'SHORT'
      ? t.entryNotionalUsd * assumptions.borrowBpsPerDay / 10_000 * (t.holdingHours / 24)
      : 0;
    totals.spread += halfSpread;
    totals.slippage += slippage;
    totals.impact += impact;
    totals.funding += funding;
    totals.borrow += borrow;
    return t.realizedPnlUsd - (halfSpread + slippage + impact + funding + borrow) * assumptions.stressMultiplier;
  });
  const costs = Object.values(totals).reduce((sum, value) => sum + value, 0) * assumptions.stressMultiplier;
  const grossLedgerPnlUsd = trades.reduce((sum, t) => sum + t.realizedPnlUsd, 0);
  const stressedNetPnlUsd = stressedPnls.reduce((sum, pnl) => sum + pnl, 0);
  const wins = stressedPnls.filter((pnl) => pnl > 0).reduce((sum, pnl) => sum + pnl, 0);
  const losses = Math.abs(stressedPnls.filter((pnl) => pnl < 0).reduce((sum, pnl) => sum + pnl, 0));
  let balance = startingCapitalUsd, peak = startingCapitalUsd, maxDrawdown = 0;
  for (const pnl of stressedPnls) {
    balance += pnl;
    peak = Math.max(peak, balance);
    maxDrawdown = Math.max(maxDrawdown, (peak - balance) / peak);
  }
  return {
    mode: 'ASSUMPTION_BASED_COST_STRESS_ONLY',
    executionAllowed: false,
    assumptions: { ...assumptions },
    tradeCount: trades.length,
    grossLedgerPnlUsd,
    estimatedSpreadUsd: totals.spread * assumptions.stressMultiplier,
    estimatedSlippageUsd: totals.slippage * assumptions.stressMultiplier,
    estimatedMarketImpactUsd: totals.impact * assumptions.stressMultiplier,
    estimatedFundingUsd: totals.funding * assumptions.stressMultiplier,
    estimatedBorrowUsd: totals.borrow * assumptions.stressMultiplier,
    totalEstimatedCostsUsd: costs,
    stressedNetPnlUsd,
    stressedReturnOnStartingCapital: stressedNetPnlUsd / startingCapitalUsd,
    stressedProfitFactor: losses > 0 ? wins / losses : (wins > 0 ? null : 0),
    stressedMaxDrawdownFraction: maxDrawdown,
    limitations: [
      'All spread, slippage, market-impact, funding and borrow inputs are assumptions, not measured fills or verified venue rates.',
      'Funding and borrow are adverse-cost estimates; actual rates may be positive, negative, variable or venue-specific.',
      'Impact is a simplified per-side bps estimate and does not model order-book depth, participation, queue position or latency.',
      'Use chronological, independently sourced trade records; this report cannot establish out-of-sample or walk-forward validity.',
      'This report is research-only and cannot authorize, route or generate orders.',
    ],
  };
}
