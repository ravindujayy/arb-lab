import assert from 'node:assert/strict';
import test from 'node:test';
import { evaluateMatchedRandomEntryBenchmark } from '../server/integrations/matchedRandomEntryBenchmark.ts';

test('benchmark samples equal-count random baskets reproducibly from fixed seed', () => {
  const input = {
    candidateNetReturns: Array(20).fill(0.02),
    randomEntryNetReturns: Array.from({ length: 100 }, (_, i) => (i - 50) / 10_000),
    seed: 12345,
    trials: 500,
  };
  const first = evaluateMatchedRandomEntryBenchmark(input);
  const second = evaluateMatchedRandomEntryBenchmark(input);
  assert.deepEqual(first, second);
  assert.equal(first.mode, 'MATCHED_RANDOM_ENTRY_BENCHMARK_RESEARCH_ONLY');
  assert.equal(first.executionAllowed, false);
  assert.equal(first.candidateTradeCount, 20);
  assert.equal(first.randomPoolTradeCount, 100);
  assert.equal(first.trials, 500);
  assert.ok(first.candidateMinusRandomMean > 0);
  assert.ok(first.empiricalOneSidedPValue >= 0 && first.empiricalOneSidedPValue <= 1);
});

test('candidate underperforming random baseline has no positive benchmark difference', () => {
  const result = evaluateMatchedRandomEntryBenchmark({
    candidateNetReturns: Array(10).fill(-0.01),
    randomEntryNetReturns: Array.from({ length: 50 }, () => 0.01),
    seed: 9,
    trials: 100,
  });
  assert.equal(result.candidateOutperformedRandomMean, false);
  assert.ok(result.candidateMinusRandomMean < 0);
  assert.equal(result.empiricalOneSidedPValue, 1);
});

test('rejects malformed returns, undersized pool, invalid seed and trial count', () => {
  assert.throws(() => evaluateMatchedRandomEntryBenchmark({
    candidateNetReturns: [], randomEntryNetReturns: [0.1], seed: 1,
  }), /non-empty/);
  assert.throws(() => evaluateMatchedRandomEntryBenchmark({
    candidateNetReturns: [0.1, 0.2], randomEntryNetReturns: [0.1], seed: 1,
  }), /at least as many trades/);
  assert.throws(() => evaluateMatchedRandomEntryBenchmark({
    candidateNetReturns: [0.1], randomEntryNetReturns: [Number.NaN], seed: 1,
  }), /finite net returns/);
  assert.throws(() => evaluateMatchedRandomEntryBenchmark({
    candidateNetReturns: [0.1], randomEntryNetReturns: [0.2], seed: -1,
  }), /unsigned 32-bit/);
  assert.throws(() => evaluateMatchedRandomEntryBenchmark({
    candidateNetReturns: [0.1], randomEntryNetReturns: [0.2], seed: 1, trials: 0,
  }), /Trials must be/);
});
