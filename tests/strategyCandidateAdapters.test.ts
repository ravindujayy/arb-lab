import assert from 'node:assert/strict';
import test from 'node:test';
import {
  adaptFreqtradeReport,
  adaptHowtraderStatistics,
  adaptPairsBacktest,
  type ResearchValidationAttestation,
} from '../server/integrations/strategyCandidateAdapters.ts';

const attestation: ResearchValidationAttestation = {
  costsIncluded: true,
  outOfSamplePassed: true,
  walkForwardPassed: true,
  adverseCostStressPassed: true,
  paperValidated: true,
  noLookaheadVerified: true,
  completedCandlesOnly: true,
};

test('pairs backtest percentages are normalized to fractions', () => {
  const result = adaptPairsBacktest({
    mode: 'BACKTEST_RESEARCH_ONLY', executionAllowed: false,
    metrics: { completedTrades: 120, netReturnPct: 12, maxDrawdownPct: 6, sharpeAnnualized: 1.1 },
  }, { candidateId: 'pairs-1', strategyVersion: '1', testDays: 90 }, attestation);
  assert.equal(result.netReturnFraction, 0.12);
  assert.equal(result.maxDrawdownFraction, 0.06);
  assert.equal(result.tradeCount, 120);
});

test('Freqtrade requires supplemental Sharpe rather than inventing it', () => {
  const report = {
    mode: 'FREQTRADE_REPORT_RESEARCH_ONLY', executionAllowed: false,
    metrics: { totalTrades: 150, netProfitPct: 14, maxDrawdownPct: 5, profitFactor: 1.4 },
  };
  assert.throws(() => adaptFreqtradeReport(
    report, { candidateId: 'ft-1', strategyVersion: '1', testDays: 120 }, attestation,
    { sharpeRatio: Number.NaN },
  ), /Sharpe/);
  const result = adaptFreqtradeReport(
    report, { candidateId: 'ft-1', strategyVersion: '1', testDays: 120 }, attestation,
    { sharpeRatio: 1.2 },
  );
  assert.equal(result.profitFactor, 1.4);
  assert.equal(result.sharpeRatio, 1.2);
});

test('Howtrader duration comes from its own reported totalDays and no profit factor is added', () => {
  const result = adaptHowtraderStatistics({
    mode: 'HOWTRADER_STATISTICS_RESEARCH_ONLY', executionAllowed: false,
    metrics: { totalTrades: 160, totalDays: 180, netReturnPct: 16, maxDrawdownPct: 7, sharpeRatio: 1.0 },
  }, { candidateId: 'ht-1', strategyVersion: '1' }, attestation);
  assert.equal(result.testDays, 180);
  assert.equal(result.profitFactor, undefined);
});

test('rejects execution-capable or wrong-mode reports', () => {
  assert.throws(() => adaptPairsBacktest({
    mode: 'BACKTEST_RESEARCH_ONLY', executionAllowed: true, metrics: {},
  }, { candidateId: 'x', strategyVersion: '1', testDays: 90 }, attestation), /research-only/);
});

test('missing metrics fail closed instead of being inferred', () => {
  assert.throws(() => adaptPairsBacktest({
    mode: 'BACKTEST_RESEARCH_ONLY', executionAllowed: false,
    metrics: { completedTrades: 120, netReturnPct: 12, maxDrawdownPct: 6 },
  }, { candidateId: 'pairs-2', strategyVersion: '1', testDays: 90 }, attestation), /sharpeAnnualized/);
});
