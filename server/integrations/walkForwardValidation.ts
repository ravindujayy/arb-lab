/**
 * Chronological walk-forward validation for already-generated research trades.
 * It validates time boundaries and evaluates only each fold's untouched test trades.
 * It does not fit strategies, access market data, or create orders.
 */
import {
  stressExecutionCosts,
  type ExecutionCostAssumptions,
  type ExecutionCostTrade,
} from './executionCostStress.ts';

export interface WalkForwardFold {
  id: string;
  trainStart: string;
  trainEnd: string;
  testStart: string;
  testEnd: string;
}

export interface WalkForwardTrade extends ExecutionCostTrade {
  /** UTC ISO timestamp when the trade was closed; attribution uses exit time. */
  exitTime: string;
}

export interface WalkForwardPolicy {
  minFolds?: number;
  minTradesPerFold?: number;
  maxDrawdownFraction?: number;
  requirePositiveEveryFold?: boolean;
}

export interface WalkForwardFoldResult {
  foldId: string;
  testDays: number;
  tradeCount: number;
  netPnlAfterStressUsd: number;
  netReturnFraction: number;
  maxDrawdownFraction: number;
  estimatedCostsUsd: number;
  passed: boolean;
  rejectionReasons: string[];
}

export interface WalkForwardReport {
  candidateId: string;
  strategyVersion: string;
  totalTestDays: number;
  mode: 'CHRONOLOGICAL_WALK_FORWARD_RESEARCH_ONLY';
  executionAllowed: false;
  eligibleForHumanReview: boolean;
  foldCount: number;
  totalTestTrades: number;
  meanFoldNetReturnFraction: number | null;
  worstFoldNetReturnFraction: number | null;
  worstFoldDrawdownFraction: number | null;
  foldResults: WalkForwardFoldResult[];
  rejectionReasons: string[];
  limitations: string[];
}

const DAY_MS = 86_400_000;
const finiteNonNegative = (n: number) => Number.isFinite(n) && n >= 0;

function timestamp(value: string, label: string): number {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/.test(value)) {
    throw new Error(`${label} must be a UTC ISO-8601 timestamp ending in Z.`);
  }
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) throw new Error(`Invalid timestamp for ${label}.`);
  return parsed;
}

function validateFolds(folds: WalkForwardFold[]): Array<WalkForwardFold & {
  trainStartMs: number; trainEndMs: number; testStartMs: number; testEndMs: number;
}> {
  if (!Array.isArray(folds) || folds.length === 0) throw new Error('At least one walk-forward fold is required.');
  const ids = new Set<string>();
  let previousTestEnd = -Infinity;
  return folds.map((fold, index) => {
    if (!fold || typeof fold.id !== 'string' || !fold.id.trim() || ids.has(fold.id)) {
      throw new Error('Fold IDs must be non-empty and unique.');
    }
    ids.add(fold.id);
    const trainStartMs = timestamp(fold.trainStart, `fold ${fold.id} trainStart`);
    const trainEndMs = timestamp(fold.trainEnd, `fold ${fold.id} trainEnd`);
    const testStartMs = timestamp(fold.testStart, `fold ${fold.id} testStart`);
    const testEndMs = timestamp(fold.testEnd, `fold ${fold.id} testEnd`);
    if (!(trainStartMs < trainEndMs && trainEndMs <= testStartMs && testStartMs < testEndMs)) {
      throw new Error(`Fold ${fold.id} has invalid or overlapping train/test boundaries.`);
    }
    if (index > 0 && testStartMs < previousTestEnd) {
      throw new Error('Walk-forward test windows must be chronological and non-overlapping.');
    }
    previousTestEnd = testEndMs;
    return { ...fold, trainStartMs, trainEndMs, testStartMs, testEndMs };
  });
}

