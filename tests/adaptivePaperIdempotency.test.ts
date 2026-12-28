import { describe, expect, test } from 'bun:test';
import { hasExecutedAdaptiveIntent } from '../server/ai/adaptive/adaptiveStore.ts';

describe('adaptive paper intent idempotency', () => {
  test('rejects an intent already present in the persisted key history', () => {
    expect(hasExecutedAdaptiveIntent('BTCUSDT:4h:1000:LONG', ['BTCUSDT:4h:1000:LONG'], [])).toBe(true);
  });

  test('rejects an intent represented by an open position even if key history is incomplete', () => {
    expect(hasExecutedAdaptiveIntent('BTCUSDT:4h:1000:LONG', [], [{ idempotencyKey: 'BTCUSDT:4h:1000:LONG' }])).toBe(true);
  });

  test('allows a genuinely new candle intent', () => {
    expect(hasExecutedAdaptiveIntent('BTCUSDT:4h:2000:LONG', ['BTCUSDT:4h:1000:LONG'], [{ idempotencyKey: 'BTCUSDT:4h:1000:LONG' }])).toBe(false);
  });

  test('does not treat positions without an idempotency key as a match', () => {
    expect(hasExecutedAdaptiveIntent('ETHUSDT:1h:1000:SHORT', [], [{}])).toBe(false);
  });
});
