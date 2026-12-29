import assert from 'node:assert/strict';
import test from 'node:test';
import { validateWalkForward, type WalkForwardFold, type WalkForwardTrade } from '../server/integrations/walkForwardValidation.ts';
import type { ExecutionCostAssumptions } from '../server/integrations/executionCostStress.ts';

const assumptions: ExecutionCostAssumptions = {
  spreadBps: 0, slippageBpsPerSide: 0, marketImpactBpsPerSide: 0,
  fundingBpsPer8h: 0, borrowBpsPerDay: 0, stressMultiplier: 1,
};
const folds: WalkForwardFold[] = [
  { id: 'f1', trainStart: '2025-01-01T00:00:00Z', trainEnd: '2025-02-01T00:00:00Z', testStart: '2025-02-01T00:00:00Z', testEnd: '2025-03-01T00:00:00Z' },
  { id: 'f2', trainStart: '2025-01-01T00:00:00Z', trainEnd: '2025-03-01T00:00:00Z', testStart: '2025-03-01T00:00:00Z', testEnd: '2025-04-01T00:00:00Z' },
  { id: 'f3', trainStart: '2025-01-01T00:00:00Z', trainEnd: '2025-04-01T00:00:00Z', testStart: '2025-04-01T00:00:00Z', testEnd: '2025-05-01T00:00:00Z' },
];
function tradesForFold(foldIndex: number, pnl = 20): WalkForwardTrade[] {
  const month = String(foldIndex + 2).padStart(2, '0');
  return Array.from({ length: 10 }, (_, i) => ({
    id: `f${foldIndex + 1}-t${i + 1}`,
    exitTime: `2025-${month}-${String(i + 2).padStart(2, '0')}T12:00:00Z`,
    realizedPnlUsd: pnl,
    entryNotionalUsd: 1_000,
    exitNotionalUsd: 1_000,
    holdingHours: 2,
    exposure: 'LONG' as const,
    marketType: 'SPOT' as const,
  }));
}
test('validates three chronological untouched test windows after stressed costs', () => {
  const trades = [...tradesForFold(0), ...tradesForFold(1), ...tradesForFold(2)];
  const report = validateWalkForward(folds, trades, assumptions, 10_000, { candidateId: 'wf-candidate', strategyVersion: 'v1' });
  assert.equal(report.mode, 'CHRONOLOGICAL_WALK_FORWARD_RESEARCH_ONLY');
  assert.equal(report.executionAllowed, false);
  assert.equal(report.eligibleForHumanReview, true);
  assert.equal(report.foldCount, 3);
  assert.equal(report.totalTestTrades, 30);
  assert.equal(report.candidateId, 'wf-candidate');
  assert.equal(report.strategyVersion, 'v1');
  assert.equal(report.totalTestDays, 89);
  assert.ok((report.meanFoldNetReturnFraction ?? 0) > 0);
});
test('rejects overlapping or non-chronological test windows', () => {
  const invalid = [folds[0], { ...folds[1], trainEnd: '2025-02-20T00:00:00Z', testStart: '2025-02-20T00:00:00Z', testEnd: '2025-03-15T00:00:00Z' }, folds[2]];
  assert.throws(() => validateWalkForward(invalid, [], assumptions, 10_000, { candidateId: 'wf-candidate', strategyVersion: 'v1' }), /chronological and non-overlapping/);
});
test('rejects trades outside all test windows instead of silently counting them', () => {
  const trades = [...tradesForFold(0), ...tradesForFold(1), ...tradesForFold(2), {
    ...tradesForFold(0)[0], id: 'training-leak', exitTime: '2025-01-15T12:00:00Z',
  }];
  assert.throws(() => validateWalkForward(folds, trades, assumptions, 10_000, { candidateId: 'wf-candidate', strategyVersion: 'v1' }), /exactly one test window/);
});
test('fails human-review eligibility when any fold lacks the minimum trade count', () => {
  const trades = [...tradesForFold(0), ...tradesForFold(1).slice(0, 9), ...tradesForFold(2)];
  const report = validateWalkForward(folds, trades, assumptions, 10_000, { candidateId: 'wf-candidate', strategyVersion: 'v1' });
  assert.equal(report.eligibleForHumanReview, false);
  assert.match(report.foldResults[1].rejectionReasons.join(' '), /Insufficient test trades/);
});
test('rejects duplicate trade IDs and invalid timestamps', () => {
  const trades = [...tradesForFold(0), ...tradesForFold(1), ...tradesForFold(2)];
  trades[1] = { ...trades[1], id: trades[0].id };
  assert.throws(() => validateWalkForward(folds, trades, assumptions, 10_000, { candidateId: 'wf-candidate', strategyVersion: 'v1' }), /unique/);
  const badTime = [...tradesForFold(0), ...tradesForFold(1), ...tradesForFold(2)];
  badTime[0] = { ...badTime[0], exitTime: 'not-a-date' };
  assert.throws(() => validateWalkForward(folds, badTime, assumptions, 10_000, { candidateId: 'wf-candidate', strategyVersion: 'v1' }), /UTC ISO-8601/);
});
test('rejects a negative mean return after stress costs', () => {
  const trades = [...tradesForFold(0, -20), ...tradesForFold(1, -20), ...tradesForFold(2, -20)];
  const report = validateWalkForward(folds, trades, assumptions, 10_000, { candidateId: 'wf-candidate', strategyVersion: 'v1' });
  assert.equal(report.eligibleForHumanReview, false);
  assert.match(report.rejectionReasons.join(' '), /Mean fold net return/);
});

test('defaults to requiring positive net return in every fold; policy may explicitly relax it', () => {
  const trades = [...tradesForFold(0, -10), ...tradesForFold(1, 20), ...tradesForFold(2, 20)];
  const strict = validateWalkForward(folds, trades, assumptions, 10_000, { candidateId: 'wf-candidate', strategyVersion: 'v1' });
  assert.ok((strict.meanFoldNetReturnFraction ?? 0) > 0);
  assert.equal(strict.eligibleForHumanReview, false);
  assert.match(strict.foldResults[0].rejectionReasons.join(' '), /Fold net return after stressed costs is not positive/);
  const relaxed = validateWalkForward(folds, trades, assumptions, 10_000, { candidateId: 'wf-candidate', strategyVersion: 'v1' }, { requirePositiveEveryFold: false });
  assert.equal(relaxed.eligibleForHumanReview, true);
});
