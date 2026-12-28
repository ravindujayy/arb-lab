/**
 * Matched random-entry benchmark statistics for precomputed net trade returns.
 * Upstream must generate candidate and random-entry trade outcomes with identical
 * universe, test windows, exits, sizing, and friction assumptions. This module
 * does not generate signals or orders.
 */
export interface MatchedRandomEntryInput {
  candidateNetReturns: number[];
  randomEntryNetReturns: number[];
  seed: number;
  trials?: number;
}
export interface MatchedRandomEntryReport {
  mode: 'MATCHED_RANDOM_ENTRY_BENCHMARK_RESEARCH_ONLY';
  executionAllowed: false;
  candidateTradeCount: number;
  randomPoolTradeCount: number;
  trials: number;
  seed: number;
  candidateMeanNetReturn: number;
  randomMeanOfTrialMeans: number;
  randomMean95thPercentile: number;
  candidateMinusRandomMean: number;
  empiricalOneSidedPValue: number;
  candidateOutperformedRandomMean: boolean;
  limitations: string[];
}
function mean(values: number[]): number {
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}
function validateReturns(values: number[], label: string): void {
  if (!Array.isArray(values) || values.length === 0 ||
      values.some((value) => !Number.isFinite(value))) {
    throw new Error(label + ' must be a non-empty array of finite net returns.');
  }
}
function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state += 0x6D2B79F5;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function percentile(values: number[], p: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  const index = (sorted.length - 1) * p;
  const lower = Math.floor(index);
  const upper = Math.ceil(index);
  return sorted[lower] + (sorted[upper] - sorted[lower]) * (index - lower);
}
/**
 * Compares candidate mean net trade return with repeatedly sampled, equal-count
 * random-entry benchmark baskets drawn without replacement from the supplied pool.
 */
export function evaluateMatchedRandomEntryBenchmark(
  input: MatchedRandomEntryInput,
): MatchedRandomEntryReport {
  validateReturns(input?.candidateNetReturns, 'Candidate returns');
  validateReturns(input?.randomEntryNetReturns, 'Random-entry returns');
  if (input.randomEntryNetReturns.length < input.candidateNetReturns.length) {
    throw new Error('Random-entry pool must contain at least as many trades as the candidate sample.');
  }
  if (!Number.isInteger(input.seed) || input.seed < 0 || input.seed > 0xFFFFFFFF) {
    throw new Error('Seed must be an unsigned 32-bit integer.');
  }
  const trials = input.trials ?? 10_000;
  if (!Number.isInteger(trials) || trials < 1 || trials > 1_000_000) {
    throw new Error('Trials must be an integer between 1 and 1000000.');
  }
  const random = seededRandom(input.seed);
  const sampleSize = input.candidateNetReturns.length;
  const pool = input.randomEntryNetReturns;
  const trialMeans: number[] = [];
  let atLeastCandidate = 0;
  const candidateMean = mean(input.candidateNetReturns);
  for (let trial = 0; trial < trials; trial += 1) {
    // Partial Fisher-Yates shuffle: each trial samples a unique equal-sized subset.
    const indices = pool.map((_, index) => index);
    let sum = 0;
    for (let i = 0; i < sampleSize; i += 1) {
      const j = i + Math.floor(random() * (indices.length - i));
      [indices[i], indices[j]] = [indices[j], indices[i]];
      sum += pool[indices[i]];
    }
    const trialMean = sum / sampleSize;
    trialMeans.push(trialMean);
    if (trialMean >= candidateMean) atLeastCandidate += 1;
  }
  const randomMean = mean(trialMeans);
  return {
    mode: 'MATCHED_RANDOM_ENTRY_BENCHMARK_RESEARCH_ONLY',
    executionAllowed: false,
    candidateTradeCount: sampleSize,
    randomPoolTradeCount: pool.length,
    trials,
    seed: input.seed,
    candidateMeanNetReturn: candidateMean,
    randomMeanOfTrialMeans: randomMean,
    randomMean95thPercentile: percentile(trialMeans, 0.95),
    candidateMinusRandomMean: candidateMean - randomMean,
    empiricalOneSidedPValue: (atLeastCandidate + 1) / (trials + 1),
    candidateOutperformedRandomMean: candidateMean > randomMean,
    limitations: [
      'The random-entry return pool must be generated upstream using the same universe, untouched test windows, exits, sizing, and cost model as the candidate.',
      'Sampling without replacement controls basket size, but does not model time-series dependence or overlapping position exposure.',
      'The empirical p-value is descriptive and does not correct for multiple strategy trials or selection bias.',
      'A positive benchmark difference is not proof of predictive edge, profitability, or future performance.',
      'This report is research-only and never authorizes strategy approval or order generation.',
    ],
  };
}
