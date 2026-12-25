import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { OhlcvCandle } from '../src/aiTypes.ts';
import type { PendingMakerOrder, RealisticScalpMetrics } from '../src/scalpTypes.ts';
import {
  computeMakerLimitPrice,
  createDefaultMakerSimConfig,
  doesMakerTpFill,
  simulateMakerOrderBar,
} from '../server/ai/adaptive/makerExecutionSim.ts';
import {
  computeCausalHtfTrend,
  evaluateExecutionAcceptance,
  evaluateNetExpectancy,
  runRealisticScalpBacktest,
} from '../server/ai/adaptive/executionOptimizer.ts';
import { createDefaultScalpConfig, resolveStopLossFillPrice } from '../server/ai/adaptive/scalpEngine.ts';
import { ScalpPaperStore } from '../server/ai/adaptive/scalpStore.ts';

function makeBar(
  openTime: number,
  o: number,
  h: number,
  l: number,
  c: number,
  volume = 1000
): OhlcvCandle {
  return {
    openTime,
    closeTime: openTime + 5 * 60_000 - 1,
    open: o,
    high: h,
    low: l,
    close: c,
    volume,
    closed: true,
  };
}

function makeOrder(overrides: Partial<PendingMakerOrder> = {}): PendingMakerOrder {
  return {
    id: 'pmo_test_1',
    idempotencyKey: 'BTCUSDT:5m:1:LONG',
    symbol: 'BTCUSDT',
    interval: '5m',
    style: 'ema_pullback',
    entryRegime: 'STRONG_UPTREND',
    side: 'LONG',
    limitPrice: 100.0,
    targetNotionalUsd: 1000,
    filledNotionalUsd: 0,
    filledQty: 0,
    targetGrossPct: 0.45,
    stopGrossPct: 0.38,
    targetNetProfitPct: 0.3,
    createdAtBarTime: 0,
    createdAtMs: 0,
    ageBars: 1,
    replacements: 0,
    signalAtr: 0.3,
    confidence: 0.65,
    expectedNetEdgePct: 0.05,
    ...overrides,
  };
}

test('stop-market simulation accounts for gaps through the stop price', () => {
  assert.equal(resolveStopLossFillPrice('LONG', 99, 97), 97, 'long stop gaps down and fills at the worse open');
  assert.equal(resolveStopLossFillPrice('SHORT', 101, 103), 103, 'short stop gaps up and fills at the worse open');
  assert.equal(resolveStopLossFillPrice('LONG', 99, 100), 99, 'ordinary long stop touch remains at stop');
  assert.equal(resolveStopLossFillPrice('SHORT', 101, 100), 101, 'ordinary short stop touch remains at stop');
});

test('Maker simulator does NOT auto-fill on mere touch and requires trade-through + volume', () => {
  const cfg = createDefaultMakerSimConfig();
  const limit = computeMakerLimitPrice(100, 'LONG', cfg);
  assert.ok(limit < 100, 'LONG limit price must rest below signal close');

  const shortLimit = computeMakerLimitPrice(100, 'SHORT', cfg);
  assert.ok(shortLimit > 100, 'SHORT limit price must rest above signal close');

  // Exact touch on low === limitPrice MUST remain pending (not filled!)
  const touchRes = simulateMakerOrderBar({
    order: makeOrder({ limitPrice: 100 }),
    bar: makeBar(0, 100.2, 100.4, 100.0, 100.3),
    volumeRatio: 1.5,
    cfg,
  });
  assert.equal(touchRes.outcome, 'PENDING');
  assert.equal(touchRes.fillFraction, 0);

  // Thin volume touch-through MUST also NOT clear queue
  const thinVolRes = simulateMakerOrderBar({
    order: makeOrder({ limitPrice: 100 }),
    bar: makeBar(0, 100.1, 100.2, 99.8, 99.95),
    volumeRatio: 0.2,
    cfg,
  });
  assert.equal(thinVolRes.outcome, 'PENDING');
  assert.equal(thinVolRes.fillFraction, 0);

  // Deep trade-through with healthy volume fills fully with positive adverse selection cost
  const deepRes = simulateMakerOrderBar({
    order: makeOrder({ limitPrice: 100 }),
    bar: makeBar(0, 100.1, 100.1, 99.7, 99.75),
    volumeRatio: 1.4,
    cfg,
  });
  assert.equal(deepRes.outcome, 'FULL');
  assert.equal(deepRes.fillFraction, 1);
  assert.ok(deepRes.adverseSelectionBps > cfg.adverseSelectionBaseBps, 'Sharp close against fill must increase adverse selection');
});

