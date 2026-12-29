import assert from 'node:assert/strict';
import test from 'node:test';
import {
  adaptFreqtradeReport,
  adaptHowtraderStatistics,
  adaptPairsBacktest,
  type ResearchValidationAttestation,
} from '../server/integrations/strategyCandidateAdapters.ts';
import type { WalkForwardReport } from '../server/integrations/walkForwardValidation.ts';
import { evaluateStrategyCandidate } from '../server/integrations/strategyEvaluation.ts';

const attestation: ResearchValidationAttestation = {
  costsIncluded: true, outOfSamplePassed: true, adverseCostStressPassed: true,
  paperValidated: true, noLookaheadVerified: true, completedCandlesOnly: true,
};
function walkForward(candidateId: string, strategyVersion: string, totalTestDays: number) {
  return {
    candidateId, strategyVersion, totalTestDays,
    mode: 'CHRONOLOGICAL_WALK_FORWARD_RESEARCH_ONLY' as const,
    executionAllowed: false as const, eligibleForHumanReview: true, foldCount: 3,
    totalTestTrades: 30, meanFoldNetReturnFraction: 0.02,
    foldResults: [1, 2, 3].map((n) => ({ foldId: `f${n}`, testDays: totalTestDays / 3,
      tradeCount: 10, netPnlAfterStressUsd: 20, netReturnFraction: 0.02,
      maxDrawdownFraction: 0.03, estimatedCostsUsd: 1, passed: true, rejectionReasons: [] })),
    worstFoldNetReturnFraction: 0.01, worstFoldDrawdownFraction: 0.03,
    rejectionReasons: [], limitations: [],
  };
}

test('pairs backtest percentages are normalized and walk-forward is report-derived', () => {
  const identity = { candidateId: 'pairs-1', strategyVersion: '1', testDays: 90 };
  const result = adaptPairsBacktest({
    mode: 'BACKTEST_RESEARCH_ONLY', executionAllowed: false,
    metrics: { completedTrades: 120, netReturnPct: 12, maxDrawdownPct: 6, sharpeAnnualized: 1.1 },
  }, identity, attestation, walkForward(identity.candidateId, identity.strategyVersion, identity.testDays));
  assert.equal(result.netReturnFraction, 0.12);
  assert.equal(result.maxDrawdownFraction, 0.06);
  assert.equal(result.tradeCount, 120);
  assert.equal(result.walkForwardPassed, true);
});

test('Freqtrade requires supplemental Sharpe rather than inventing it', () => {
  const identity = { candidateId: 'ft-1', strategyVersion: '1', testDays: 120 };
  const report = {
    mode: 'FREQTRADE_REPORT_RESEARCH_ONLY', executionAllowed: false,
    metrics: { totalTrades: 150, netProfitPct: 14, maxDrawdownPct: 5, profitFactor: 1.4 },
  };
  const wf = walkForward(identity.candidateId, identity.strategyVersion, identity.testDays);
  assert.throws(() => adaptFreqtradeReport(report, identity, attestation, { sharpeRatio: Number.NaN }, wf), /Sharpe/);
  const result = adaptFreqtradeReport(report, identity, attestation, { sharpeRatio: 1.2 }, wf);
  assert.equal(result.profitFactor, 1.4);
  assert.equal(result.sharpeRatio, 1.2);
});

test('Howtrader duration comes from its own totalDays and no profit factor is added', () => {
  const identity = { candidateId: 'ht-1', strategyVersion: '1' };
  const result = adaptHowtraderStatistics({
    mode: 'HOWTRADER_STATISTICS_RESEARCH_ONLY', executionAllowed: false,
    metrics: { totalTrades: 160, totalDays: 180, netReturnPct: 16, maxDrawdownPct: 7, sharpeRatio: 1.0 },
  }, identity, attestation, walkForward(identity.candidateId, identity.strategyVersion, 180));
  assert.equal(result.testDays, 180);
  assert.equal(result.profitFactor, undefined);
  const evaluation = evaluateStrategyCandidate(result);
  assert.equal(evaluation.eligibleForHumanReview, false);
  assert.equal(evaluation.executionAllowed, false);
  assert.match(evaluation.rejectionReasons.join(' '), /Evidence schema/);
});

test('rejects a walk-forward report belonging to a different candidate or version', () => {
  const identity = { candidateId: 'pairs-1', strategyVersion: '1', testDays: 90 };
  const report = { mode: 'BACKTEST_RESEARCH_ONLY', executionAllowed: false,
    metrics: { completedTrades: 120, netReturnPct: 12, maxDrawdownPct: 6, sharpeAnnualized: 1.1 } };
  assert.throws(() => adaptPairsBacktest(report, identity, attestation,
    walkForward('other-candidate', '1', 90)), /same candidate\/version/);
  assert.throws(() => adaptPairsBacktest(report, identity, attestation,
    walkForward('pairs-1', '2', 90)), /same candidate\/version/);
});

test('rejects failed, execution-capable, or undersized walk-forward reports', () => {
  const identity = { candidateId: 'pairs-1', strategyVersion: '1', testDays: 90 };
  const report = { mode: 'BACKTEST_RESEARCH_ONLY', executionAllowed: false,
    metrics: { completedTrades: 120, netReturnPct: 12, maxDrawdownPct: 6, sharpeAnnualized: 1.1 } };
  const bad = walkForward('pairs-1', '1', 90);
  assert.throws(() => adaptPairsBacktest(report, identity, attestation,
    (Object.assign({}, bad, { executionAllowed: true }) as unknown as WalkForwardReport)), /same candidate\/version/);
  assert.throws(() => adaptPairsBacktest(report, identity, attestation,
    { ...bad, eligibleForHumanReview: false }), /same candidate\/version/);
  assert.throws(() => adaptPairsBacktest(report, identity, attestation,
    { ...bad, foldCount: 2 }), /same candidate\/version/);
});

test('missing source metrics still fail closed', () => {
  const identity = { candidateId: 'pairs-2', strategyVersion: '1', testDays: 90 };
  assert.throws(() => adaptPairsBacktest({
    mode: 'BACKTEST_RESEARCH_ONLY', executionAllowed: false,
    metrics: { completedTrades: 120, netReturnPct: 12, maxDrawdownPct: 6 },
  }, identity, attestation, walkForward(identity.candidateId, identity.strategyVersion, 90)), /sharpeAnnualized/);
});
