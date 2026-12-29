import assert from 'node:assert/strict';
import test from 'node:test';
import { createResearchEvidenceEnvelope } from '../server/integrations/researchEvidenceProvenance.ts';
import { evaluateStoredResearchEvidence } from '../server/integrations/storedEvidenceEvaluation.ts';
import { auditStrategyFragility } from '../server/integrations/strategyFragilityAudit.ts';

const candidateEvidence = {
  candidateId: 'ema-v2', source: 'freqtrade', strategyVersion: '2.0',
  tradeCount: 240, testDays: 90, netReturnFraction: 0.12,
  maxDrawdownFraction: 0.06, sharpeRatio: 1.1, profitFactor: 1.2,
  costsIncluded: true, outOfSamplePassed: true, walkForwardPassed: true,
  adverseCostStressPassed: true, paperValidated: true,
  noLookaheadVerified: true, completedCandlesOnly: true,
};
function envelope() {
  return createResearchEvidenceEnvelope({
    candidateId: 'ema-v2', strategyVersion: '2.0', strategySourceSha256: 'a'.repeat(64),
    runner: { id: 'runner-a', version: '1.0', buildSha256: 'b'.repeat(64) },
    dataset: { venue: 'binance', symbols: ['BTCUSDT'], timeframe: '1h',
      start: '2026-01-01T00:00:00Z', end: '2026-04-01T00:00:00Z',
      candleCount: 2160, datasetSha256: 'c'.repeat(64) },
    report: { candidateEvidence },
  }, '2026-04-02T00:00:00Z');
}
const expected = { candidateId: 'ema-v2', strategyVersion: '2.0', strategySourceSha256: 'a'.repeat(64) };

test('evaluates only an integrity-checked record bound to exact candidate and source', () => {
  const result = evaluateStoredResearchEvidence(envelope(), expected);
  assert.equal(result.executionAllowed, false);
  assert.equal(result.independentlyVerified, false);
  assert.equal(result.attestationLevel, 'AUTHENTICATED_SHARED_SECRET_RUNNER_ASSERTION');
  assert.equal(result.evaluation.eligibleForHumanReview, false);
  assert.match(result.evaluation.rejectionReasons.join(' '), /independent validation/);
});

test('rejects candidate, version, or source-hash mismatch', () => {
  assert.throws(() => evaluateStoredResearchEvidence(envelope(), { ...expected, candidateId: 'other' }), /does not match/);
  assert.throws(() => evaluateStoredResearchEvidence(envelope(), { ...expected, strategyVersion: '3.0' }), /does not match/);
  assert.throws(() => evaluateStoredResearchEvidence(envelope(), { ...expected, strategySourceSha256: 'd'.repeat(64) }), /does not match/);
});

test('rejects report evidence with mismatched embedded identity', () => {
  const record = envelope();
  record.report.candidateEvidence = { ...candidateEvidence, strategyVersion: 'wrong' };
  assert.throws(() => evaluateStoredResearchEvidence(record, expected), /integrity verification/);
});

test('rejects missing candidate evidence object', () => {
  const record = createResearchEvidenceEnvelope({
    candidateId: 'ema-v2', strategyVersion: '2.0', strategySourceSha256: 'a'.repeat(64),
    runner: { id: 'runner-a', version: '1.0', buildSha256: 'b'.repeat(64) },
    dataset: { venue: 'binance', symbols: ['BTCUSDT'], timeframe: '1h',
      start: '2026-01-01T00:00:00Z', end: '2026-04-01T00:00:00Z',
      candleCount: 2160, datasetSha256: 'c'.repeat(64) },
    report: {},
  }, '2026-04-02T00:00:00Z');
  assert.throws(() => evaluateStoredResearchEvidence(record, expected), /missing its runner-produced/);
});

test('recomputes supplied fragility artifact and exposes diagnostics', () => {
  const trades = Array.from({length:120},(_,i)=>{
    const gross = i % 7 === 0 ? 2 : 1;
    return {
      id: 'frag-'+i,
      closedAt: new Date(Date.UTC(2026,0,1+i)).toISOString(),
      regime: ['trend','range','volatile'][Math.floor(i/40)],
      grossPnlUsd: gross, estimatedCostsUsd: 0.1, netPnlUsd: gross-0.1,
    };
  });
  const fragilityAuditInput = { trades };
  const fragilityAuditReport = auditStrategyFragility(trades);
  const input = {
    candidateId: 'ema-v2', strategyVersion: '2.0', strategySourceSha256: 'a'.repeat(64),
    runner: { id: 'runner-a', version: '1.0', buildSha256: 'b'.repeat(64) },
    dataset: { venue: 'binance', symbols: ['BTCUSDT'], timeframe: '1h',
      start: '2026-01-01T00:00:00Z', end: '2026-04-01T00:00:00Z',
      candleCount: 2160, datasetSha256: 'c'.repeat(64) },
    report: { candidateEvidence, independentArtifacts: { fragilityAuditInput, fragilityAuditReport } },
  };
  const record = createResearchEvidenceEnvelope(input, '2026-04-02T00:00:00Z');
  const result = evaluateStoredResearchEvidence(record, expected);
  assert.equal(result.fragilityAuditError, null);
  assert.equal(result.fragilityAudit?.tradeCount,120);
  assert.equal(result.fragilityAudit?.regimeCount,3);
  assert.equal(result.evaluation.eligibleForHumanReview,false);
});