test('Maker simulator handles partial fills, TTL expiration, runaway cancel, and single cancel-replace', () => {
  const cfg = createDefaultMakerSimConfig({ queuePenetrationBps: 4.0, orderTtlBars: 3, cancelDriftAtrMult: 1.2 });

  // Modest penetration (~2 bps with 4 bps req => ~0.4-0.6 progress) -> PARTIAL fill
  const partialRes = simulateMakerOrderBar({
    order: makeOrder({ limitPrice: 100 }),
    bar: makeBar(0, 100.05, 100.1, 99.978, 100.02),
    volumeRatio: 1.2,
    cfg,
  });
  assert.equal(partialRes.outcome, 'PARTIAL');
  assert.ok(partialRes.fillFraction >= cfg.partialFillMinPct && partialRes.fillFraction < 1);

  // Expired after TTL bars without touch
  const expiredRes = simulateMakerOrderBar({
    order: makeOrder({ limitPrice: 100, ageBars: 3 }),
    bar: makeBar(0, 100.1, 100.2, 100.05, 100.15),
    volumeRatio: 1.0,
    cfg,
  });
  assert.equal(expiredRes.outcome, 'EXPIRED');

  // Slight runaway drift (between 1.2x and 1.2*1.35x ATR) allows 1 cancel-replace
  const replaceRes = simulateMakerOrderBar({
    order: makeOrder({ limitPrice: 100, signalAtr: 0.3, replacements: 0 }),
    bar: makeBar(0, 100.2, 100.45, 100.15, 100.40),
    volumeRatio: 1.0,
    cfg,
  });
  assert.equal(replaceRes.outcome, 'REPLACED');
  assert.ok(typeof replaceRes.newLimitPrice === 'number' && replaceRes.newLimitPrice < 100.40);

  // Already replaced once -> CANCELLED on next drift
  const cancelRes = simulateMakerOrderBar({
    order: makeOrder({ limitPrice: 100, signalAtr: 0.3, replacements: 1 }),
    bar: makeBar(0, 100.2, 100.45, 100.15, 100.40),
    volumeRatio: 1.0,
    cfg,
  });
  assert.equal(cancelRes.outcome, 'CANCELLED');

  // Maker TP requires modest trade-through (mere touch does NOT fill TP)
  assert.equal(
    doesMakerTpFill({ side: 'LONG', tpPrice: 100.5, bar: makeBar(0, 100.2, 100.5, 100.1, 100.4), volumeRatio: 1.2, cfg }),
    false
  );
  assert.equal(
    doesMakerTpFill({ side: 'LONG', tpPrice: 100.5, bar: makeBar(0, 100.2, 100.56, 100.1, 100.52), volumeRatio: 1.2, cfg }),
    true
  );
});

test('Pre-trade Net Expectancy Engine rejects negative expectancy and tiny cost-swamped targets', () => {
  const cfg = createDefaultScalpConfig({ targetNetProfitPct: 0.15 });
  const makerCfg = createDefaultMakerSimConfig();

  // Tiny gross TP relative to maker entry + blended taker SL exit + adverse selection
  const tiny = evaluateNetExpectancy({
    candidate: {
      style: 'short_momentum',
      side: 'LONG',
      confidence: 0.55,
      rationale: 'test',
      targetGrossPct: 0.18,
      stopGrossPct: 0.18,
      expectedNetPct: 0.02,
      rewardToRiskNet: 0.5,
    },
    interval: '5m',
    cfg,
    makerCfg,
    pastTrades: [],
  });
  assert.equal(tiny.allowed, false);
  assert.ok(tiny.costToGrossRatio > 0.5);

  // Low confidence rejected
  const lowConf = evaluateNetExpectancy({
    candidate: {
      style: 'ema_pullback',
      side: 'LONG',
      confidence: 0.35,
      rationale: 'test',
      targetGrossPct: 0.75,
      stopGrossPct: 0.55,
      expectedNetPct: 0.25,
      rewardToRiskNet: 1.1,
    },
    interval: '5m',
    cfg,
    makerCfg,
    pastTrades: [],
  });
  assert.equal(lowConf.allowed, false);
  assert.match(lowConf.reason, /Low confidence/);

  // Strong reward-to-risk with clean confidence passes
  const good = evaluateNetExpectancy({
    candidate: {
      style: 'ema_pullback',
      side: 'LONG',
      confidence: 0.72,
      rationale: 'test',
      targetGrossPct: 0.85,
      stopGrossPct: 0.55,
      expectedNetPct: 0.35,
      rewardToRiskNet: 1.2,
    },
    interval: '5m',
    cfg,
    makerCfg,
    pastTrades: [],
  });
  assert.equal(good.allowed, true);
  assert.ok(good.expectedNetPnlPct > 0);
});

