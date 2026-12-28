import { describe, expect, test } from 'node:test';
import assert from 'node:assert/strict';
import { hasExecutedAdaptiveIntent } from '../server/ai/adaptive/adaptiveStore.ts';

describe('adaptive paper intent idempotency', () => {
  test('rejects an intent already present in the persisted key history', () => {
    assert.equal(hasExecutedAdaptiveIntent('BTCUSDT:4h:1000:LONG', ['BTCUSDT:4h:1000:LONG'], []), true);
  });
  test('rejects an intent represented by an open position even if key history is incomplete', () => {
    assert.equal(hasExecutedAdaptiveIntent('BTCUSDT:4h:1000:LONG', [], [{ idempotencyKey: 'BTCUSDT:4h:1000:LONG' }]), true);
  });
  test('allows a genuinely new candle intent', () => {
    assert.equal(hasExecutedAdaptiveIntent('BTCUSDT:4h:2000:LONG', ['BTCUSDT:4h:1000:LONG'], [{ idempotencyKey: 'BTCUSDT:4h:1000:LONG' }]), false);
  });
  test('does not treat positions without an idempotency key as a match', () => {
    assert.equal(hasExecutedAdaptiveIntent('ETHUSDT:1h:1000:SHORT', [], [{}]), false);
  });
});
