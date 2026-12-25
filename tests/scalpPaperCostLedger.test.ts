import assert from 'node:assert/strict';
import test from 'node:test';
import { buildScalpPaperCostLedger } from '../server/ai/adaptive/scalpPaperCostLedger.ts';
import type { ScalpTradeRecord } from '../src/scalpTypes.ts';

const trade = (overrides: Partial<ScalpTradeRecord> = {}): ScalpTradeRecord => ({
  id: 'paper-1', symbol: 'BTCUSDT', interval: '5m', style: 'micro_trend',
  entryRegime: 'STRONG_UPTREND', side: 'LONG', executionMode: 'maker_limit',
  executionModel: 'realistic_maker_limit_sim', marketType: 'usd_m_perpetual',
  entryTime: 1, exitTime: 2, utcDay: '2026-12-25', entryRawPrice: 100,
  exitRawPrice: 101, entryPrice: 100.1, exitPrice: 100.9, quantity: 1,
  notionalUsd: 100, grossPnlUsd: 0.9, entryFeeUsd: 0.01, exitFeeUsd: 0.01,
  feesUsd: 0.02, spreadUsd: 0.1, slippageUsd: 0.1, fundingUsd: 0.01,
  fundingSource: 'estimated_fallback', adverseSelectionUsd: 0.02,
  entryWasMaker: true, exitWasMaker: false, netPnlUsd: 0.75, returnPct: 0.75,
  targetNetProfitPct: 0.1, barsHeld: 1, holdMinutes: 5, exitReason: 'STOP_LOSS',
  ...overrides,
});

test('reconstructs closePosition accounting without double-counting entry impact', () => {
  const report = buildScalpPaperCostLedger([trade()]);
  assert.equal(report.trades, 1);
  assert.equal(report.reconciledTrades, 1);
  assert.equal(report.unreconciledTrades, 0);
  assert.ok(Math.abs(report.derivedExitImpactUsd - 0.1) < 1e-10);
  assert.ok(Math.abs(report.reconstructedNetPnlUsd - 0.75) < 1e-10);
  assert.equal(report.label, 'simulated_paper_records');
});

test('groups by execution model and identifies unknown models and funding assumptions', () => {
  const report = buildScalpPaperCostLedger([
    trade(), trade({ id: 'paper-2', executionModel: 'taker_market_sim' }),
    trade({ id: 'paper-3', executionModel: undefined, fundingSource: undefined }),
  ]);
  assert.equal(report.trades, 3);
  assert.deepEqual(report.groups.map((g) => g.executionModel), [
    'realistic_maker_limit_sim', 'taker_market_sim', 'unknown',
  ]);
  assert.equal(report.missingFundingSource, 1);
  assert.equal(report.fundingSourceCounts.estimated_fallback, 2);
});

test('handles empty samples and missing or invalid fields without NaN poisoning', () => {
  const empty = buildScalpPaperCostLedger([]);
  assert.equal(empty.trades, 0);
  assert.equal(empty.netPnlUsd, 0);
  const broken = trade({ exitPrice: undefined as unknown as number, feesUsd: Number.NaN });
  const report = buildScalpPaperCostLedger([broken]);
  assert.equal(report.missingRequiredFields, 1);
  assert.equal(report.invalidNumericFields, 1);
  assert.equal(report.unreconciledTrades, 1);
  assert.ok(Number.isFinite(report.netPnlUsd));
});

test('does not mutate the supplied records', () => {
  const rows = [trade()];
  const before = structuredClone(rows);
  buildScalpPaperCostLedger(rows);
  assert.deepEqual(rows, before);
});
