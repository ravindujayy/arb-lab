import assert from 'node:assert/strict';
import test from 'node:test';
import { FrameworkSignalGate, type FrameworkSignal } from '../server/integrations/frameworkSignals.ts';

const NOW = Date.parse('2026-12-28T10:00:00.000Z');
const supportedSymbols = new Set(['BTCUSDT', 'ETHUSDT', 'HYPEUSDT', 'TAOUSDT', 'APTUSDT']);

function makeSignal(overrides: Partial<FrameworkSignal> = {}): FrameworkSignal {
  return {
    signalId: 'sig-001',
    source: 'tradingagents',
    symbol: 'BTCUSDT',
    timeframe: '1h',
    direction: 'LONG',
    confidence: 0.82,
    generatedAt: new Date(NOW - 30_000).toISOString(),
    expiresAt: new Date(NOW + 60_000).toISOString(),
    strategyId: 'trend-follow',
    strategyVersion: '1.0.0',
    riskFraction: 0.005,
    stopLossPct: 2,
    rationale: 'Trend and risk specialists agree after estimated costs.',
    ...overrides,
  };
}

function makeGate() {
  return new FrameworkSignalGate({ supportedSymbols, now: () => NOW });
}

test('accepts a valid fresh paper signal from a registered framework', () => {
  const result = makeGate().evaluate(makeSignal());
  assert.equal(result.accepted, true);
});

test('rejects unknown framework sources', () => {
  const result = makeGate().evaluate(makeSignal({ source: 'unknown' as FrameworkSignal['source'] }));
  assert.equal(result.accepted, false);
  if (!result.accepted) assert.equal(result.code, 'UNSUPPORTED_SOURCE');
});

test('rejects symbols outside the verified Binance Spot allowlist', () => {
  const result = makeGate().evaluate(makeSignal({ symbol: 'NOTREALUSDT' }));
  assert.equal(result.accepted, false);
  if (!result.accepted) assert.equal(result.code, 'UNSUPPORTED_SYMBOL');
});

test('rejects stale signals', () => {
  const result = makeGate().evaluate(makeSignal({ generatedAt: new Date(NOW - 6 * 60_000).toISOString() }));
  assert.equal(result.accepted, false);
  if (!result.accepted) assert.equal(result.code, 'STALE_SIGNAL');
});

test('rejects future-dated signals', () => {
  const result = makeGate().evaluate(makeSignal({ generatedAt: new Date(NOW + 10_000).toISOString() }));
  assert.equal(result.accepted, false);
  if (!result.accepted) assert.equal(result.code, 'FUTURE_SIGNAL');
});

test('rejects expired signals', () => {
  const result = makeGate().evaluate(makeSignal({ expiresAt: new Date(NOW - 1).toISOString() }));
  assert.equal(result.accepted, false);
  if (!result.accepted) assert.equal(result.code, 'EXPIRED_SIGNAL');
});

test('rejects risk proposals above one percent', () => {
  const result = makeGate().evaluate(makeSignal({ riskFraction: 0.0101 }));
  assert.equal(result.accepted, false);
  if (!result.accepted) assert.equal(result.code, 'RISK_LIMIT');
});

test('rejects FLAT signals that request risk allocation', () => {
  const result = makeGate().evaluate(makeSignal({ direction: 'FLAT', riskFraction: 0.001 }));
  assert.equal(result.accepted, false);
  if (!result.accepted) assert.equal(result.code, 'RISK_LIMIT');
});

test('rejects duplicate signal IDs from the same framework', () => {
  const gate = makeGate();
  assert.equal(gate.evaluate(makeSignal()).accepted, true);
  const duplicate = gate.evaluate(makeSignal());
  assert.equal(duplicate.accepted, false);
  if (!duplicate.accepted) assert.equal(duplicate.code, 'DUPLICATE_SIGNAL');
});

test('allows separate frameworks to use independent signal ID namespaces', () => {
  const gate = makeGate();
  assert.equal(gate.evaluate(makeSignal({ source: 'tradingagents' })).accepted, true);
  assert.equal(gate.evaluate(makeSignal({ source: 'vibe-trading' })).accepted, true);
});

test('rejects malformed payloads', () => {
  const result = makeGate().evaluate({ signalId: 'broken' });
  assert.equal(result.accepted, false);
  if (!result.accepted) assert.equal(result.code, 'INVALID_SCHEMA');
});
