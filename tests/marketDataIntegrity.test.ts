import test from 'node:test';
import assert from 'node:assert/strict';
import { auditMarketDataIntegrity, type IntegrityCandle } from '../server/integrations/marketDataIntegrity.ts';

const now = 1_800_000_000_000;
const step = 60_000;
function candles(count = 4): IntegrityCandle[] {
  return Array.from({ length: count }, (_, i) => ({
    openTime: now - (count - i) * step,
    closeTime: now - (count - i) * step + step - 1,
    open: 100 + i, high: 102 + i, low: 99 + i, close: 101 + i,
    volume: 10, closed: true,
  }));
}

test('accepts a fresh, closed, contiguous candle series', () => {
  const rows = candles();
  const report = auditMarketDataIntegrity(rows, '1m', now - 1_000, now);
  assert.equal(report.accepted, true);
  assert.equal(report.executionAllowed, false);
  assert.equal(report.gapCount, 0);
});

test('rejects stale data and future/unclosed candles', () => {
  const rows = candles();
  rows[rows.length - 1].closed = false;
  const report = auditMarketDataIntegrity(rows, '1m', now - 10_000_000, now);
  assert.equal(report.accepted, false);
  assert.ok(report.rejectionReasons.some((x) => x.includes('stale')));
  assert.ok(report.openCandleCount > 0);
});

test('rejects duplicate, out-of-order and missing intervals', () => {
  const rows = candles();
  rows[1] = { ...rows[0] };
  rows[2] = { ...rows[0], openTime: rows[0].openTime - step, closeTime: rows[0].closeTime - step };
  rows[3] = { ...rows[3], openTime: rows[3].openTime + step * 3, closeTime: rows[3].closeTime + step * 3 };
  const report = auditMarketDataIntegrity(rows, '1m', now - 1_000, now, { requireFresh: false });
  assert.equal(report.accepted, false);
  assert.ok(report.duplicateCount > 0);
  assert.ok(report.outOfOrderCount > 0);
  assert.ok(report.gapCount > 0);
});

test('rejects malformed OHLCV rows and invalid fetch clock', () => {
  const rows = candles();
  rows[0].high = 1;
  const report = auditMarketDataIntegrity(rows, '1m', now + 60_000, now);
  assert.equal(report.accepted, false);
  assert.equal(report.malformedCount, 1);
  assert.ok(report.rejectionReasons.some((x) => x.includes('future')));
});

test('historical mode does not reject solely because data is old', () => {
  const rows = candles().map((c) => ({ ...c, openTime: c.openTime - 10 * 86_400_000, closeTime: c.closeTime - 10 * 86_400_000 }));
  const report = auditMarketDataIntegrity(rows, '1m', now - 10 * 86_400_000, now, { requireFresh: false });
  assert.equal(report.stale, true);
  assert.equal(report.accepted, true);
  assert.ok(report.warnings.length > 0);
});

test('rejects short-interval overlaps and candle durations inconsistent with timeframe', () => {
  const shortSpacing = candles();
  shortSpacing[1] = {
    ...shortSpacing[1],
    openTime: shortSpacing[0].openTime + step / 2,
    closeTime: shortSpacing[0].openTime + step / 2 + step - 1,
  };
  const report = auditMarketDataIntegrity(shortSpacing, '1m', now - 1_000, now, { requireFresh: false });
  assert.equal(report.accepted, false);
  assert.ok(report.irregularIntervalCount > 0);

  const wrongDuration = candles();
  wrongDuration[0] = { ...wrongDuration[0], closeTime: wrongDuration[0].openTime };
  const durationReport = auditMarketDataIntegrity(wrongDuration, '1m', now - 1_000, now);
  assert.equal(durationReport.accepted, false);
  assert.equal(durationReport.malformedCount, 1);
});
