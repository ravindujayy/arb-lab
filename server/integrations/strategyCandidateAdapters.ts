import type { StrategyCandidateEvidence } from './strategyEvaluation.ts';
import type { WalkForwardReport } from './walkForwardValidation.ts';

export interface ResearchValidationAttestation {
  /** Must be backed by a separately retained validation report. */
  costsIncluded: boolean;
  outOfSamplePassed: boolean;
  adverseCostStressPassed: boolean;
  paperValidated: boolean;
  noLookaheadVerified: boolean;
  completedCandlesOnly: boolean;
}

export interface CandidateIdentity {
  candidateId: string;
  strategyVersion: string;
  /** Number of calendar days represented by the evaluated sample. */
  testDays: number;
}

export interface NormalizedResearchReport {
  mode?: string;
  executionAllowed?: boolean;
  metrics?: Record<string, unknown>;
  candidateEligibleForHumanReview?: boolean;
}

function finiteMetric(metrics: Record<string, unknown>, key: string): number {
  const value = metrics[key];
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(`Research report is missing a finite ${key} metric.`);
  }
  return value;
}

function makeEvidence(
  source: string,
  identity: CandidateIdentity,
  metrics: Record<string, unknown>,
  attestation: ResearchValidationAttestation,
  walkForwardPassed: boolean,
  mapping: { trades: string; netReturnPct: string; drawdownPct: string; sharpe: string; profitFactor?: string },
): StrategyCandidateEvidence {
  const evidence: StrategyCandidateEvidence = {
    candidateId: identity.candidateId,
    source,
    strategyVersion: identity.strategyVersion,
    tradeCount: finiteMetric(metrics, mapping.trades),
    testDays: identity.testDays,
    // Source adapters express these as percentage points; the evaluator uses fractions.
    netReturnFraction: finiteMetric(metrics, mapping.netReturnPct) / 100,
    maxDrawdownFraction: finiteMetric(metrics, mapping.drawdownPct) / 100,
    sharpeRatio: finiteMetric(metrics, mapping.sharpe),
    ...attestation,
    walkForwardPassed,
  };
  if (mapping.profitFactor) {
    const value = metrics[mapping.profitFactor];
    if (value !== undefined) {
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        throw new Error('Research report contains an invalid profit factor.');
      }
      evidence.profitFactor = value;
    }
  }
  return evidence;
}


function verifiedWalkForward(report: WalkForwardReport, identity: CandidateIdentity): boolean {
  if (!report || report.mode !== 'CHRONOLOGICAL_WALK_FORWARD_RESEARCH_ONLY' ||
      report.executionAllowed !== false || report.eligibleForHumanReview !== true ||
      report.candidateId !== identity.candidateId || report.strategyVersion !== identity.strategyVersion ||
      !Number.isInteger(report.foldCount) || report.foldCount < 3 ||
      !Number.isInteger(report.totalTestTrades) || report.totalTestTrades < 1 ||
      !Number.isFinite(report.totalTestDays) || report.totalTestDays <= 0 || report.totalTestDays !== identity.testDays ||
      !Array.isArray(report.foldResults) || report.foldResults.length !== report.foldCount ||
      report.foldResults.some((fold) => fold.passed !== true || !Number.isFinite(fold.testDays) || fold.testDays <= 0 ||
        !Number.isInteger(fold.tradeCount) || fold.tradeCount < 1 ||
        !Number.isFinite(fold.netReturnFraction) || !Number.isFinite(fold.maxDrawdownFraction)) ||
      report.foldResults.reduce((sum, fold) => sum + fold.testDays, 0) !== report.totalTestDays ||
      report.foldResults.reduce((sum, fold) => sum + fold.tradeCount, 0) !== report.totalTestTrades ||
      !Number.isFinite(report.meanFoldNetReturnFraction) || report.meanFoldNetReturnFraction! <= 0) {
    throw new Error('A passing walk-forward report for the same candidate/version and test duration is required.');
  }
  return true;
}

/** Maps the rolling OLS pairs backtest into the common candidate evidence contract. */
export function adaptPairsBacktest(
  report: NormalizedResearchReport,
  identity: CandidateIdentity,
  attestation: ResearchValidationAttestation,
  walkForwardReport: WalkForwardReport,
): StrategyCandidateEvidence {
  const walkForwardPassed = verifiedWalkForward(walkForwardReport, identity);
  if (report.mode !== 'BACKTEST_RESEARCH_ONLY' || report.executionAllowed !== false) {
    throw new Error('Expected a research-only pairs backtest report.');
  }
  const metrics = report.metrics ?? {};
  return makeEvidence('quant-stack-pairs', identity, metrics, attestation, walkForwardPassed, {
    trades: 'completedTrades',
    netReturnPct: 'netReturnPct',
    drawdownPct: 'maxDrawdownPct',
    sharpe: 'sharpeAnnualized',
  });
}

/** Freqtrade exports do not guarantee Sharpe or the full sample duration.
 * Both are therefore required as independently computed/supplied evidence.
 */
export function adaptFreqtradeReport(
  report: NormalizedResearchReport,
  identity: CandidateIdentity,
  attestation: ResearchValidationAttestation,
  supplemental: { sharpeRatio: number },
  walkForwardReport: WalkForwardReport,
): StrategyCandidateEvidence {
  const walkForwardPassed = verifiedWalkForward(walkForwardReport, identity);
  if (report.mode !== 'FREQTRADE_REPORT_RESEARCH_ONLY' || report.executionAllowed !== false) {
    throw new Error('Expected a research-only Freqtrade report.');
  }
  if (!Number.isFinite(supplemental?.sharpeRatio)) {
    throw new Error('Freqtrade candidate requires a separately computed finite Sharpe ratio.');
  }
  const metrics = report.metrics ?? {};
  return makeEvidence('freqtrade', identity, {
    ...metrics,
    sharpeRatio: supplemental.sharpeRatio,
  }, attestation, walkForwardPassed, {
    trades: 'totalTrades',
    netReturnPct: 'netProfitPct',
    drawdownPct: 'maxDrawdownPct',
    sharpe: 'sharpeRatio',
    profitFactor: 'profitFactor',
  });
}

/** Howtrader's native normalizer does not report profit factor; none is inferred. */
export function adaptHowtraderStatistics(
  report: NormalizedResearchReport,
  identity: Omit<CandidateIdentity, 'testDays'>,
  attestation: ResearchValidationAttestation,
  walkForwardReport: WalkForwardReport,
): StrategyCandidateEvidence {
  const testDays = finiteMetric(report.metrics ?? {}, 'totalDays');
  const walkForwardPassed = verifiedWalkForward(walkForwardReport, { ...identity, testDays });
  if (report.mode !== 'HOWTRADER_STATISTICS_RESEARCH_ONLY' || report.executionAllowed !== false) {
    throw new Error('Expected research-only Howtrader statistics.');
  }
  const metrics = report.metrics ?? {};
  return makeEvidence('howtrader', { ...identity, testDays }, metrics, attestation, walkForwardPassed, {
    trades: 'totalTrades',
    netReturnPct: 'netReturnPct',
    drawdownPct: 'maxDrawdownPct',
    sharpe: 'sharpeRatio',
  });
}
