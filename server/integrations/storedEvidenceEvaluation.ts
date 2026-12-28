import { verifyIndependentResearchArtifacts } from './independentResearchArtifacts.ts';
import { auditStrategyFragility, type FragilityTrade, type FragilityPolicy } from './strategyFragilityAudit.ts';
import type { ResearchEvidenceEnvelope } from './researchEvidenceProvenance.ts';
import { verifyResearchEvidenceEnvelope } from './researchEvidenceProvenance.ts';
import {
  evaluateStrategyCandidate,
  type StrategyCandidateEvidence,
  type StrategyEvaluationPolicy,
} from './strategyEvaluation.ts';

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().map(key => `${JSON.stringify(key)}:${stableJson(record[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

export interface StoredEvidenceEvaluationRequest {
  candidateId: string;
  strategyVersion: string;
  strategySourceSha256: string;
}

export function evaluateStoredResearchEvidence(
  envelope: ResearchEvidenceEnvelope,
  expected: StoredEvidenceEvaluationRequest,
  policy: StrategyEvaluationPolicy = {},
) {
  if (!verifyResearchEvidenceEnvelope(envelope)) {
    throw new Error('Stored evidence integrity verification failed.');
  }
  if (envelope.candidateId !== expected.candidateId ||
      envelope.strategyVersion !== expected.strategyVersion ||
      envelope.strategySourceSha256 !== expected.strategySourceSha256) {
    throw new Error('Stored evidence does not match the requested candidate, version, and source hash.');
  }

  const candidateEvidence = envelope.report.candidateEvidence;
  if (!candidateEvidence || typeof candidateEvidence !== 'object' || Array.isArray(candidateEvidence)) {
    throw new Error('Stored report is missing its runner-produced candidateEvidence object.');
  }
  const evidence = candidateEvidence as StrategyCandidateEvidence;
  if (evidence.candidateId !== envelope.candidateId ||
      evidence.strategyVersion !== envelope.strategyVersion) {
    throw new Error('Candidate evidence identity does not match the authenticated provenance envelope.');
  }

  const artifactBundle = envelope.report.independentArtifacts;
  const artifactRecord = artifactBundle && typeof artifactBundle === 'object' && !Array.isArray(artifactBundle)
    ? artifactBundle as Record<string, unknown>
    : null;
  const hasCompleteIndependentArtifactSet = artifactRecord !== null &&
    ['walkForwardInput', 'walkForwardReport', 'costStressInput', 'costStressReport',
      'paperLedgerSnapshot', 'paperValidationReport'].every(key => {
      const value = artifactRecord[key];
      return value !== null && typeof value === 'object' && !Array.isArray(value);
    });
  const independentArtifactVerification = hasCompleteIndependentArtifactSet
    ? verifyIndependentResearchArtifacts(
        artifactRecord,
        { candidateId: envelope.candidateId, strategyVersion: envelope.strategyVersion },
      )
    : null;

  let fragilityAudit: ReturnType<typeof auditStrategyFragility> | null = null;
  let fragilityAuditError: string | null = null;
  if (artifactRecord) {
    const bundle = artifactRecord;
    if (bundle.fragilityAuditInput && typeof bundle.fragilityAuditInput === 'object' &&
        !Array.isArray(bundle.fragilityAuditInput)) {
      const input = bundle.fragilityAuditInput as Record<string, unknown>;
      const expectedReport = bundle.fragilityAuditReport;
      try {
        fragilityAudit = auditStrategyFragility(
          input.trades as FragilityTrade[],
          input.policy as FragilityPolicy | undefined,
        );
        if (!expectedReport || stableJson(fragilityAudit) !== stableJson(expectedReport)) {
          throw new Error('Fragility audit report does not match server recomputation.');
        }
      } catch (error) {
        fragilityAuditError = error instanceof Error ? error.message : String(error);
        fragilityAudit = null;
      }
    }
  }

  const evaluation = evaluateStrategyCandidate(evidence, policy);
  const fragilityReasons = !fragilityAudit
    ? ['Independent strategy fragility audit is missing or failed.']
    : fragilityAudit.rejectionReasons;
  return {
    mode: 'STORED_RESEARCH_EVIDENCE_EVALUATION_ONLY' as const,
    executionAllowed: false as const,
    recordSha256: envelope.recordSha256,
    candidateId: envelope.candidateId,
    strategyVersion: envelope.strategyVersion,
    strategySourceSha256: envelope.strategySourceSha256,
    runnerId: envelope.runner.id,
    attestationLevel: 'AUTHENTICATED_SHARED_SECRET_RUNNER_ASSERTION' as const,
    independentlyVerified: false as const,
    independentArtifactVerification,
    fragilityAudit,
    fragilityAuditError,
    evaluation: {
      ...evaluation,
      // A runner's claims are not independent validation. Keep the candidate
      // ineligible until independent validation artifacts are authenticated.
      eligibleForHumanReview: false,
      score: null,
      rejectionReasons: [
        ...evaluation.rejectionReasons,
        ...fragilityReasons,
        'Runner assertions are not independent validation artifacts; independent evidence verification is still required.',
      ],
    },
    limitations: [
      'The shared-secret runner identity proves possession of a configured secret, not execution of the claimed source or dataset.',
      'Validation booleans inside candidateEvidence are runner assertions and are not independently verified by this endpoint.',
      'The fragility audit is recomputed from submitted trade rows; it does not authenticate those rows or their regime labels.',
      'This result cannot authorize strategy promotion, order generation, or live execution.',
    ],
  };
}
