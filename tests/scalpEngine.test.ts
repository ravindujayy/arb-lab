import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { OhlcvCandle } from '../src/aiTypes.ts';
import type { ScalpFrequencyMetrics, ScalpInterval } from '../src/scalpTypes.ts';
import {
  buildScalpIndicators,
  computeRollingVwap,
  computeScalpCostBreakdown,
  computeRealisticMakerCostModel,
  createDefaultScalpConfig,
  evaluateScalpBar,
  evaluateScalpGates,
  runScalpBacktest,
} from '../server/ai/adaptive/scalpEngine.ts';
import { ScalpPaperStore } from '../server/ai/adaptive/scalpStore.ts';
import { createDefaultMakerSimConfig } from '../server/ai/adaptive/makerExecutionSim.ts';

function makeCandles(
  count: number,
  intervalMs: number,
  priceFn: (i: number) => { open: number; high: number; low: number; close: number; volume: number }
): OhlcvCandle[] {
  const start = Date.UTC(2026, 5, 1, 0, 0, 0);
  const out: OhlcvCandle[] = [];
  for (let i = 0; i < count; i++) {
    const p = priceFn(i);
    const openTime = start + i * intervalMs;
    out.push({
      openTime,
      closeTime: openTime + intervalMs - 1,
      open: p.open,
      high: p.high,
      low: p.low,
      close: p.close,
      volume: p.volume,
      closed: true,
    });
  }
  return out;
}


test('Realistic maker cost model exposes reconcilable maker, emergency, and blended components', () => {
  const cfg = createDefaultScalpConfig();
  const makerCfg = createDefaultMakerSimConfig();
  const model = computeRealisticMakerCostModel({
    cfg, makerCfg, interval: '5m', side: 'LONG', winProb: 0.6,
  });
  const maker = model.makerTpExit;
  const emergency = model.emergencyTakerExit;
  const blended = model.blendedRoundTrip;

  assert.equal(model.units, 'pct_of_notional');
  assert.equal(maker.spreadPct, 0, 'Resting maker TP must not be charged spread crossing');
  assert.equal(maker.slippagePct, 0, 'Resting maker TP must not be charged taker slippage');
  assert.ok(Math.abs(maker.totalCostPct - (
    maker.entryFeePct + maker.exitFeePct + maker.fundingPct + maker.adverseSelectionBasePct
  )) < 1e-10);
  assert.ok(Math.abs(emergency.totalCostPct - (
    emergency.entryFeePct + emergency.exitFeePct + emergency.halfSpreadPct +
    emergency.slippagePct + emergency.adverseSelectionPct + emergency.fundingPct
  )) < 1e-10);
  assert.ok(Math.abs(blended.totalExpectedCostPct - (
    blended.entryFeePct + blended.exitFeeBlendedPct + blended.spreadBlendedPct +
    blended.slippageBlendedPct + blended.fundingPct + blended.expectedAdverseSelectionPct
  )) < 1e-10);
  assert.ok(Math.abs(blended.totalExpectedCostPct - (
    blended.winProbUsed * maker.totalCostPct + blended.lossProb * emergency.totalCostPct
  )) < 1e-10, 'Blended cost must reconcile to conditional maker-TP and emergency exits');
});

test('Scalp cost math distinguishes maker vs taker and blocks unprofitable tiny taker targets', () => {
  const makerCfg = createDefaultScalpConfig({
    targetNetProfitPct: 0.15,
    costs: { ...createDefaultScalpConfig().costs, executionMode: 'maker_limit' },
  });
  const takerCfg = createDefaultScalpConfig({
    targetNetProfitPct: 0.1,
    costs: { ...createDefaultScalpConfig().costs, executionMode: 'taker_market' },
  });

  const makerCost = computeScalpCostBreakdown(makerCfg, '5m', 'LONG', 1);
  const takerCost = computeScalpCostBreakdown(takerCfg, '5m', 'LONG', 1);

  assert.ok(makerCost.totalCostPct < takerCost.totalCostPct, 'Maker RT cost must be lower than taker RT cost');
  assert.ok(
    Math.abs(makerCost.requiredGrossTpPct - (makerCfg.targetNetProfitPct + makerCost.totalCostPct)) < 1e-4,
    'requiredGrossTpPct must equal targetNetProfitPct + totalCostPct'
  );
  assert.ok(
    takerCost.costToGrossRatio > takerCfg.filters.maxCostToGrossRatio,
    '0.10% net target under taker fees must exceed maxCostToGrossRatio'
  );

  // Verify evaluateScalpBar rejects 0.10% taker target cleanly via costGate
  const candles = makeCandles(120, 5 * 60_000, (i) => {
    const c = 100 + i * 0.08 + Math.sin(i * 0.5) * 0.15;
    return { open: c - 0.05, high: c + 0.15, low: c - 0.15, close: c, volume: 1000 };
  });
  const ind = buildScalpIndicators(candles, takerCfg.filters.vwapWindow);
  const res = evaluateScalpBar({
    candles,
    ind,
    idx: 100,
    interval: '5m',
    cfg: takerCfg,
  });
  assert.equal(res.candidate, null);
  assert.equal(res.rejectType, 'costGate');
});

