import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createResearchEvidenceEnvelope,
  verifyResearchEvidenceEnvelope,
  type ResearchEvidenceProvenanceInput,
} from '../server/integrations/researchEvidenceProvenance.ts';

const input: ResearchEvidenceProvenanceInput = {
  candidateId: 'pairs-btc-1',
  strategyVersion: 'git:abc123',
  strategySourceSha256: 'a'.repeat(64),
  runner: { id: 'freqtrade-runner', version: '2026.12', buildSha256: 'b'.repeat(64) },
  dataset: {
    venue: 'binance-spot', symbols: ['ETH/USDT', 'BTC/USDT'],
    timeframe: '1h', start: '2025-01-01T00:00:00.000Z',
    end: '2025-04-01T00:00:00.000Z', candleCount: 2160,
    datasetSha256: 'c'.repeat(64),
  },
  report: { metrics: { netReturnPct: 8, maxDrawdownPct: 4 }, executionAllowed: false },
};

test('creates a deterministic, research-only provenance envelope', () => {
  const first = createResearchEvidenceEnvelope(input, '2026-12-28T08:00:00.000Z');
  const second = createResearchEvidenceEnvelope({ ...input, dataset: { ...input.dataset, symbols: [...input.dataset.symbols].reverse() } }, '2026-12-28T08:00:00.000Z');
  assert.equal(first.recordSha256, second.recordSha256);
  assert.equal(first.executionAllowed, false);
  assert.equal(first.reportSha256.length, 64);
  assert.equal(verifyResearchEvidenceEnvelope(first), true);
});

test('detects changes to the report or provenance metadata', () => {
  const envelope = createResearchEvidenceEnvelope(input, '2026-12-28T08:00:00.000Z');
  assert.equal(verifyResearchEvidenceEnvelope({ ...envelope, report: { altered: true } }), false);
  assert.equal(verifyResearchEvidenceEnvelope({ ...envelope, runner: { ...envelope.runner, version: 'tampered' } }), false);
});

test('rejects missing or malformed source, runner and dataset hashes', () => {
  assert.throws(() => createResearchEvidenceEnvelope({ ...input, strategySourceSha256: 'bad' }));
  assert.throws(() => createResearchEvidenceEnvelope({ ...input, runner: { ...input.runner, buildSha256: '' } }));
  assert.throws(() => createResearchEvidenceEnvelope({ ...input, dataset: { ...input.dataset, datasetSha256: 'bad' } }));
});

test('rejects invalid time ranges, candle counts and non-JSON report values', () => {
  assert.throws(() => createResearchEvidenceEnvelope({ ...input, dataset: { ...input.dataset, start: input.dataset.end } }));
  assert.throws(() => createResearchEvidenceEnvelope({ ...input, dataset: { ...input.dataset, candleCount: 0 } }));
  assert.throws(() => createResearchEvidenceEnvelope({ ...input, report: { invalid: Number.NaN } }));
});

test('rejects altered execution permission and invalid envelope mode', () => {
  const envelope = createResearchEvidenceEnvelope(input, '2026-12-28T08:00:00.000Z');
  assert.equal(verifyResearchEvidenceEnvelope({ ...envelope, executionAllowed: true } as unknown as typeof envelope), false);
  assert.equal(verifyResearchEvidenceEnvelope({ ...envelope, mode: 'LIVE' } as unknown as typeof envelope), false);
});
