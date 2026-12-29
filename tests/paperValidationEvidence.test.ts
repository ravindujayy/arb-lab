import assert from 'node:assert/strict';
import test from 'node:test';
import { collectFrameworkPaperEvidence, type FrameworkPaperLedgerSnapshot, type PaperLedgerTrade } from '../server/integrations/paperValidationEvidence.ts';

const t0 = Date.parse('2026-01-01T10:00:00.000Z');
function trade(id: string, side: 'BUY' | 'SELL', pnl: number, day: number): PaperLedgerTrade {
  return {
    id, source: 'autohedge', symbol: 'BTCUSDT', side, quantity: 0.01,
    price: side === 'BUY' ? 100_000 : 101_000,
    notionalUsd: 1_000, feeUsd: 1, realizedPnlUsd: pnl,
    reason: 'SIGNAL', timestamp: new Date(t0 + day * 86_400_000).toISOString(),
  };
}
function snapshot(overrides: Partial<FrameworkPaperLedgerSnapshot> = {}): FrameworkPaperLedgerSnapshot {
  return {
    startingCashUsd: 10_000, cashUsd: 10_100, equityUsd: 10_100,
    realizedPnlUsd: 100, unrealizedPnlUsd: 0, halted: false,
    openPositions: [], trades: [
      trade('b1', 'BUY', -1, 0), trade('s1', 'SELL', 40, 1),
      trade('b2', 'BUY', -1, 2), trade('s2', 'SELL', 60, 3),
    ],
    updatedAt: new Date(t0 + 3 * 86_400_000).toISOString(),
    execution: 'SIMULATED_BINANCE_SPOT_PRICES_NO_ORDERS',
    ...overrides,
  };
}

test('counts only matched closed round trips and uses SELL net realized PnL', () => {
  const report = collectFrameworkPaperEvidence(snapshot(), '2026-01-05T00:00:00.000Z');
  assert.equal(report.executionAllowed, false);
  assert.equal(report.totalClosedTrades, 2);
  assert.equal(report.sources[0].netRealizedPnlUsd, 100);
  assert.equal(report.sources[0].netReturnFraction, 0.01);
  assert.equal(report.sources[0].sampleDays, 3);
  assert.equal(report.sources[0].eligibleForHumanReview, false);
});

test('excludes unmatched BUYs and SELLs and discloses the gap', () => {
  const report = collectFrameworkPaperEvidence(snapshot({
    trades: [trade('orphan-sell', 'SELL', 10, 0), trade('open-buy', 'BUY', -1, 1)],
  }));
  assert.equal(report.totalClosedTrades, 0);
  assert.equal(report.sources[0].unmatchedBuys, 1);
  assert.equal(report.sources[0].unmatchedSells, 1);
  assert.ok(report.sources[0].rejectionReasons.some((reason) => reason.includes('unmatched')));
});

test('does not claim Sharpe, fill realism, strategy identity or promotion eligibility', () => {
  const source = collectFrameworkPaperEvidence(snapshot()).sources[0];
  assert.equal(source.sharpeRatio, null);
  assert.equal(source.exchangeFillsVerified, false);
  assert.equal(source.strategyIdentityVerified, false);
  assert.equal(source.slippageRecorded, false);
  assert.equal(source.fundingRecorded, false);
  assert.equal(source.eligibleForHumanReview, false);
});

test('flags a ledger at the 2,000-record retention limit', () => {
  const rows = Array.from({ length: 2_000 }, (_, index) => trade(`b${index}`, 'BUY', -1, index));
  const report = collectFrameworkPaperEvidence(snapshot({ trades: rows }));
  assert.equal(report.historyRetentionLimitReached, true);
  assert.ok(report.sources[0].rejectionReasons.some((reason) => reason.includes('retention cap')));
});

test('does not pair BUY and SELL records with mismatched quantities', () => {
  const report = collectFrameworkPaperEvidence(snapshot({
    trades: [
      trade('buy-1', 'BUY', -1, 0),
      { ...trade('sell-partial', 'SELL', 20, 1), quantity: 0.005 },
      trade('sell-full', 'SELL', 40, 2),
    ],
  }));
  assert.equal(report.totalClosedTrades, 1);
  assert.equal(report.sources[0].unmatchedSells, 1);
  assert.equal(report.sources[0].unmatchedBuys, 0);
});

test('rejects malformed ledger snapshots', () => {
  assert.throws(() => collectFrameworkPaperEvidence(snapshot({ startingCashUsd: 0 })), /Invalid framework paper ledger/);
});

test('preserves strategy identity for newly recorded trades and exposes account daily snapshots', () => {
  const attributed = snapshot({
    trades: [
      { ...trade('b1', 'BUY', -1, 0), signalId: 'sig-1', strategyId: 'mean-revert', strategyVersion: 'v2', timeframe: '5m' },
      { ...trade('s1', 'SELL', 40, 1), signalId: 'sig-1', strategyId: 'mean-revert', strategyVersion: 'v2', timeframe: '5m' },
    ],
    dailyEquitySnapshots: [
      { date: '2026-01-01', timestamp: '2026-01-01T23:59:00.000Z', equityUsd: 10_000, cashUsd: 9_000, openPositionCount: 1 },
      { date: '2026-01-02', timestamp: '2026-01-02T23:59:00.000Z', equityUsd: 10_040, cashUsd: 10_040, openPositionCount: 0 },
    ],
  });
  const report = collectFrameworkPaperEvidence(attributed);
  assert.equal(report.sources[0].strategyId, 'mean-revert');
  assert.equal(report.sources[0].strategyVersion, 'v2');
  assert.equal(report.sources[0].timeframe, '5m');
  assert.equal(report.sources[0].strategyIdentityVerified, true);
  assert.equal(report.dailyEquitySnapshotCount, 2);
  assert.equal(report.dailyEquitySnapshots[1].equityUsd, 10_040);
  assert.equal(report.sources[0].sharpeRatio, null);
});