test('Causal HTF trend has zero look-ahead and realistic backtest reconciles cash + adverse selection', () => {
  const start = Date.UTC(2026, 5, 1, 0, 0, 0);
  const candles: OhlcvCandle[] = [];
  for (let i = 0; i < 220; i++) {
    const base = 100 + i * 0.09 + Math.sin(i * 0.35) * 0.55;
    candles.push(makeBar(start + i * 5 * 60_000, base - 0.1, base + 0.45, base - 0.45, base, 1100 + (i % 6) * 150));
  }
  const mutated = candles.map((c, idx) =>
    idx > 165 ? { ...c, open: c.open * 0.5, high: c.high * 0.55, low: c.low * 0.45, close: c.close * 0.5 } : { ...c }
  );

  const h1 = computeCausalHtfTrend(candles, 165, '5m');
  const h2 = computeCausalHtfTrend(mutated, 165, '5m');
  assert.deepEqual(h1, h2, 'Causal HTF bias must be invariant to future bar mutations');

  const cfg = createDefaultScalpConfig({ targetNetProfitPct: 0.4, stopLossRatio: 0.85 });
  const makerCfg = createDefaultMakerSimConfig();
  const bt = runRealisticScalpBacktest({
    symbol: 'BTCUSDT',
    interval: '5m',
    source: 'binance',
    candles,
    config: cfg,
    makerConfig: makerCfg,
    startingBalanceUsd: 10_000,
  });
  const sumNet = bt.trades.reduce((a, t) => a + t.netPnlUsd, 0);
  assert.ok(
    Math.abs(bt.metrics.endingBalanceUsd - (10_000 + sumNet)) < 0.05,
    'Realistic backtest ending balance must reconcile exactly with closed trade net P&L'
  );
  const sumAdv = bt.trades.reduce((a, t) => a + t.adverseSelectionUsd, 0);
  assert.ok(
    Math.abs(bt.metrics.totalAdverseSelectionUsd - sumAdv) < 0.05,
    'Total adverse selection must match sum across closed trades'
  );
});

