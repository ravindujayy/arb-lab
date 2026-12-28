import { describe, expect, test } from 'bun:test';
import { shouldPauseOnTotalDataFailure } from '../server/ai/adaptive/adaptiveStore.ts';

describe('adaptive PAPER total market-data outage breaker', () => {
  test('pauses when every monitored symbol failed', () => {
    expect(shouldPauseOnTotalDataFailure(4, 4)).toBe(true);
    expect(shouldPauseOnTotalDataFailure(1, 1)).toBe(true);
  });

  test('does not pause on a partial failure or zero monitored symbols', () => {
    expect(shouldPauseOnTotalDataFailure(4, 3)).toBe(false);
    expect(shouldPauseOnTotalDataFailure(0, 0)).toBe(false);
  });

  test('rejects invalid counts safely', () => {
    expect(shouldPauseOnTotalDataFailure(-1, 0)).toBe(false);
    expect(shouldPauseOnTotalDataFailure(3, -1)).toBe(false);
    expect(shouldPauseOnTotalDataFailure(3.5, 3)).toBe(false);
  });
});