test('Rolling VWAP and scalp bar evaluation are strictly causal (zero look-ahead)', () => {
  const base = makeCandles(140, 5 * 60_000, (i) => {
    const trend = 100 + i * 0.05 + Math.sin(i * 0.3) * 0.4;
    return {
      open: trend - 0.06,
      high: trend + 0.25,
      low: trend - 0.25,
      close: trend,
      volume: 1000 + (i % 7) * 120,
    };
  });

  const mutated = base.map((c, idx) =>
    idx > 95
      ? { ...c, open: c.open * 1.4, high: c.high * 1.5, low: c.low * 1.3, close: c.close * 1.45, volume: c.volume * 9 }
      : { ...c }
  );

  const v1 = computeRollingVwap(base, 48);
  const v2 = computeRollingVwap(mutated, 48);
  for (let i = 0; i <= 95; i++) {
    assert.equal(v1.vwap[i], v2.vwap[i], `VWAP mutated at past bar ${i}`);
    assert.equal(v1.zScore[i], v2.zScore[i], `VWAP zScore mutated at past bar ${i}`);
  }

  const cfg = createDefaultScalpConfig();
  const ind1 = buildScalpIndicators(base, cfg.filters.vwapWindow);
  const ind2 = buildScalpIndicators(mutated, cfg.filters.vwapWindow);
  const e1 = evaluateScalpBar({ candles: base, ind: ind1, idx: 95, interval: '5m', cfg });
  const e2 = evaluateScalpBar({ candles: mutated, ind: ind2, idx: 95, interval: '5m', cfg });
  assert.deepEqual(e1.candidate, e2.candidate);
  assert.equal(e1.regime, e2.regime);
});

test('Scalp liquidity filter rejects low-volume / wide-range bars and backtester reconciles exact costs', () => {
  const candles = makeCandles(160, 5 * 60_000, (i) => {
    const p = 100 + i * 0.12 + (i % 3 === 0 ? 0.08 : -0.02);
    const vol = i === 105 ? 50 : 1200 + (i % 5) * 100;
    return { open: p - 0.08, high: p + 0.3, low: p - 0.22, close: p, volume: vol };
  });

  const cfg = createDefaultScalpConfig({
    targetNetProfitPct: 0.2,
    filters: { ...createDefaultScalpConfig().filters, minVolumeRatio: 0.8 },
  });
  const ind = buildScalpIndicators(candles, cfg.filters.vwapWindow);
  const lowVolRes = evaluateScalpBar({ candles, ind, idx: 105, interval: '5m', cfg });
  assert.equal(lowVolRes.candidate, null);
  assert.equal(lowVolRes.rejectType, 'liquiditySpread');

  // Verify cost accounting reconciliation on a full run
  const bt = runScalpBacktest({
    symbol: 'BTCUSDT',
    interval: '5m' as ScalpInterval,
    source: 'binance',
    candles,
    config: cfg,
    startingBalanceUsd: 10_000,
  });
  const sumNet = bt.trades.reduce((a, t) => a + t.netPnlUsd, 0);
  const expectedEnding = 10_000 + sumNet;
  assert.ok(
    Math.abs(bt.metrics.endingBalanceUsd - expectedEnding) < 0.05,
    'Ending balance must reconcile exactly with sum of closed trade net P&L'
  );
  assert.ok(
    bt.metrics.totalCostsUsd >= 0 &&
      Math.abs(
        bt.metrics.totalCostsUsd -
          (bt.metrics.totalFeesUsd +
            bt.metrics.totalSpreadUsd +
            bt.metrics.totalSlippageUsd +
            bt.metrics.totalFundingUsd)
      ) < 0.01
  );
});