test('10-gate acceptance evaluator enforces realistic fills, 2x cost survival, and sample size', () => {
  const mk = (over: Partial<RealisticScalpMetrics>): RealisticScalpMetrics => ({
    startingBalanceUsd: 10_000,
    endingBalanceUsd: 10_200,
    grossProfitUsd: 600,
    netProfitUsd: 200,
    netRoiPct: 2.0,
    buyAndHoldReturnPct: 0,
    totalTrades: 120,
    winningTrades: 72,
    losingTrades: 48,
    winRatePct: 60,
    profitFactor: 1.35,
    expectancyUsd: 1.67,
    netProfitPerTradeUsd: 1.67,
    netProfitPerTradePct: 0.08,
    avgTradesPerDay: 12,
    activeDays: 10,
    totalDays: 10,
    medianHoldMinutes: 20,
    avgHoldMinutes: 24,
    dailyNetPnlAvgUsd: 20,
    maxConsecutiveLosses: 3,
    maxDailyDrawdownPct: 0.9,
    maxDrawdownPct: 2.2,
    maxDrawdownUsd: 220,
    profitableDaysPct: 70,
    sharpeRatio: 1.5,
    totalFeesUsd: 120,
    totalSpreadUsd: 25,
    totalSlippageUsd: 40,
    totalFundingUsd: 5,
    totalCostsUsd: 190,
    costsAsPctOfGrossProfit: 31.7,
    cashIdleBarsPct: 60,
    rejections: {
      costGate: 0, liquiditySpread: 0, volatility: 0, cooldown: 0, frequencyCap: 0,
      dailyProfitLock: 0, dailyLossLimit: 0, drawdownBreaker: 0, noSignal: 0,
    },
    byStyle: [],
    byRegime: [
      { regime: 'STRONG_UPTREND', trades: 60, winningTrades: 38, winRatePct: 63, netProfitUsd: 130, profitFactor: 1.4 },
      { regime: 'SIDEWAYS', trades: 60, winningTrades: 34, winRatePct: 57, netProfitUsd: 70, profitFactor: 1.25 },
    ],
    dailyPnlSeries: [],
    executionStats: {
      ordersSubmitted: 160,
      fullFills: 90,
      partialFills: 30,
      missedFills: 40,
      expiredOrders: 25,
      cancelledOrders: 15,
      replacedOrders: 12,
      fillRatePct: 75,
      avgFillRatio: 0.85,
      avgBarsToFill: 1.3,
      makerTpExits: 72,
      emergencyTakerExits: 48,
      totalAdverseSelectionUsd: 35,
    },
    executionRejections: {
      negativeExpectancy: 0, costGate: 0, htfFilter: 0, momentumExhaustion: 0, falseBreakout: 0,
      liquiditySpread: 0, volatility: 0, cooldown: 0, frequencyCap: 0, dailyProfitLock: 0,
      dailyLossLimit: 0, drawdownBreaker: 0, lowConfidence: 0, noSignal: 0,
    },
    totalAdverseSelectionUsd: 35,
    emergencyExitSharePct: 40,
    ...over,
  });

  // 100% naive fill rate MUST fail the Realistic Maker Fills Modeled gate
  const naive = evaluateExecutionAcceptance({
    full: mk({ executionStats: { ...mk({}).executionStats, fillRatePct: 100, missedFills: 0 } }),
    test: mk({ totalTrades: 25, netRoiPct: 0.6 }),
    stress2x: mk({ netRoiPct: 0.5, expectancyUsd: 0.4 }),
    walkForwardConsistencyPct: 75,
    walkForwardPositiveCount: 3,
    stability: { perturbationsTested: 6, profitableCount: 5, stabilityPct: 83, minRoiPct: 0.2, maxRoiPct: 2.1, medianRoiPct: 1.3, samples: [] },
  });
  assert.equal(naive.verdict, 'REJECTED');
  assert.equal(naive.gates.find((g) => g.label === 'Realistic Maker Fills Modeled')?.passed, false);

  // Clean realistic candidate passing all 10 gates is VALIDATED
  const valid = evaluateExecutionAcceptance({
    full: mk({}),
    test: mk({ totalTrades: 25, netRoiPct: 0.6 }),
    stress2x: mk({ netRoiPct: 0.5, expectancyUsd: 0.4 }),
    walkForwardConsistencyPct: 75,
    walkForwardPositiveCount: 3,
    stability: { perturbationsTested: 6, profitableCount: 5, stabilityPct: 83, minRoiPct: 0.2, maxRoiPct: 2.1, medianRoiPct: 1.3, samples: [] },
  });
  assert.equal(valid.verdict, 'VALIDATED');
  assert.equal(valid.gates.filter((g) => g.passed).length, 10);
});

test('ScalpPaperStore keeps immutable configVersions, pendingOrders/makerStats, and permanent live lock', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'arblab-exec-'));
  const filePath = path.join(tmpDir, 'scalp-paper-state.json');

  try {
    const store = new ScalpPaperStore({ stateFilePath: filePath });
    const s0 = store.getState();
    assert.equal(s0.liveModeLocked, true);
    assert.equal(s0.configVersions.length, 1);
    assert.equal(s0.makerConfig.enabled, true);
    assert.deepEqual(s0.pendingOrders, []);

    store.updateConfig({ targetNetProfitPct: 0.4 });
    store.updateConfig({ targetNetProfitPct: 0.5 });
    const s1 = store.getState();
    assert.equal(s1.configVersions.length, 3);
    assert.equal(s1.configVersions[1].targetNetProfitPct, 0.4);
    assert.equal(s1.configVersions[2].targetNetProfitPct, 0.5);

    const reloaded = new ScalpPaperStore({ stateFilePath: filePath });
    const s2 = reloaded.getState();
    assert.equal(s2.configVersions.length, 3);
    assert.equal(s2.liveModeLocked, true);
    assert.equal(s2.executionRejections.negativeExpectancy, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
