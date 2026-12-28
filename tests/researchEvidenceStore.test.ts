import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  authenticateResearchRunner,
  authorizeResearchEvidenceAccess,
  parseResearchRunnerKeys,
  ResearchEvidenceStore,
} from '../server/integrations/researchEvidenceStore.ts';
import type { ResearchEvidenceProvenanceInput } from '../server/integrations/researchEvidenceProvenance.ts';

const input: ResearchEvidenceProvenanceInput = {
  candidateId: 'runner-ingest-candidate', strategyVersion: 'v1',
  strategySourceSha256: 'a'.repeat(64),
  runner: { id: 'runner-a', version: '1.0', buildSha256: 'b'.repeat(64) },
  dataset: { venue: 'binance-spot', symbols: ['BTC/USDT'], timeframe: '1h',
    start: '2025-01-01T00:00:00.000Z', end: '2025-02-01T00:00:00.000Z',
    candleCount: 744, datasetSha256: 'c'.repeat(64) },
  report: { mode: 'BACKTEST_RESEARCH_ONLY', executionAllowed: false },
};

test('runner key configuration fails closed and validates secret strength', () => {
  assert.equal(parseResearchRunnerKeys(undefined).size, 0);
  assert.throws(() => parseResearchRunnerKeys('{bad'));
  assert.throws(() => parseResearchRunnerKeys(JSON.stringify({ 'runner-a': 'short' })));
  assert.equal(parseResearchRunnerKeys(JSON.stringify({ 'runner-a': 'x'.repeat(40) })).size, 1);
});

test('runner authentication requires exact registered runner and bearer secret', () => {
  const keys = new Map([['runner-a', 's'.repeat(40)]]);
  assert.equal(authenticateResearchRunner('Bearer ' + 's'.repeat(40), 'runner-a', keys), true);
  assert.equal(authenticateResearchRunner('Bearer wrong', 'runner-a', keys), false);
  assert.equal(authenticateResearchRunner('Bearer ' + 's'.repeat(40), 'runner-b', keys), false);
  assert.equal(authenticateResearchRunner(undefined, 'runner-a', keys), false);
});

test('append-only store saves once, returns verified records and refuses overwrite', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'arb-evidence-'));
  try {
    const store = new ResearchEvidenceStore(directory);
    const first = store.save(input, '2026-12-28T08:00:00.000Z');
    const second = store.save(input, '2026-12-28T08:00:00.000Z');
    assert.equal(first.recordSha256, second.recordSha256);
    assert.deepEqual(store.get(first.recordSha256), first);
    assert.equal(store.list().length, 1);
    const file = path.join(directory, first.recordSha256 + '.json');
    fs.writeFileSync(file, '{"tampered":true}');
    assert.equal(store.get(first.recordSha256), null);
    assert.throws(() => store.save(input, '2026-12-28T08:00:00.000Z'));
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test('store rejects invalid record identifiers and bounded list limits', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'arb-evidence-'));
  try {
    const store = new ResearchEvidenceStore(directory);
    assert.equal(store.get('../bad'), null);
    assert.throws(() => store.list(101));
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test('evidence read/list/evaluate authorization fails closed and accepts only registered runner credentials', () => {
  const secret = 'r'.repeat(40);
  const rawKeys = JSON.stringify({ 'runner-a': secret });
  assert.deepEqual(authorizeResearchEvidenceAccess(undefined, 'runner-a', rawKeys), {
    authorized: false, reason: 'authentication_failed',
  });
  assert.deepEqual(authorizeResearchEvidenceAccess('Bearer wrong', 'runner-a', rawKeys), {
    authorized: false, reason: 'authentication_failed',
  });
  assert.deepEqual(authorizeResearchEvidenceAccess('Bearer ' + secret, 'runner-b', rawKeys), {
    authorized: false, reason: 'authentication_failed',
  });
  assert.deepEqual(authorizeResearchEvidenceAccess('Bearer ' + secret, 'runner-a', undefined), {
    authorized: false, reason: 'authentication_failed',
  });
  assert.deepEqual(authorizeResearchEvidenceAccess('Bearer ' + secret, 'runner-a', '{broken'), {
    authorized: false, reason: 'not_configured',
  });
  assert.deepEqual(authorizeResearchEvidenceAccess('Bearer ' + secret, 'runner-a', rawKeys), {
    authorized: true,
  });
});
