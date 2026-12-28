import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { shouldPauseOnTotalDataFailure } from '../server/ai/adaptive/adaptiveStore.ts';

describe('adaptive PAPER total market-data outage breaker', () => {
  test('pauses when every monitored symbol failed', () => {
    assert.equal(shouldPauseOnTotalDataFailure(4, 4), true);
    assert.equal(shouldPauseOnTotalDataFailure(1, 1), true);
  });
  test('does not pause on a partial failure or zero monitored symbols', () => {
    assert.equal(shouldPauseOnTotalDataFailure(4, 3), false);
    assert.equal(shouldPauseOnTotalDataFailure(0, 0), false);
  });
  test('rejects invalid counts safely', () => {
    assert.equal(shouldPauseOnTotalDataFailure(-1, 0), false);
    assert.equal(shouldPauseOnTotalDataFailure(3, -1), false);
    assert.equal(shouldPauseOnTotalDataFailure(3.5, 3), false);
  });
});
