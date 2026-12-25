import assert from 'node:assert/strict';
import test from 'node:test';
import { buildScalpProfitabilityReport } from '../server/ai/adaptive/scalpProfitability.ts';
import type { ScalpTradeRecord } from '../src/scalpTypes.ts';

function trade(id: number, style: 'micro_trend' | 'ema_pullback', regime: 'STRONG_UPTREND' | 'SIDEWAYS', pnl: number): ScalpTradeRecord {
  return {
    id: String(id), symbol: 'BTCUSDT', interval: '5m', style, entryRegime: regime, side: 'LONG',
    executionMode: 'maker_limit', executionModel: 'realistic_maker_limit_sim', marketType: 'usd_m_perpetual',
    entryTime: id * 60_000, exitTime: id * 60_000 + 30_000, utcDay: '2026-12-25',
    entryRawPrice: 100, exitRawPrice: pnl >= 0 ? 100.2 : 99.8, entryPrice: 100, exitPrice: 100,
    quantity: 1, notionalUsd: 100, grossPnlUsd: pnl, entryFeeUsd: 0.01, exitFeeUsd: 0.01,
    feesUsd: 0.02, spreadUsd: 0.01, slippageUsd: 0.01, fundingUsd: 0,
    adverseSelectionUsd: 0, fundingSource: 'none', entryWasMaker: true, exitWasMaker: true,
    netPnlUsd: pnl, returnPct: pnl, targetNetProfitPct: 0.2, barsHeld: 2, holdMinutes: 10,
    exitReason: pnl >= 0 ? 'TAKE_PROFIT' : 'STOP_LOSS',
  };
}

test('profitability report groups by style and entry regime with honest small-sample status', () => {
  const rows = Array.from({ length: 40 }, (_, i) => trade(i + 1, 'micro_trend', 'STRONG_UPTREND', 1));
  rows.push(trade(41, 'ema_pullback', 'SIDEWAYS', -1));
  const report = buildScalpProfitabilityReport(rows);
  assert.equal(report.totalTrades, 41);
  assert.equal(report.styles[0].style, 'micro_trend');
  assert.equal(report.styles[0].trades, 40);
  assert.equal(report.styles[0].status, 'positive_evidence');
  assert.equal(report.regimes.find(x => x.regime === 'SIDEWAYS')?.trades, 1);
  assert.equal(report.regimes.find(x => x.regime === 'SIDEWAYS')?.status, 'insufficient_sample');
  assert.equal(report.styles.find(x => x.style === 'ema_pullback')?.status, 'insufficient_sample');
});

test('profitability report calculates net expectancy, costs and chronological drawdown', () => {
  const rows = [trade(1, 'micro_trend', 'STRONG_UPTREND', 2), trade(2, 'micro_trend', 'STRONG_UPTREND', -3)];
  const group = buildScalpProfitabilityReport(rows).styles[0];
  assert.equal(group.expectancyUsd, -0.5);
  assert.equal(group.netPnlUsd, -1);
  assert.equal(group.maxDrawdownUsd, 3);
  assert.equal(group.avgFeesUsd, 0.02);
  assert.equal(group.trades, 2);
});

test('profitability report marks estimated funding and excludes malformed records', () => {
  const estimated = trade(1, 'micro_trend', 'STRONG_UPTREND', 1);
  estimated.fundingSource = 'estimated_fallback';
  const malformed = { ...trade(2, 'ema_pullback', 'SIDEWAYS', 1), netPnlUsd: Number.NaN };
  const report = buildScalpProfitabilityReport([estimated, malformed]);
  assert.equal(report.totalTrades, 1);
  assert.equal(report.styles[0].estimatedFundingTrades, 1);
});


test('execution-model groups stay separate and use deterministic block-bootstrap intervals', () => {
  const rows = Array.from({ length: 60 }, (_, i) => {
    const row = trade(i + 1, 'micro_trend', 'STRONG_UPTREND', i % 2 === 0 ? 1 : -0.2);
    row.executionModel = i < 30 ? 'realistic_maker_limit_sim' : 'naive_touch_baseline';
    return row;
  });
  const first = buildScalpProfitabilityReport(rows);
  const second = buildScalpProfitabilityReport(rows);
  assert.equal(first.executionModels.length, 2);
  assert.deepEqual(first.executionModels.map(x => x.executionModel), second.executionModels.map(x => x.executionModel));
  assert.deepEqual(first.executionModels.map(x => [x.expectancyCi95LowUsd, x.expectancyCi95HighUsd]),
    second.executionModels.map(x => [x.expectancyCi95LowUsd, x.expectancyCi95HighUsd]));
  assert.equal(first.executionModels[0].trades, 30);
  assert.equal(first.executionModels[0].bootstrapIterations, 1000);
  assert.ok(first.executionModels[0].bootstrapBlockLength >= 2);
});
