/**
 * Engine-agnostic research candidate gate.
 *
 * All return/drawdown values are fractions (0.10 = 10%), never percentage
 * points. This module only evaluates research evidence; it cannot submit or
 * construct orders and always returns executionAllowed=false.
 */
export interface StrategyCandidateEvidence {
  candidateId: string;
  source: string;
  strategyVersion: string;
  tradeCount: number;
  testDays: number;
  netReturnFraction: number;
  maxDrawdownFraction: number;
  sharpeRatio: number;
  profitFactor?: number;
  costsIncluded: boolean;
  outOfSamplePassed: boolean;
  walkForwardPassed: boolean;
  adverseCostStressPassed: boolean;
  paperValidated: boolean;
  noLookaheadVerified: boolean;
  completedCandlesOnly: boolean;
}

export interface StrategyEvaluationPolicy {
  minTrades?: number;
  minTestDays?: number;
  minNetReturnFraction?: number;
  maxDrawdownFraction?: number;
  minSharpeRatio?: number;
  minProfitFactor?: number;
}

export interface StrategyEvaluationResult {
  candidateId: string;
  source: string;
  eligibleForHumanReview: boolean;
  executionAllowed: false;
  score: number | null;
  rejectionReasons: string[];
  normalizedMetrics: {
    netReturnFraction: number;
    maxDrawdownFraction: number;
    sharpeRatio: number;
    profitFactor?: number;
  } | null;
}

const DEFAULT_POLICY: Required<StrategyEvaluationPolicy> = {
  minTrades: 100,
  minTestDays: 30,
  minNetReturnFraction: 0,
  maxDrawdownFraction: 0.10,
  minSharpeRatio: 0.75,
  minProfitFactor: 1.10,
};

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

export function evaluateStrategyCandidate(
  input: StrategyCandidateEvidence,
  policy: StrategyEvaluationPolicy = {},
): StrategyEvaluationResult {
  const rules = { ...DEFAULT_POLICY, ...policy };
  const reasons: string[] = [];
  const invalidPolicy = !Number.isInteger(rules.minTrades) || rules.minTrades < 1 ||
    !Number.isInteger(rules.minTestDays) || rules.minTestDays < 1 ||
    !isFiniteNumber(rules.minNetReturnFraction) || rules.minNetReturnFraction < 0 ||
    !isFiniteNumber(rules.maxDrawdownFraction) || rules.maxDrawdownFraction < 0 || rules.maxDrawdownFraction > 1 ||
    !isFiniteNumber(rules.minSharpeRatio) || rules.minSharpeRatio < 0 ||
    !isFiniteNumber(rules.minProfitFactor) || rules.minProfitFactor < 1;
  if (invalidPolicy) reasons.push('Evaluation policy contains invalid thresholds.');
  const invalid = !input || !isNonEmptyString(input.candidateId) ||
    !isNonEmptyString(input.source) || !isNonEmptyString(input.strategyVersion) ||
    !Number.isInteger(input.tradeCount) || input.tradeCount < 0 ||
    !Number.isInteger(input.testDays) || input.testDays < 0 ||
    !isFiniteNumber(input.netReturnFraction) || input.netReturnFraction < -1 ||
    !isFiniteNumber(input.maxDrawdownFraction) || input.maxDrawdownFraction < 0 || input.maxDrawdownFraction > 1 ||
    !isFiniteNumber(input.sharpeRatio) ||
    (!isFiniteNumber(input.profitFactor) || input.profitFactor < 0);

  if (invalid) {
    return {
      candidateId: isNonEmptyString(input?.candidateId) ? input.candidateId : 'invalid-candidate',
      source: isNonEmptyString(input?.source) ? input.source : 'unknown',
      eligibleForHumanReview: false,
      executionAllowed: false,
      score: null,
      rejectionReasons: ['Evidence schema contains missing, invalid, or non-finite metrics.'],
      normalizedMetrics: null,
    };
  }

  if (input.tradeCount < rules.minTrades) reasons.push(`Insufficient trades: ${input.tradeCount} < ${rules.minTrades}.`);
  if (input.testDays < rules.minTestDays) reasons.push(`Insufficient test duration: ${input.testDays} days < ${rules.minTestDays} days.`);
  if (input.netReturnFraction <= rules.minNetReturnFraction) reasons.push('Net return does not exceed the required threshold after costs.');
  if (input.maxDrawdownFraction > rules.maxDrawdownFraction) reasons.push(`Maximum drawdown exceeds policy: ${(input.maxDrawdownFraction * 100).toFixed(2)}% > ${(rules.maxDrawdownFraction * 100).toFixed(2)}%.`);
  if (input.sharpeRatio < rules.minSharpeRatio) reasons.push(`Sharpe ratio is below policy: ${input.sharpeRatio} < ${rules.minSharpeRatio}.`);
  if (!isFiniteNumber(input.profitFactor)) {
    reasons.push('Profit factor evidence is missing or invalid.');
  } else if (input.profitFactor < rules.minProfitFactor) {
    reasons.push(`Profit factor is below policy: ${input.profitFactor} < ${rules.minProfitFactor}.`);
  }

  if (input.costsIncluded !== true) reasons.push('Trading costs are not evidenced as included.');
  if (input.outOfSamplePassed !== true) reasons.push('Out-of-sample validation is missing or failed.');
  if (input.walkForwardPassed !== true) reasons.push('Walk-forward validation is missing or failed.');
  if (input.adverseCostStressPassed !== true) reasons.push('Adverse-cost stress validation is missing or failed.');
  if (input.paperValidated !== true) reasons.push('PAPER/shadow validation is missing or failed.');
  if (input.noLookaheadVerified !== true) reasons.push('No-lookahead verification is missing or failed.');
  if (input.completedCandlesOnly !== true) reasons.push('Completed-candle-only data integrity is not verified.');

  const eligible = reasons.length === 0;
  // A transparent ranking aid, not a probability or profit forecast.
  const score = eligible
    ? Number((Math.max(0, input.netReturnFraction) * 100 + Math.min(input.sharpeRatio, 5) * 2 -
      input.maxDrawdownFraction * 100 + Math.min(input.tradeCount, 1000) / 1000).toFixed(4))
    : null;

  return {
    candidateId: input.candidateId,
    source: input.source,
    eligibleForHumanReview: eligible,
    executionAllowed: false,
    score,
    rejectionReasons: reasons,
    normalizedMetrics: {
      netReturnFraction: input.netReturnFraction,
      maxDrawdownFraction: input.maxDrawdownFraction,
      sharpeRatio: input.sharpeRatio,
      profitFactor: input.profitFactor,
    },
  };
}
