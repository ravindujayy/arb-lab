export type MarketIntegrityInterval = '1m' | '3m' | '5m' | '15m' | '1h' | '4h' | '1d';

export interface IntegrityCandle {
  openTime: number;
  closeTime: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  closed: boolean;
}

export interface MarketIntegrityPolicy {
  requireFresh?: boolean;
  requireClosed?: boolean;
  requireContiguous?: boolean;
  maxAgeIntervals?: number;
  maxFutureClockSkewMs?: number;
}

export interface MarketIntegrityReport {
  mode: 'MARKET_DATA_INTEGRITY_DIAGNOSTIC_ONLY';
  executionAllowed: false;
  accepted: boolean;
  interval: MarketIntegrityInterval;
  candleCount: number;
  malformedCount: number;
  duplicateCount: number;
  outOfOrderCount: number;
  irregularIntervalCount: number;
  gapCount: number;
  missingIntervals: number;
  openCandleCount: number;
  stale: boolean;
  ageMs: number | null;
  firstOpenTime: number | null;
  lastCloseTime: number | null;
  rejectionReasons: string[];
  warnings: string[];
  limitations: string[];
}

const INTERVAL_MS: Record<MarketIntegrityInterval, number> = {
  '1m': 60_000, '3m': 180_000, '5m': 300_000, '15m': 900_000,
  '1h': 3_600_000, '4h': 14_400_000, '1d': 86_400_000,
};

function finite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

export function auditMarketDataIntegrity(
  candles: IntegrityCandle[],
  interval: MarketIntegrityInterval,
  fetchedAtMs: number,
  nowMs = Date.now(),
  policy: MarketIntegrityPolicy = {},
): MarketIntegrityReport {
  const rules = {
    requireFresh: true,
    requireClosed: true,
    requireContiguous: true,
    maxAgeIntervals: 2.5,
    maxFutureClockSkewMs: 5_000,
    ...policy,
  };
  const intervalMs = INTERVAL_MS[interval];
  if (!Array.isArray(candles) || !finite(fetchedAtMs) || !finite(nowMs) ||
      !finite(rules.maxAgeIntervals) || rules.maxAgeIntervals <= 0 ||
      !finite(rules.maxFutureClockSkewMs) || rules.maxFutureClockSkewMs < 0) {
    throw new Error('Invalid market integrity input or policy.');
  }

  let malformedCount = 0;
  let duplicateCount = 0;
  let outOfOrderCount = 0;
  let irregularIntervalCount = 0;
  let gapCount = 0;
  let missingIntervals = 0;
  let openCandleCount = 0;
  const rejectionReasons: string[] = [];
  const warnings: string[] = [];

  if (fetchedAtMs > nowMs + rules.maxFutureClockSkewMs) {
    rejectionReasons.push('Fetch timestamp is implausibly in the future.');
  }

  let previousOpenTime: number | null = null;
  let firstOpenTime: number | null = null;
  let lastCloseTime: number | null = null;

  for (const candle of candles) {
    const valid = candle && finite(candle.openTime) && finite(candle.closeTime) &&
      finite(candle.open) && finite(candle.high) && finite(candle.low) &&
      finite(candle.close) && finite(candle.volume) &&
      candle.open > 0 && candle.high > 0 && candle.low > 0 && candle.close > 0 &&
      candle.volume >= 0 && candle.closeTime >= candle.openTime &&
      candle.high >= Math.max(candle.open, candle.close, candle.low) &&
      candle.low <= Math.min(candle.open, candle.close, candle.high) &&
      typeof candle.closed === 'boolean' &&
      candle.closeTime - candle.openTime === intervalMs - 1;
    if (!valid) {
      malformedCount++;
      continue;
    }
    if (firstOpenTime === null) firstOpenTime = candle.openTime;
    if (previousOpenTime !== null) {
      const delta = candle.openTime - previousOpenTime;
      if (delta === 0) duplicateCount++;
      else if (delta < 0) outOfOrderCount++;
      else if (delta < intervalMs) irregularIntervalCount++;
      else if (delta > intervalMs) {
        gapCount++;
        missingIntervals += Math.max(1, Math.round(delta / intervalMs) - 1);
      }
    }
    previousOpenTime = candle.openTime;
    lastCloseTime = candle.closeTime;
    if (!candle.closed || candle.closeTime > nowMs) openCandleCount++;
  }

  const candleAgeMs = lastCloseTime === null ? Number.POSITIVE_INFINITY : Math.max(0, nowMs - lastCloseTime);
  const fetchAgeMs = Math.max(0, nowMs - fetchedAtMs);
  const ageMs = Number.isFinite(candleAgeMs) ? Math.max(candleAgeMs, fetchAgeMs) : null;
  const stale = lastCloseTime === null || candleAgeMs > intervalMs * rules.maxAgeIntervals || fetchAgeMs > intervalMs * rules.maxAgeIntervals;
  if (malformedCount) rejectionReasons.push(`Malformed candle rows: ${malformedCount}.`);
  if (duplicateCount) rejectionReasons.push(`Duplicate candle timestamps: ${duplicateCount}.`);
  if (outOfOrderCount) rejectionReasons.push(`Out-of-order candle timestamps: ${outOfOrderCount}.`);
  if (irregularIntervalCount) rejectionReasons.push(`Unexpected candle spacing shorter than ${interval}: ${irregularIntervalCount}.`);
  if (rules.requireContiguous && gapCount) rejectionReasons.push(`Candle history contains ${gapCount} gap(s), approximately ${missingIntervals} missing interval(s).`);
  if (rules.requireClosed && openCandleCount) rejectionReasons.push(`Unclosed/future candles present: ${openCandleCount}.`);
  if (rules.requireFresh && stale) rejectionReasons.push('Latest candle is stale or no valid candle timestamp is available.');
  if (candles.length === 0) rejectionReasons.push('No candles supplied.');
  if (fetchedAtMs < 0 || nowMs < 0) rejectionReasons.push('Timestamps must be non-negative.');

  if (!rules.requireFresh && stale) warnings.push('Historical mode: freshness was measured but not used as a rejection gate.');
  if (!rules.requireContiguous && gapCount) warnings.push('Gaps were detected but contiguous history was not required.');

  return {
    mode: 'MARKET_DATA_INTEGRITY_DIAGNOSTIC_ONLY',
    executionAllowed: false,
    accepted: rejectionReasons.length === 0,
    interval,
    candleCount: candles.length,
    malformedCount,
    duplicateCount,
    outOfOrderCount,
    irregularIntervalCount,
    gapCount,
    missingIntervals,
    openCandleCount,
    stale,
    ageMs,
    firstOpenTime,
    lastCloseTime,
    rejectionReasons,
    warnings,
    limitations: [
      'This is a structural and timestamp diagnostic, not proof that exchange data is authentic or complete.',
      'A contiguous candle series can still contain incorrect prices, survivorship bias or venue-specific outages.',
      'Historical research should set requireFresh=false; live decision paths must retain freshness enforcement.',
      'This module does not submit, amend, cancel or reconcile orders and does not change the Director → Execution-Agent handoff.',
    ],
  };
}
