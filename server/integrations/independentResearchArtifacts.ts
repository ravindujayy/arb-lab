import { stressExecutionCosts, type ExecutionCostAssumptions, type ExecutionCostTrade } from './executionCostStress.ts';
import { validateWalkForward, type WalkForwardFold, type WalkForwardTrade } from './walkForwardValidation.ts';
import { collectFrameworkPaperEvidence, type FrameworkPaperLedgerSnapshot } from './paperValidationEvidence.ts';

type JsonRecord = Record<string, unknown>;
function record(value: unknown, label: string): JsonRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label} must be an object.`);
  return value as JsonRecord;
}
function canonical(value: unknown): string {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number' && Number.isFinite(value)) return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    const obj = value as JsonRecord;
    return `{${Object.keys(obj).sort().map(k => `${JSON.stringify(k)}:${canonical(obj[k])}`).join(',')}}`;
  }
  throw new Error('Artifact contains a non-finite or non-JSON value.');
}
function assertSame(actual: unknown, expected: unknown, label: string): void {
  if (canonical(actual) !== canonical(expected)) throw new Error(`${label} does not match independently recomputed results.`);
}
export interface IndependentArtifactCheck {
  independentlyRecomputed: true;
  walkForwardPassed: boolean;
  costStressRecomputed: true;
  paperLedgerRecomputed: true;
  candidatePaperAttributionVerified: boolean;
  limitations: string[];
}
export function verifyIndependentResearchArtifacts(
  report: JsonRecord,
  identity: { candidateId: string; strategyVersion: string },
) : IndependentArtifactCheck {
  const wfInput = record(report.walkForwardInput, 'walkForwardInput');
  const wfExpected = record(report.walkForwardReport, 'walkForwardReport');
  const wfIdentity = { candidateId: identity.candidateId, strategyVersion: identity.strategyVersion };
  const walkForward = validateWalkForward(
    wfInput.folds as WalkForwardFold[],
    wfInput.trades as WalkForwardTrade[],
    wfInput.assumptions as ExecutionCostAssumptions,
    wfInput.startingCapitalUsd as number,
    wfIdentity,
    wfInput.policy as Parameters<typeof validateWalkForward>[5],
  );
  assertSame(walkForward, wfExpected, 'Walk-forward report');
  if (walkForward.executionAllowed !== false || walkForward.mode !== 'CHRONOLOGICAL_WALK_FORWARD_RESEARCH_ONLY') {
    throw new Error('Walk-forward artifact has an invalid research-only mode.');
  }

  const costInput = record(report.costStressInput, 'costStressInput');
  const costExpected = record(report.costStressReport, 'costStressReport');
  const costStress = stressExecutionCosts(
    costInput.trades as ExecutionCostTrade[],
    costInput.assumptions as ExecutionCostAssumptions,
    costInput.startingCapitalUsd as number,
  );
  assertSame(costStress, costExpected, 'Execution-cost stress report');
  if (costStress.executionAllowed !== false || costStress.mode !== 'ASSUMPTION_BASED_COST_STRESS_ONLY') {
    throw new Error('Cost-stress artifact has an invalid research-only mode.');
  }

  const paperInput = record(report.paperLedgerSnapshot, 'paperLedgerSnapshot');
  const paperExpected = record(report.paperValidationReport, 'paperValidationReport');
  if (paperInput.execution !== 'PAPER' || !Array.isArray(paperInput.trades) ||
      !Array.isArray(paperInput.openPositions) || typeof paperExpected.generatedAt !== 'string') {
    throw new Error('Paper evidence must come from a valid PAPER-mode ledger snapshot.');
  }
  const paper = collectFrameworkPaperEvidence(paperInput as unknown as FrameworkPaperLedgerSnapshot, paperExpected.generatedAt);
  assertSame(paper, paperExpected, 'Paper-ledger evidence report');
  if (paper.executionAllowed !== false || paper.mode !== 'PAPER_LEDGER_EVIDENCE_ONLY') {
    throw new Error('Paper-ledger artifact has an invalid research-only mode.');
  }
  const matching = paper.sources.filter(source =>
    source.strategyId === identity.candidateId && source.strategyVersion === identity.strategyVersion &&
    source.strategyIdentityVerified);
  const candidatePaperAttributionVerified = paperInput.execution === 'PAPER' &&
    !paper.historyRetentionLimitReached && matching.length === 1 &&
    matching[0].closedTrades >= 1 && matching[0].feesComplete &&
    matching[0].unmatchedBuys === 0 && matching[0].unmatchedSells === 0;

  return {
    independentlyRecomputed: true,
    walkForwardPassed: walkForward.eligibleForHumanReview,
    costStressRecomputed: true,
    paperLedgerRecomputed: true,
    candidatePaperAttributionVerified,
    limitations: [
      'Recomputation proves internal consistency of supplied inputs and reports, not the authenticity of those inputs.',
      'Walk-forward train boundaries remain metadata; this verifier cannot prove the strategy was fitted only on prior data.',
      'Paper ledger is a simulated-price ledger, not verified exchange fills; attribution requires exact persisted strategy ID/version.',
      'No-lookahead and completed-candle guarantees still require trusted runner instrumentation or independent data capture.',
    ],
  };
}