test('Strict 7-gate evaluator rejects high win-rate negative expectancy and failed 2x cost survival', () => {
  const mkMetrics = (over: Partial<ScalpFrequencyMetrics>): ScalpFrequencyMetrics => ({
    startingBalanceUsd: 10_000,
    endingBalanceUsd: 9_900,
    grossProfitUsd: 500,
    netProfitUsd: -100,
    netRoiPct: -1,
    buyAndHoldReturnPct: 0,
    totalTrades: 45,
    winningTrades: 36, // 80% win rate!
    losingTrades: 9,
    winRatePct: 80,
    profitFactor: 0.85,
    expectancyUsd: -2.22,
    netProfitPerTradeUsd: -2.22,
    netProfitPerTradePct: -0.05,
    avgTradesPerDay: 9,
    activeDays: 5,
    totalDays: 5,
    medianHoldMinutes: 25,
    avgHoldMinutes: 30,
    dailyNetPnlAvgUsd: -20,
    maxConsecutiveLosses: 2,
    maxDailyDrawdownPct: 0.8,
    maxDrawdownPct: 2.1,
    maxDrawdownUsd: 210,
    profitableDaysPct: 60,
    sharpeRatio: -1.1,
    totalFeesUsd: 180,
    totalSpreadUsd: 40,
    totalSlippageUsd: 60,
    totalFundingUsd: 5,
    totalCostsUsd: 285,
    costsAsPctOfGrossProfit: 57,
    cashIdleBarsPct: 65,
    rejections: {
      costGate: 0, liquiditySpread: 0, volatility: 0, cooldown: 0, frequencyCap: 0,
      dailyProfitLock: 0, dailyLossLimit: 0, drawdownBreaker: 0, noSignal: 0,
    },
    byStyle: [],
    byRegime: [
      { regime: 'STRONG_UPTREND', trades: 20, winningTrades: 16, winRatePct: 80, netProfitUsd: -40, profitFactor: 0.9 },
      { regime: 'SIDEWAYS', trades: 25, winningTrades: 20, winRatePct: 80, netProfitUsd: -60, profitFactor: 0.8 },
    ],
    dailyPnlSeries: [],
    ...over,
  });

  // 80% win rate with negative expectancy MUST be REJECTED
  const negExp = evaluateScalpGates({
    full: mkMetrics({}),
    test: mkMetrics({ totalTrades: 12, netProfitUsd: 20, netRoiPct: 0.2, profitFactor: 1.1 }),
    stress2x: mkMetrics({ netProfitUsd: -300, netRoiPct: -3, profitFactor: 0.5 }),
    maxDrawdownLimitPct: 8,
  });
  assert.equal(negExp.verdict, 'REJECTED');
  assert.equal(negExp.gates.find((g) => g.label === 'Positive Net Expectancy')?.passed, false);

  // Positive 1x but fails 2x cost stress MUST be REJECTED
  const fragile = evaluateScalpGates({
    full: mkMetrics({
      netProfitUsd: 120, netRoiPct: 1.2, expectancyUsd: 2.67, profitFactor: 1.25,
      byRegime: [
        { regime: 'STRONG_UPTREND', trades: 20, winningTrades: 14, winRatePct: 70, netProfitUsd: 80, profitFactor: 1.4 },
        { regime: 'SIDEWAYS', trades: 25, winningTrades: 17, winRatePct: 68, netProfitUsd: 40, profitFactor: 1.2 },
      ],
    }),
    test: mkMetrics({ totalTrades: 12, netProfitUsd: 40, netRoiPct: 0.4, profitFactor: 1.2 }),
    stress2x: mkMetrics({ netProfitUsd: -50, netRoiPct: -0.5, profitFactor: 0.88 }),
    maxDrawdownLimitPct: 8,
  });
  assert.equal(fragile.verdict, 'REJECTED');
  assert.equal(fragile.gates.find((g) => g.label === 'Survives 2× Transaction Costs')?.passed, false);
});

test('ScalpPaperStore enforces liveModeLocked, clamps hard risk caps, and persists state in isolated temp dir', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'arblab-scalp-'));
  const filePath = path.join(tmpDir, 'scalp-paper-state.json');

  try {
    const store = new ScalpPaperStore({ stateFilePath: filePath });
    const initial = store.getState();
    assert.equal(initial.liveModeLocked, true);
    assert.equal(initial.runtime.liveModeLocked, true);

    // Attempt to loosen hard risk caps maliciously
    const updated = store.updateConfig({
      targetNetProfitPct: 0.3,
      risk: {
        ...initial.config.risk,
        dailyLossLimitPct: 50,
        maxDrawdownPct: 90,
        riskPerTradePct: 25,
      },
    });
    assert.ok(updated.config.risk.dailyLossLimitPct <= 3.0, 'dailyLossLimitPct must be clamped <= 3%');
    assert.ok(updated.config.risk.maxDrawdownPct <= 12.0, 'maxDrawdownPct must be clamped <= 12%');
    assert.ok(updated.config.risk.riskPerTradePct <= 1.0, 'riskPerTradePct must be clamped <= 1%');
    assert.equal(updated.config.targetNetProfitPct, 0.3);

    // Reload from disk and verify persistence
    const reloaded = new ScalpPaperStore({ stateFilePath: filePath });
    assert.equal(reloaded.getState().config.targetNetProfitPct, 0.3);
    assert.equal(reloaded.getState().liveModeLocked, true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
