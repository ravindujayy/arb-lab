import assert from 'node:assert/strict';
import test from 'node:test';
import { evaluateStrategyCandidate, type StrategyCandidateEvidence } from '../server/integrations/strategyEvaluation.ts';

function evidence(overrides: Partial<StrategyCandidateEvidence> = {}): StrategyCandidateEvidence {
  return {
    candidateId: 'ema-trend-v1',
    source: 'autohedge',
    strategyVersion: '1.0.0',
    tradeCount: 240,
    testDays: 180,
    netReturnFraction: 0.18,
    maxDrawdownFraction: 0.07,
    sharpeRatio: 1.25,
    profitFactor: 1.32,
    costsIncluded: true,
    outOfSamplePassed: true,
    walkForwardPassed: true,
    adverseCostStressPassed: true,
    paperValidated: true,
    noLookaheadVerified: true,
    completedCandlesOnly: true,
    ...overrides,
  };
}

test('eligible evidence is marked for human review only, never execution', () => {
  const result = evaluateStrategyCandidate(evidence());
  assert.equal(result.eligibleForHumanReview, true);
  assert.equal(result.executionAllowed, false);
  assert.equal(result.rejectionReasons.length, 0);
  assert.ok(typeof result.score === 'number');
});

test('missing evidence fails closed', () => {
  const result = evaluateStrategyCandidate(evidence({ paperValidated: false }));
  assert.equal(result.eligibleForHumanReview, false);
  assert.match(result.rejectionReasons.join(' '), /PAPER\/shadow/);
});

test('excessive drawdown is rejected', () => {
  const result = evaluateStrategyCandidate(evidence({ maxDrawdownFraction: 0.101 }));
  assert.equal(result.eligibleForHumanReview, false);
  assert.match(result.rejectionReasons.join(' '), /drawdown/);
});

test('negative net return after costs is rejected', () => {
  const result = evaluateStrategyCandidate(evidence({ netReturnFraction: -0.02 }));
  assert.equal(result.eligibleForHumanReview, false);
  assert.match(result.rejectionReasons.join(' '), /Net return/);
});

test('insufficient sample size is rejected', () => {
  const result = evaluateStrategyCandidate(evidence({ tradeCount: 99, testDays: 29 }));
  assert.equal(result.eligibleForHumanReview, false);
  assert.equal(result.rejectionReasons.length >= 2, true);
});

test('non-finite and out-of-range metrics fail closed', () => {
  const result = evaluateStrategyCandidate(evidence({ sharpeRatio: Number.NaN }));
  assert.equal(result.eligibleForHumanReview, false);
  assert.equal(result.score, null);
});

test('low profit factor is rejected when the source provides it', () => {
  const result = evaluateStrategyCandidate(evidence({ profitFactor: 1.02 }));
  assert.equal(result.eligibleForHumanReview, false);
  assert.match(result.rejectionReasons.join(' '), /Profit factor/);
});

test('missing profit factor fails closed because the policy requires it', () => {
  const { profitFactor: _notProvided, ...withoutProfitFactor } = evidence();
  const result = evaluateStrategyCandidate(withoutProfitFactor as StrategyCandidateEvidence);
  assert.equal(result.eligibleForHumanReview, false);
  assert.equal(result.executionAllowed, false);
  assert.equal(result.score, null);
  assert.equal(result.normalizedMetrics, null);
});

test('return and drawdown use fraction units, so percentage-point inputs fail validation', () => {
  const result = evaluateStrategyCandidate(evidence({ maxDrawdownFraction: 7 }));
  assert.equal(result.eligibleForHumanReview, false);
  assert.equal(result.normalizedMetrics, null);
});

test('invalid evaluation policy thresholds fail closed', () => {
  const result = evaluateStrategyCandidate(evidence(), { maxDrawdownFraction: 1.5 });
  assert.equal(result.eligibleForHumanReview, false);
  assert.equal(result.executionAllowed, false);
  assert.equal(result.score, null);
  assert.match(result.rejectionReasons.join(' '), /invalid thresholds/i);
});

test('rejects permissive negative return and Sharpe policy floors', () => {
  for (const policy of [{ minNetReturnFraction: -0.01 }, { minSharpeRatio: -0.1 }, { minProfitFactor: 0.9 }]) {
    const result = evaluateStrategyCandidate(evidence(), policy);
    assert.equal(result.eligibleForHumanReview, false);
    assert.equal(result.executionAllowed, false);
    assert.equal(result.score, null);
    assert.match(result.rejectionReasons.join(' '), /invalid thresholds/i);
  }
});

test('rejects candidates with unverified cost, lookahead, candle, or stress evidence', () => {
  const result = evaluateStrategyCandidate(evidence({
    costsIncluded: false,
    noLookaheadVerified: false,
    completedCandlesOnly: false,
    adverseCostStressPassed: false,
  }));
  assert.equal(result.eligibleForHumanReview, false);
  assert.equal(result.rejectionReasons.length, 4);
});