export function validateWalkForward(
  folds: WalkForwardFold[],
  trades: WalkForwardTrade[],
  assumptions: ExecutionCostAssumptions,
  startingCapitalUsd: number,
  identity: { candidateId: string; strategyVersion: string },
  policy: WalkForwardPolicy = {},
): WalkForwardReport {
  if (!identity || typeof identity.candidateId !== 'string' || !identity.candidateId.trim() ||
      typeof identity.strategyVersion !== 'string' || !identity.strategyVersion.trim()) {
    throw new Error('Walk-forward candidate ID and strategy version are required.');
  }
  const validatedFolds = validateFolds(folds);
  if (!Array.isArray(trades) || !Number.isFinite(startingCapitalUsd) || startingCapitalUsd <= 0) {
    throw new Error('Trades and positive starting capital are required.');
  }
  const ids = new Set<string>();
  const normalizedTrades = trades.map((trade) => {
    if (!trade || typeof trade.id !== 'string' || !trade.id.trim() || ids.has(trade.id)) {
      throw new Error('Trade IDs must be non-empty and unique.');
    }
    ids.add(trade.id);
    return { trade, exitMs: timestamp(trade.exitTime, `trade ${trade.id} exitTime`) };
  });

  const minFolds = policy.minFolds ?? 3;
  const minTradesPerFold = policy.minTradesPerFold ?? 10;
  const maxDrawdown = policy.maxDrawdownFraction ?? 0.10;
  const requirePositiveEveryFold = policy.requirePositiveEveryFold ?? true;
  if (!Number.isInteger(minFolds) || minFolds < 1 ||
      !Number.isInteger(minTradesPerFold) || minTradesPerFold < 1 ||
      !finiteNonNegative(maxDrawdown) || maxDrawdown > 1) {
    throw new Error('Invalid walk-forward policy.');
  }

  const assigned = new Set<string>();
  const foldResults: WalkForwardFoldResult[] = validatedFolds.map((fold) => {
    const testTrades = normalizedTrades
      .filter(({ exitMs }) => exitMs >= fold.testStartMs && exitMs < fold.testEndMs)
      .sort((a, b) => a.exitMs - b.exitMs)
      .map(({ trade }) => {
        assigned.add(trade.id);
        const { exitTime: _exitTime, ...costTrade } = trade;
        return costTrade as ExecutionCostTrade;
      });
    const testDays = (fold.testEndMs - fold.testStartMs) / DAY_MS;
    const reasons: string[] = [];
    if (testTrades.length < minTradesPerFold) {
      reasons.push(`Insufficient test trades: ${testTrades.length} < ${minTradesPerFold}.`);
    }
    let netPnlAfterStressUsd = 0;
    let netReturnFraction = 0;
    let maxDrawdownFraction = 0;
    let estimatedCostsUsd = 0;
    if (testTrades.length > 0) {
      const report = stressExecutionCosts(testTrades, assumptions, startingCapitalUsd);
      netPnlAfterStressUsd = report.stressedNetPnlUsd;
      netReturnFraction = report.stressedReturnOnStartingCapital;
      maxDrawdownFraction = report.stressedMaxDrawdownFraction;
      estimatedCostsUsd = report.totalEstimatedCostsUsd;
    }
    if (maxDrawdownFraction > maxDrawdown) {
      reasons.push(`Test drawdown exceeds policy: ${(maxDrawdownFraction * 100).toFixed(2)}% > ${(maxDrawdown * 100).toFixed(2)}%.`);
    }
    if (requirePositiveEveryFold && netReturnFraction <= 0) {
      reasons.push('Fold net return after stressed costs is not positive.');
    }
    return {
      foldId: fold.id, testDays, tradeCount: testTrades.length,
      netPnlAfterStressUsd, netReturnFraction, maxDrawdownFraction,
      estimatedCostsUsd, passed: reasons.length === 0, rejectionReasons: reasons,
    };
  });

  if (assigned.size !== normalizedTrades.length) {
    throw new Error('Every supplied trade must belong to exactly one test window; training and out-of-window trades are not accepted.');
  }
  const reasons: string[] = [];
  if (foldResults.length < minFolds) reasons.push(`Insufficient walk-forward folds: ${foldResults.length} < ${minFolds}.`);
  const failedFolds = foldResults.filter((fold) => !fold.passed);
  if (failedFolds.length) reasons.push(`${failedFolds.length} walk-forward test fold(s) failed.`);
  const returns = foldResults.map((fold) => fold.netReturnFraction);
  const mean = returns.length ? returns.reduce((sum, value) => sum + value, 0) / returns.length : null;
  const worstReturn = returns.length ? Math.min(...returns) : null;
  const worstDrawdown = foldResults.length ? Math.max(...foldResults.map((fold) => fold.maxDrawdownFraction)) : null;
  if (mean === null || mean <= 0) reasons.push('Mean fold net return after stressed costs is not positive.');
  return {
    candidateId: identity.candidateId,
    strategyVersion: identity.strategyVersion,
    totalTestDays: foldResults.reduce((sum, fold) => sum + fold.testDays, 0),
    mode: 'CHRONOLOGICAL_WALK_FORWARD_RESEARCH_ONLY',
    executionAllowed: false,
    eligibleForHumanReview: reasons.length === 0,
    foldCount: foldResults.length,
    totalTestTrades: foldResults.reduce((sum, fold) => sum + fold.tradeCount, 0),
    meanFoldNetReturnFraction: mean,
    worstFoldNetReturnFraction: worstReturn,
    worstFoldDrawdownFraction: worstDrawdown,
    foldResults,
    rejectionReasons: reasons,
    limitations: [
      'This validates supplied closed-trade timestamps and test-window outcomes; it does not train or refit a strategy.',
      'Training-window boundaries are metadata; the strategy runner must independently prove that fitting used only data before each testStart.',
      'Only supplied test-window trades are accepted; trade exit timestamps determine fold attribution.',
      'Execution friction is assumption-based, not measured exchange fills or verified venue rates.',
      'Each fold is evaluated against the same starting capital; mean fold return is an arithmetic mean, not a compounded portfolio return.',
      'Human review eligibility is not strategy approval and never authorizes order creation.',
    ],
  };
}
