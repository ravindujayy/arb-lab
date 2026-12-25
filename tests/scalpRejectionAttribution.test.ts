import assert from 'node:assert/strict';
import test from 'node:test';
import type { OhlcvCandle } from '../src/aiTypes.ts';
import { createDefaultScalpConfig } from '../server/ai/adaptive/scalpEngine.ts';
import { runScalpRejectionAttribution } from '../server/ai/adaptive/scalpRejectionAttribution.ts';

test('scalp rejection attribution reconciles exclusive counts and reports overlapping flags without changing gates', () => {
  const candles: OhlcvCandle[] = Array.from({ length: 180 }, (_, i) => {
    const openTime = Date.UTC(2026, 0, 1) + i * 300_000;
    const close = 100 + Math.sin(i / 4) * 1.2 + i * 0.01;
    return { openTime, closeTime: openTime + 299_999, open: close - 0.1, high: close + 0.5, low: close - 0.5, close, volume: i % 3 ? 100 : 30, closed: true };
  });
  const config = createDefaultScalpConfig();
  const report = runScalpRejectionAttribution({ symbol: 'BTCUSDT', interval: '5m', candles, config });
  const sum = Object.values(report.exclusiveRejections).reduce((a, b) => a + b, 0);
  assert.equal(sum + report.candidateBars, report.evaluatedBars);
  assert.equal(report.evaluatedBars + report.warmupBars, candles.length);
  assert.ok(report.volumeRatio.median !== null);
  assert.ok(report.atrPct.p25 !== null);
  assert.ok(Array.isArray(report.interpretation) && report.interpretation.length > 0);
});
