import assert from 'node:assert/strict';
import test from 'node:test';
import { stressExecutionCosts, type ExecutionCostAssumptions, type ExecutionCostTrade } from '../server/integrations/executionCostStress.ts';
const assumptions: ExecutionCostAssumptions = {
  spreadBps: 4, slippageBpsPerSide: 3, marketImpactBpsPerSide: 2,
  fundingBpsPer8h: 1, borrowBpsPerDay: 5, stressMultiplier: 1.5,
};
const trade = (overrides: Partial<ExecutionCostTrade> = {}): ExecutionCostTrade => ({
  id: 't1', realizedPnlUsd: 20, entryNotionalUsd: 1_000, exitNotionalUsd: 1_010,
  holdingHours: 16, exposure: 'LONG', marketType: 'SPOT', ...overrides,
});
test('charges spread, slippage and impact on both legs with stress multiplier', () => {
  const report = stressExecutionCosts([trade()], assumptions, 10_000);
  assert.equal(report.executionAllowed, false);
  assert.equal(report.estimatedSpreadUsd, 0.603);
  assert.equal(report.estimatedSlippageUsd, 0.9045);
  assert.equal(report.estimatedMarketImpactUsd, 0.603);
  assert.equal(report.estimatedFundingUsd, 0);
  assert.ok(Math.abs(report.stressedNetPnlUsd - 17.8895) < 1e-10);
});
test('applies funding to perpetuals and borrow only to short margin trades', () => {
  const report = stressExecutionCosts([
    trade({ marketType: 'PERPETUAL', holdingHours: 16 }),
    trade({ id: 't2', marketType: 'MARGIN', exposure: 'SHORT', holdingHours: 24 }),
  ], assumptions, 10_000);
  assert.ok(report.estimatedFundingUsd > 0);
  assert.ok(report.estimatedBorrowUsd > 0);
});
test('does not charge funding or borrow to spot positions', () => {
  const report = stressExecutionCosts([trade()], assumptions, 10_000);
  assert.equal(report.estimatedFundingUsd, 0);
  assert.equal(report.estimatedBorrowUsd, 0);
});
test('fails closed on invalid assumptions, trades and capital', () => {
  assert.throws(() => stressExecutionCosts([trade()], { ...assumptions, slippageBpsPerSide: -1 }, 10_000));
  assert.throws(() => stressExecutionCosts([trade({ holdingHours: Number.NaN })], assumptions, 10_000));
  assert.throws(() => stressExecutionCosts([trade()], assumptions, 0));
});
test('reports negative net performance and stressed drawdown after costs', () => {
  const report = stressExecutionCosts([trade({ realizedPnlUsd: 0.1 })], assumptions, 10_000);
  assert.ok(report.stressedNetPnlUsd < 0);
  assert.ok(report.stressedMaxDrawdownFraction > 0);
});
