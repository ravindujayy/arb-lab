import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { MarketKlinesResponse, OhlcvCandle } from '../src/aiTypes.ts';
import type { RealisticScalpTradeRecord, ScalpConfig, ScalpInterval } from '../src/scalpTypes.ts';
import {
  assertPerpetualMarketData,
  fetchFuturesKlines,
  fetchFuturesFundingHistory,
  resolveFundingRate8hAtTime,
  type HistoricalFundingRate,
} from '../server/ai/futuresMarketData.ts';
import {
  computeColdStartExpectancyDiagnostic,
  evaluateNetExpectancy,
  runExecutionMatrix,
  runRealisticScalpBacktest,
  solveBreakEvenWinProb,
} from '../server/ai/adaptive/executionOptimizer.ts';
import { createDefaultMakerSimConfig } from '../server/ai/adaptive/makerExecutionSim.ts';
import {
  buildScalpIndicators,
  computeEstimatedFundingPeriods,
  computeRealisticMakerCostModel,
  computeScalpCostBreakdown,
  computeSignedFundingFraction,
  computeTradeFunding,
  createDefaultScalpConfig,
  evaluateScalpBar,
  runScalpBacktest,
  runScalpMatrix,
  solveRequiredGrossTpPct,
} from '../server/ai/adaptive/scalpEngine.ts';
import { ScalpPaperStore } from '../server/ai/adaptive/scalpStore.ts';

const FIVE_MIN_MS = 5 * 60_000;

function makeCandles(
  count: number,
  priceFn: (i: number) => { open: number; high: number; low: number; close: number; volume: number },
  startMs = Date.UTC(2026, 11, 20, 0, 0, 0)
): OhlcvCandle[] {
  const out: OhlcvCandle[] = [];
  for (let i = 0; i < count; i++) {
    const p = priceFn(i);
    const openTime = startMs + i * FIVE_MIN_MS;
    out.push({
      openTime,
      closeTime: openTime + FIVE_MIN_MS - 1,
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

function makeTrendingCandles(count = 220, volatility = 0.25): OhlcvCandle[] {
  return makeCandles(count, (i) => {
    const wave = Math.sin(i * 0.45) * 0.35;
    const base = 100 + i * 0.08 + wave;
    return {
      open: base - 0.08,
      high: base + volatility,
      low: base - volatility,
      close: base + (i % 2 === 0 ? 0.06 : -0.04),
      volume: 1500 + (i % 5) * 250,
    };
  });
}

function makeRealisticTestCandles(count = 320): OhlcvCandle[] {
  return makeCandles(count, (i) => {
    const wave = Math.sin(i * 0.35) * 0.55;
    const base = 100 + i * 0.12 + wave;
    const close = base + 0.08;
    // Healthy lower pullback wick for maker fills, modest upper wick to avoid artificial falseBreakout rejection
    return {
      open: base - 0.12,
      high: close + 0.12,
      low: base - 0.55,
      close,
      volume: 1600 + (i % 5) * 300,
    };
  });
}

function makeVolatileScalpCandles(count = 260): OhlcvCandle[] {
  return makeCandles(count, (i) => {
    // Alternates sharp swings to trigger entries, TPs, SLs, and re-entry pressure
    const trend = 100 + Math.floor(i / 25) * 0.4 + Math.sin(i * 0.6) * 0.9;
    const dir = i % 3 === 0 ? -0.35 : 0.35;
    const open = trend - dir * 0.3;
    const close = trend + dir * 0.3;
    return {
      open,
      high: Math.max(open, close) + 0.65,
      low: Math.min(open, close) - 0.65,
      close,
      volume: 2000 + (i % 4) * 500,
    };
  });
}

function makeShortTriggerCandles(count = 200): OhlcvCandle[] {
  return makeCandles(count, (i) => {
    const wave = Math.sin(i * 0.4) * 0.3;
    const base = 150 - i * 0.1 + wave;
    return {
      open: base + 0.08,
      high: base + 0.35,
      low: base - 0.35,
      close: base - (i % 2 === 0 ? 0.06 : -0.02),
      volume: 1800 + (i % 5) * 300,
    };
  });
}

function findEntryIndex(candles: OhlcvCandle[], entryTime: number): number {
  const idx = candles.findIndex((c) => c.openTime === entryTime);
  assert.ok(idx >= 0, `Could not find candle with openTime=${entryTime}`);
  return idx;
}

function findExitIndex(candles: OhlcvCandle[], exitTime: number, reason: string): number {
  const idx = candles.findIndex((c) => (reason === 'TIME_STOP' ? c.openTime === exitTime : c.closeTime === exitTime));
  assert.ok(idx >= 0, `Could not find exit candle for exitTime=${exitTime}, reason=${reason}`);
  return idx;
}

function makeActiveConfig(overrides: Partial<ScalpConfig> = {}): ScalpConfig {
  const base = createDefaultScalpConfig();
  return createDefaultScalpConfig({
    ...base,
    targetNetProfitPct: 0.25,
    stopLossRatio: 0.85,
    maxHoldBars: 12,
    costs: {
      ...base.costs,
      executionMode: 'maker_limit',
      makerFeeBps: 4,
      takerFeeBps: 10,
      spreadBps: 2,
      makerSlippageBps: 1.5,
      takerSlippageBps: 5,
      fundingRate8hBps: 1,
    },
    risk: {
      ...base.risk,
      cooldownBarsAfterLosses: 0,
      consecutiveLossesForCooldown: 99,
      maxTradesPerDay: 200,
      dailyProfitProtectionPct: 0,
      dailyLossLimitPct: 99,
      maxDrawdownPct: 99,
    },
    filters: {
      ...base.filters,
      minVolumeRatio: 0.2,
      maxIntrabarRangePct: 5,
      minAtrPct: 0.01,
      maxAtrPct: 5,
      maxCostToGrossRatio: 0.95,
      minRewardToRisk: 0.1,
      allowShort: true,
    },
    ...overrides,
  });
}

// 1. No overlapping historical trade intervals

test('funding history rejects gaps larger than the symbol-specific settlement interval', async () => {
  const start = Date.UTC(2026, 11, 20, 10, 0, 0);
  const end = Date.UTC(2026, 11, 20, 12, 0, 0);
  const oneHour = 60 * 60 * 1000;
  const result = await fetchFuturesFundingHistory('BTCUSDT', 'binance', {
    startTimeMs: start,
    endTimeMs: end,
    fetchJsonFn: async (url: string) => {
      if (url.includes('/fapi/v1/fundingInfo')) {
        return [{ symbol: 'BTCUSDT', fundingIntervalHours: 1 }];
      }
      if (url.includes('/fapi/v1/fundingRate')) {
        return [
          { fundingTime: start - oneHour, fundingRate: '0.0001' },
          { fundingTime: start + oneHour, fundingRate: '0.0001' },
          { fundingTime: end, fundingRate: '0.0001' },
        ];
      }
      throw new Error('fallback exchange intentionally unavailable in this test');
    },
  });
  assert.equal(result.status, 'PARTIAL');
  assert.match(result.note, /coverage could not be proven/i);
});

test('1. No overlapping historical trade intervals in both scalp and realistic backtests', () => {
  const candles = makeVolatileScalpCandles(260);
  const realCandles = makeRealisticTestCandles(320);
  const cfg = makeActiveConfig();
  const realCfg = makeActiveConfig({
    targetNetProfitPct: 0.65,
    stopLossRatio: 0.5,
    useAdaptiveTargets: false,
    costs: { ...makeActiveConfig().costs, makerFeeBps: 2, takerFeeBps: 5, spreadBps: 1, makerSlippageBps: 0.5, takerSlippageBps: 2 },
  });
  const makerCfg = createDefaultMakerSimConfig({
    queuePenetrationBps: 1,
    minFillVolumeRatio: 0.1,
    emergencyExitFeeBps: 5,
    emergencyExitSlippageBps: 2,
    adverseSelectionBaseBps: 1,
    adverseSelectionSpikeBps: 2,
  });

  const naive = runScalpBacktest({
    symbol: 'BTCUSDT',
    interval: '5m',
    source: 'binance',
    marketType: 'usd_m_perpetual',
    candles,
    config: cfg,
    startingBalanceUsd: 10_000,
  });
  const realistic = runRealisticScalpBacktest({
    symbol: 'BTCUSDT',
    interval: '5m',
    source: 'binance',
    marketType: 'usd_m_perpetual',
    candles: realCandles,
    config: realCfg,
    makerConfig: makerCfg,
    startingBalanceUsd: 10_000,
    requireHtfConfirm: false,
  });

  assert.ok(naive.trades.length >= 2, `Expected >= 2 naive trades, got ${naive.trades.length}`);
  for (let i = 1; i < naive.trades.length; i++) {
    assert.ok(
      naive.trades[i].entryTime >= naive.trades[i - 1].exitTime,
      `Overlap in runScalpBacktest between ${naive.trades[i - 1].id} (exit ${naive.trades[i - 1].exitTime}) and ${naive.trades[i].id} (entry ${naive.trades[i].entryTime})`
    );
  }

  assert.ok(realistic.trades.length >= 2, `Expected >= 2 realistic trades, got ${realistic.trades.length}`);
  for (let i = 1; i < realistic.trades.length; i++) {
    assert.ok(
      realistic.trades[i].entryTime >= realistic.trades[i - 1].exitTime,
      `Overlap in runRealisticScalpBacktest between ${realistic.trades[i - 1].id} and ${realistic.trades[i].id}`
    );
  }
});

// 2. No same-bar re-entry
test('2. No same-bar close -> re-entry in either backtester', () => {
  const candles = makeVolatileScalpCandles(260);
  const cfg = makeActiveConfig();
  const makerCfg = createDefaultMakerSimConfig({ queuePenetrationBps: 0.5, minFillVolumeRatio: 0.1 });

  const naive = runScalpBacktest({
    symbol: 'BTCUSDT',
    interval: '5m',
    source: 'binance',
    marketType: 'usd_m_perpetual',
    candles,
    config: cfg,
  });
  assert.ok(naive.trades.length >= 2, 'Expected multiple naive trades to test re-entry spacing');
  for (let i = 1; i < naive.trades.length; i++) {
    const prevExitIdx = findExitIndex(candles, naive.trades[i - 1].exitTime, naive.trades[i - 1].exitReason);
    const currEntryIdx = findEntryIndex(candles, naive.trades[i].entryTime);
    assert.ok(
      currEntryIdx > prevExitIdx,
      `Same-bar re-entry detected in runScalpBacktest: prevExitIdx=${prevExitIdx}, currEntryIdx=${currEntryIdx}`
    );
  }

  const realistic = runRealisticScalpBacktest({
    symbol: 'BTCUSDT',
    interval: '5m',
    source: 'binance',
    marketType: 'usd_m_perpetual',
    candles,
    config: cfg,
    makerConfig: makerCfg,
    requireHtfConfirm: false,
  });
  for (let i = 1; i < realistic.trades.length; i++) {
    const prevExitIdx = findExitIndex(candles, realistic.trades[i - 1].exitTime, realistic.trades[i - 1].exitReason);
    const currEntryIdx = findEntryIndex(candles, realistic.trades[i].entryTime);
    assert.ok(
      currEntryIdx > prevExitIdx,
      `Same-bar re-entry detected in runRealisticScalpBacktest: prevExitIdx=${prevExitIdx}, currEntryIdx=${currEntryIdx}`
    );
  }
});

// 3. Causal order timestamps and causal funding resolution
test('3. Causal timestamps and strictly causal funding rate resolution', () => {
  const rates: HistoricalFundingRate[] = [
    { fundingTime: 1_000, fundingRate: 0.0001, source: 'binance' },
    { fundingTime: 5_000, fundingRate: 0.0005, source: 'binance' },
    { fundingTime: 9_000, fundingRate: -0.0009, source: 'binance' },
  ];
  assert.equal(resolveFundingRate8hAtTime(rates, 999, 0.0002).isHistorical, false, 'Must not look ahead to future funding rate');
  assert.equal(resolveFundingRate8hAtTime(rates, 999, 0.0002).source, 'estimated_fallback');
  assert.equal(resolveFundingRate8hAtTime(rates, 1_000, 0.0002).rate8h, 0.0001);
  assert.equal(resolveFundingRate8hAtTime(rates, 4_999, 0.0002).rate8h, 0.0001);
  assert.equal(resolveFundingRate8hAtTime(rates, 5_000, 0.0002).rate8h, 0.0005);
  assert.equal(resolveFundingRate8hAtTime(rates, 20_000, 0.0002).rate8h, -0.0009);

  const candles = makeVolatileScalpCandles(240);
  const cfg = makeActiveConfig();
  const res = runScalpBacktest({
    symbol: 'BTCUSDT',
    interval: '5m',
    source: 'binance',
    marketType: 'usd_m_perpetual',
    candles,
    config: cfg,
  });
  assert.ok(res.trades.length >= 1);
  for (const t of res.trades) {
    assert.ok(t.entryTime <= t.exitTime, `entryTime ${t.entryTime} > exitTime ${t.exitTime}`);
  }
});

// 4. Exact gross P&L reconciliation
test('4. Exact gross P&L reconciliation from entryRawPrice, exitRawPrice, and quantity', () => {
  const candles = makeRealisticTestCandles(320);
  const cfg = makeActiveConfig({
    targetNetProfitPct: 0.65,
    stopLossRatio: 0.5,
    useAdaptiveTargets: false,
    costs: { ...makeActiveConfig().costs, makerFeeBps: 2, takerFeeBps: 5, spreadBps: 1, makerSlippageBps: 0.5, takerSlippageBps: 2 },
  });
  const makerCfg = createDefaultMakerSimConfig({
    queuePenetrationBps: 0.5,
    minFillVolumeRatio: 0.1,
    emergencyExitFeeBps: 5,
    emergencyExitSlippageBps: 2,
    adverseSelectionBaseBps: 1,
    adverseSelectionSpikeBps: 2,
  });

  for (const run of [
    runScalpBacktest({ symbol: 'BTCUSDT', interval: '5m', source: 'binance', marketType: 'usd_m_perpetual', candles, config: cfg }),
    runRealisticScalpBacktest({ symbol: 'BTCUSDT', interval: '5m', source: 'binance', marketType: 'usd_m_perpetual', candles, config: cfg, makerConfig: makerCfg, requireHtfConfirm: false }),
  ]) {
    assert.ok(run.trades.length >= 1);
    for (const t of run.trades) {
      assert.equal(typeof t.entryRawPrice, 'number');
      assert.equal(typeof t.exitRawPrice, 'number');
      const expectedGross =
        t.side === 'LONG'
          ? (t.exitRawPrice! - t.entryRawPrice!) * t.quantity
          : (t.entryRawPrice! - t.exitRawPrice!) * t.quantity;
      assert.ok(
        Math.abs(t.grossPnlUsd - expectedGross) < 1e-6,
        `Gross P&L mismatch on ${t.id}: got ${t.grossPnlUsd}, expected ${expectedGross}`
      );
    }
  }
});

// 5. Total-cost reconciliation including adverse selection
test('5. totalCostsUsd includes adverseSelectionUsd and reconciles gross - totalCosts === net', () => {
  const candles = makeRealisticTestCandles(320);
  const cfg = makeActiveConfig({
    targetNetProfitPct: 0.65,
    stopLossRatio: 0.5,
    useAdaptiveTargets: false,
    costs: { ...makeActiveConfig().costs, makerFeeBps: 2, takerFeeBps: 5, spreadBps: 1, makerSlippageBps: 0.5, takerSlippageBps: 2 },
  });
  const makerCfg = createDefaultMakerSimConfig({
    queuePenetrationBps: 0.5,
    minFillVolumeRatio: 0.1,
    emergencyExitFeeBps: 5,
    emergencyExitSlippageBps: 2,
    adverseSelectionBaseBps: 2.5,
    adverseSelectionSpikeBps: 4.0,
  });

  const bt = runRealisticScalpBacktest({
    symbol: 'BTCUSDT',
    interval: '5m',
    source: 'binance',
    marketType: 'usd_m_perpetual',
    candles,
    config: cfg,
    makerConfig: makerCfg,
    requireHtfConfirm: false,
  });
  assert.ok(bt.trades.length >= 1, 'Expected at least 1 realistic trade');
  assert.ok(bt.metrics.totalAdverseSelectionUsd > 0, 'Expected non-zero adverse selection cost');

  const expectedTotalCosts =
    bt.metrics.totalFeesUsd +
    bt.metrics.totalSpreadUsd +
    bt.metrics.totalSlippageUsd +
    bt.metrics.totalFundingUsd +
    bt.metrics.totalAdverseSelectionUsd;
  assert.ok(
    Math.abs(bt.metrics.totalCostsUsd - expectedTotalCosts) < 1e-6,
    `totalCostsUsd ${bt.metrics.totalCostsUsd} !== sum of cost components ${expectedTotalCosts}`
  );

  for (const t of bt.trades) {
    const adv = t.adverseSelectionUsd ?? 0;
    const tradeCosts = t.feesUsd + t.spreadUsd + t.slippageUsd + t.fundingUsd + adv;
    assert.ok(
      Math.abs(t.grossPnlUsd - tradeCosts - t.netPnlUsd) < 1e-6,
      `Per-trade reconciliation failed on ${t.id}: gross(${t.grossPnlUsd}) - costs(${tradeCosts}) !== net(${t.netPnlUsd})`
    );
    assert.ok(Math.abs((t.entryFeeUsd ?? 0) + (t.exitFeeUsd ?? 0) - t.feesUsd) < 1e-6);
  }

  const sumGross = bt.trades.reduce((a, t) => a + t.grossPnlUsd, 0);
  const sumNet = bt.trades.reduce((a, t) => a + t.netPnlUsd, 0);
  assert.ok(Math.abs(sumGross - bt.metrics.totalCostsUsd - sumNet) < 1e-4);
  assert.ok(Math.abs(bt.metrics.endingBalanceUsd - (10_000 + sumNet)) < 1e-4);
});

// 6. barsHeld and duration reconciliation across all exit types
test('6. barsHeld and holdMinutes reconcile across 1-bar TP/SL, multi-bar TP/SL, TIME_STOP, and END_OF_DATA', () => {
  const baseCandles = makeVolatileScalpCandles(240);
  const cfg = makeActiveConfig({ maxHoldBars: 6 });

  const bt = runScalpBacktest({
    symbol: 'BTCUSDT',
    interval: '5m',
    source: 'binance',
    marketType: 'usd_m_perpetual',
    candles: baseCandles,
    config: cfg,
  });
  assert.ok(bt.trades.length >= 2);

  for (const t of bt.trades) {
    const entryIdx = findEntryIndex(baseCandles, t.entryTime);
    const exitIdx = findExitIndex(baseCandles, t.exitTime, t.exitReason);
    const expectedBars =
      t.exitReason === 'TIME_STOP' ? Math.max(1, exitIdx - entryIdx) : Math.max(1, exitIdx - entryIdx + 1);
    assert.equal(t.barsHeld, expectedBars, `barsHeld mismatch on ${t.id} (${t.exitReason})`);
    assert.equal(t.holdMinutes, expectedBars * 5, `holdMinutes mismatch on ${t.id} (${t.exitReason})`);
  }

  // Explicitly trigger 1-bar TP and 1-bar SL by checking exact first trade entry index
  const probe = runScalpBacktest({
    symbol: 'BTCUSDT',
    interval: '5m',
    source: 'binance',
    marketType: 'usd_m_perpetual',
    candles: baseCandles,
    config: makeActiveConfig({ maxHoldBars: 50 }),
  });
  const first = probe.trades[0];
  assert.ok(first, 'Expected first trade in probe');
  const firstEntryIdx = findEntryIndex(baseCandles, first.entryTime);

  // 1-bar END_OF_DATA (opens and ends on entryBarIdx -> barsHeld === 1, holdMinutes === 5)
  const oneBarEodCandles = baseCandles.slice(0, firstEntryIdx + 1).map((c) => ({ ...c }));
  const eod1 = runScalpBacktest({
    symbol: 'BTCUSDT',
    interval: '5m',
    source: 'binance',
    marketType: 'usd_m_perpetual',
    candles: oneBarEodCandles,
    config: makeActiveConfig({ maxHoldBars: 50 }),
  });
  assert.equal(eod1.trades[0].exitReason, 'END_OF_DATA');
  assert.equal(eod1.trades[0].barsHeld, 1);
  assert.equal(eod1.trades[0].holdMinutes, 5);

  // Next-bar TP (opens bar i, exits bar i+1 -> inclusive barsHeld === 2, holdMinutes === 10)
  const twoBarTpCandles = baseCandles.slice(0, firstEntryIdx + 2).map((c) => ({ ...c }));
  twoBarTpCandles[firstEntryIdx + 1] = {
    ...twoBarTpCandles[firstEntryIdx + 1],
    open: first.entryRawPrice!,
    high: first.side === 'LONG' ? first.entryRawPrice! * 1.1 : first.entryRawPrice! * 1.0005,
    low: first.side === 'LONG' ? first.entryRawPrice! * 0.9995 : first.entryRawPrice! * 0.9,
    close: first.entryRawPrice!,
  };
  const tp2 = runScalpBacktest({
    symbol: 'BTCUSDT',
    interval: '5m',
    source: 'binance',
    marketType: 'usd_m_perpetual',
    candles: twoBarTpCandles,
    config: makeActiveConfig({ maxHoldBars: 50 }),
  });
  assert.equal(tp2.trades[0].exitReason, 'TAKE_PROFIT');
  assert.equal(tp2.trades[0].barsHeld, 2);
  assert.equal(tp2.trades[0].holdMinutes, 10);

  // Next-bar SL (opens bar i, exits bar i+1 -> inclusive barsHeld === 2, holdMinutes === 10)
  const twoBarSlCandles = baseCandles.slice(0, firstEntryIdx + 2).map((c) => ({ ...c }));
  twoBarSlCandles[firstEntryIdx + 1] = {
    ...twoBarSlCandles[firstEntryIdx + 1],
    open: first.entryRawPrice!,
    high: first.side === 'LONG' ? first.entryRawPrice! * 1.0005 : first.entryRawPrice! * 1.1,
    low: first.side === 'LONG' ? first.entryRawPrice! * 0.9 : first.entryRawPrice! * 0.9995,
    close: first.entryRawPrice!,
  };
  const sl2 = runScalpBacktest({
    symbol: 'BTCUSDT',
    interval: '5m',
    source: 'binance',
    marketType: 'usd_m_perpetual',
    candles: twoBarSlCandles,
    config: makeActiveConfig({ maxHoldBars: 50 }),
  });
  assert.equal(sl2.trades[0].exitReason, 'STOP_LOSS');
  assert.equal(sl2.trades[0].barsHeld, 2);
  assert.equal(sl2.trades[0].holdMinutes, 10);

  // Multi-bar TP (hold flat for 2 bars, hit TP on bar 3 -> barsHeld === 3)
  const flatPrice = first.entryRawPrice!;
  const multiTpCandles = baseCandles.slice(0, firstEntryIdx + 3).map((c) => ({ ...c }));
  for (let k = firstEntryIdx; k <= firstEntryIdx + 1; k++) {
    multiTpCandles[k] = { ...multiTpCandles[k], open: flatPrice, high: flatPrice * 1.0005, low: flatPrice * 0.9995, close: flatPrice };
  }
  multiTpCandles[firstEntryIdx + 2] = {
    ...multiTpCandles[firstEntryIdx + 2],
    open: flatPrice,
    high: first.side === 'LONG' ? flatPrice * 1.1 : flatPrice * 1.0005,
    low: first.side === 'LONG' ? flatPrice * 0.9995 : flatPrice * 0.9,
    close: flatPrice,
  };
  const tp3 = runScalpBacktest({
    symbol: 'BTCUSDT',
    interval: '5m',
    source: 'binance',
    marketType: 'usd_m_perpetual',
    candles: multiTpCandles,
    config: makeActiveConfig({ maxHoldBars: 50 }),
  });
  assert.equal(tp3.trades[0].exitReason, 'TAKE_PROFIT');
  assert.equal(tp3.trades[0].barsHeld, 3);
  assert.equal(tp3.trades[0].holdMinutes, 15);

  // Multi-bar SL (hold flat for 2 bars, hit SL on bar 3 -> barsHeld === 3)
  const multiSlCandles = multiTpCandles.map((c) => ({ ...c }));
  multiSlCandles[firstEntryIdx + 2] = {
    ...multiSlCandles[firstEntryIdx + 2],
    open: flatPrice,
    high: first.side === 'LONG' ? flatPrice * 1.0005 : flatPrice * 1.1,
    low: first.side === 'LONG' ? flatPrice * 0.9 : flatPrice * 0.9995,
    close: flatPrice,
  };
  const sl3 = runScalpBacktest({
    symbol: 'BTCUSDT',
    interval: '5m',
    source: 'binance',
    marketType: 'usd_m_perpetual',
    candles: multiSlCandles,
    config: makeActiveConfig({ maxHoldBars: 50 }),
  });
  assert.equal(sl3.trades[0].exitReason, 'STOP_LOSS');
  assert.equal(sl3.trades[0].barsHeld, 3);
  assert.equal(sl3.trades[0].holdMinutes, 15);

  // END_OF_DATA (hold flat for 3 bars ending at last bar -> barsHeld === 3)
  const eodCandles = multiTpCandles.slice(0, firstEntryIdx + 3).map((c) => ({ ...c }));
  eodCandles[firstEntryIdx + 2] = {
    ...eodCandles[firstEntryIdx + 2],
    open: flatPrice,
    high: flatPrice * 1.0005,
    low: flatPrice * 0.9995,
    close: flatPrice,
  };
  const eod = runScalpBacktest({
    symbol: 'BTCUSDT',
    interval: '5m',
    source: 'binance',
    marketType: 'usd_m_perpetual',
    candles: eodCandles,
    config: makeActiveConfig({ maxHoldBars: 50 }),
  });
  assert.equal(eod.trades[0].exitReason, 'END_OF_DATA');
  assert.equal(eod.trades[0].barsHeld, 3);
  assert.equal(eod.trades[0].holdMinutes, 15);
});

// 7. Correct TIME_STOP ordering (checked at bar.open BEFORE intrabar SL/TP)
test('7. TIME_STOP executes at bar.open strictly before intrabar SL/TP breaches', () => {
  const baseCandles = makeVolatileScalpCandles(240);
  const cfg = makeActiveConfig({ maxHoldBars: 3 });
  const probe = runScalpBacktest({
    symbol: 'BTCUSDT',
    interval: '5m',
    source: 'binance',
    marketType: 'usd_m_perpetual',
    candles: baseCandles,
    config: cfg,
  });
  const first = probe.trades[0];
  assert.ok(first, 'Expected first trade');
  const entryIdx = findEntryIndex(baseCandles, first.entryTime);
  const p = first.entryRawPrice!;
  const testCandles = baseCandles.slice(0, entryIdx + 4).map((c) => ({ ...c }));
  for (let k = entryIdx; k < entryIdx + 3; k++) {
    testCandles[k] = { ...testCandles[k], open: p, high: p * 1.0004, low: p * 0.9996, close: p };
  }
  // On bar entryIdx + maxHoldBars (3), violently breach BOTH SL and TP intrabar
  const tsBar = testCandles[entryIdx + 3];
  testCandles[entryIdx + 3] = {
    ...tsBar,
    open: p * 1.0001,
    high: p * 1.2,
    low: p * 0.8,
    close: p * 0.9,
  };

  const naive = runScalpBacktest({
    symbol: 'BTCUSDT',
    interval: '5m',
    source: 'binance',
    marketType: 'usd_m_perpetual',
    candles: testCandles,
    config: cfg,
  });
  assert.equal(naive.trades[0].exitReason, 'TIME_STOP');
  assert.equal(naive.trades[0].exitTime, tsBar.openTime);
  assert.ok(Math.abs(naive.trades[0].exitRawPrice! - p * 1.0001) < 1e-9);
  assert.equal(naive.trades[0].barsHeld, 3);
  assert.equal(naive.trades[0].holdMinutes, 15);
  assert.equal(naive.trades[0].exitWasMaker, false);
});

// 8. Correct END_OF_DATA and emergency exit taker fees (C2)
test('8. END_OF_DATA, STOP_LOSS, and TIME_STOP charge taker fees & slippage in maker_limit mode', () => {
  const baseCandles = makeVolatileScalpCandles(240);
  const cfg = makeActiveConfig({
    maxHoldBars: 50,
    costs: {
      ...makeActiveConfig().costs,
      executionMode: 'maker_limit',
      makerFeeBps: 4,
      takerFeeBps: 10,
      spreadBps: 2,
      makerSlippageBps: 1,
      takerSlippageBps: 5,
    },
  });
  const probe = runScalpBacktest({
    symbol: 'BTCUSDT',
    interval: '5m',
    source: 'binance',
    marketType: 'usd_m_perpetual',
    candles: baseCandles,
    config: cfg,
  });
  const first = probe.trades[0];
  const entryIdx = findEntryIndex(baseCandles, first.entryTime);
  const p = first.entryRawPrice!;
  const eodCandles = baseCandles.slice(0, entryIdx + 2).map((c) => ({ ...c }));
  for (let k = entryIdx; k <= entryIdx + 1; k++) {
    eodCandles[k] = { ...eodCandles[k], open: p, high: p * 1.0003, low: p * 0.9997, close: p };
  }
  const eodRun = runScalpBacktest({
    symbol: 'BTCUSDT',
    interval: '5m',
    source: 'binance',
    marketType: 'usd_m_perpetual',
    candles: eodCandles,
    config: cfg,
  });
  assert.equal(eodRun.executionModel, 'naive_touch_baseline');
  const t = eodRun.trades[0];
  assert.equal(t.exitReason, 'END_OF_DATA');
  assert.equal(t.executionModel, 'naive_touch_baseline');
  assert.equal(t.exitWasMaker, false);
  const expectedExitFeeRate = cfg.costs.takerFeeBps / 10_000;
  const actualExitFeeRate = (t.exitFeeUsd ?? 0) / (t.quantity * t.exitPrice);
  assert.ok(
    Math.abs(actualExitFeeRate - expectedExitFeeRate) < 1e-6,
    `Expected END_OF_DATA taker fee rate ${expectedExitFeeRate}, got ${actualExitFeeRate}`
  );
  assert.ok(t.slippageUsd > 0, 'END_OF_DATA must include taker slippage');
  assert.ok(t.spreadUsd > 0, 'END_OF_DATA must include spread crossing');
});

// 9. SHORT & LONG funding sign consistency (C8)
test('9. Symmetric perpetual funding signs for LONG/SHORT and positive/negative rates', () => {
  // Positive rate: LONG pays (+), SHORT receives (-)
  assert.ok(computeSignedFundingFraction(0.0003, 1, 'LONG') > 0);
  assert.ok(computeSignedFundingFraction(0.0003, 1, 'SHORT') < 0);
  assert.equal(
    computeSignedFundingFraction(0.0003, 2, 'LONG'),
    -computeSignedFundingFraction(0.0003, 2, 'SHORT')
  );

  // Negative rate: LONG receives (-), SHORT pays (+)
  assert.ok(computeSignedFundingFraction(-0.0003, 1, 'LONG') < 0);
  assert.ok(computeSignedFundingFraction(-0.0003, 1, 'SHORT') > 0);
  assert.equal(
    computeSignedFundingFraction(-0.0003, 2, 'LONG'),
    -computeSignedFundingFraction(-0.0003, 2, 'SHORT')
  );

  // Verify computeScalpCostBreakdown matches sign rule
  const posCfg = makeActiveConfig({
    costs: { ...makeActiveConfig().costs, fundingRate8hBps: 10 },
  });
  const negCfg = makeActiveConfig({
    costs: { ...makeActiveConfig().costs, fundingRate8hBps: -10 },
  });
  assert.ok(computeScalpCostBreakdown(posCfg, '5m', 'LONG').fundingPct > 0);
  assert.ok(computeScalpCostBreakdown(posCfg, '5m', 'SHORT').fundingPct < 0);
  assert.ok(computeScalpCostBreakdown(negCfg, '5m', 'LONG').fundingPct < 0);
  assert.ok(computeScalpCostBreakdown(negCfg, '5m', 'SHORT').fundingPct > 0);

  // Verify evaluateNetExpectancy matches sign rule (no Math.max(0, ...) clamp!)
  const makerCfg = createDefaultMakerSimConfig();
  const baseCand = {
    style: 'ema_pullback' as const,
    confidence: 0.65,
    rationale: 'funding sign test',
    targetGrossPct: 0.6,
    stopGrossPct: 0.4,
    expectedNetPct: 0.3,
    rewardToRiskNet: 1.2,
  };
  assert.ok(
    evaluateNetExpectancy({ candidate: { ...baseCand, side: 'LONG' }, interval: '5m', cfg: posCfg, makerCfg, pastTrades: [] }).fundingPct > 0
  );
  assert.ok(
    evaluateNetExpectancy({ candidate: { ...baseCand, side: 'SHORT' }, interval: '5m', cfg: posCfg, makerCfg, pastTrades: [] }).fundingPct < 0
  );
  assert.ok(
    evaluateNetExpectancy({ candidate: { ...baseCand, side: 'LONG' }, interval: '5m', cfg: negCfg, makerCfg, pastTrades: [] }).fundingPct < 0
  );
  assert.ok(
    evaluateNetExpectancy({ candidate: { ...baseCand, side: 'SHORT' }, interval: '5m', cfg: negCfg, makerCfg, pastTrades: [] }).fundingPct > 0
  );

  // Verify SHORT trade in runScalpBacktest receives positive funding and pays negative funding
  const shortCandles = makeShortTriggerCandles(200);
  const baseline = runScalpBacktest({
    symbol: 'BTCUSDT',
    interval: '5m',
    source: 'binance',
    marketType: 'usd_m_perpetual',
    candles: shortCandles,
    config: makeActiveConfig(),
  });
  const baselineShortTrade = baseline.trades.find((t) => t.side === 'SHORT');
  assert.ok(baselineShortTrade, 'Expected a baseline SHORT trade to anchor the funding timestamp');
  // Put the synthetic settlement strictly inside the trade interval; a rate before entry must not apply.
  const settlementTime = baselineShortTrade.entryTime + 1;
  const posFundHist: HistoricalFundingRate[] = [{ fundingTime: settlementTime, fundingRate: 0.001, source: 'binance' }];
  const negFundHist: HistoricalFundingRate[] = [{ fundingTime: settlementTime, fundingRate: -0.001, source: 'binance' }];
  const runPos = runScalpBacktest({
    symbol: 'BTCUSDT',
    interval: '5m',
    source: 'binance',
    marketType: 'usd_m_perpetual',
    candles: shortCandles,
    config: makeActiveConfig(),
    fundingHistory: posFundHist,
  });
  const runNeg = runScalpBacktest({
    symbol: 'BTCUSDT',
    interval: '5m',
    source: 'binance',
    marketType: 'usd_m_perpetual',
    candles: shortCandles,
    config: makeActiveConfig(),
    fundingHistory: negFundHist,
  });
  const shortPosTrade = runPos.trades.find((t) => t.side === 'SHORT');
  const shortNegTrade = runNeg.trades.find((t) => t.side === 'SHORT');
  assert.ok(shortPosTrade && shortNegTrade, 'Expected SHORT trades to verify funding sign');
  assert.ok(shortPosTrade.fundingUsd < 0, `SHORT must receive positive funding, got ${shortPosTrade.fundingUsd}`);
  assert.ok(shortNegTrade.fundingUsd > 0, `SHORT must pay negative funding, got ${shortNegTrade.fundingUsd}`);
  assert.equal(shortPosTrade.fundingSource, 'historical');
});

// 9b. Historical funding is charged only at actual settlement timestamps crossed.
test('Historical trade funding counts zero, one, or multiple settlements and discloses fallback', () => {
  const rates: HistoricalFundingRate[] = [
    { fundingTime: 8_000, fundingRate: 0.0001, source: 'binance' },
    { fundingTime: 16_000, fundingRate: 0.0002, source: 'binance' },
    { fundingTime: 24_000, fundingRate: -0.0003, source: 'binance' },
  ];
  const base = {
    notionalUsd: 1_000,
    side: 'LONG' as const,
    fundingHistory: rates,
    fundingHistoryStatus: 'AVAILABLE' as const,
    fallbackRate8h: 0.0005,
    fallbackPeriods: 0.5,
  };
  const zero = computeTradeFunding({ ...base, entryTime: 1_000, exitTime: 7_999 });
  assert.equal(zero.fundingUsd, 0, 'No crossed settlement means no historical funding charge');
  assert.equal(zero.source, 'historical');

  const one = computeTradeFunding({ ...base, entryTime: 7_000, exitTime: 9_000 });
  assert.ok(Math.abs(one.fundingUsd - 0.1) < 1e-12, 'One 1 bp settlement on $1,000 is $0.10');

  const multiple = computeTradeFunding({ ...base, entryTime: 7_000, exitTime: 25_000 });
  assert.ok(Math.abs(multiple.fundingUsd - 0) < 1e-12, '1 bp + 2 bp - 3 bp net to zero');
  const short = computeTradeFunding({ ...base, side: 'SHORT', entryTime: 7_000, exitTime: 9_000 });
  assert.ok(Math.abs(short.fundingUsd + 0.1) < 1e-12, 'SHORT receives the positive-rate settlement');

  const fallback = computeTradeFunding({
    ...base,
    fundingHistoryStatus: 'PARTIAL',
    entryTime: 1_000,
    exitTime: 7_999,
  });
  assert.ok(Math.abs(fallback.fundingUsd - 0.25) < 1e-12, 'Partial history uses the explicit prorated fallback');
  assert.equal(fallback.source, 'estimated_fallback');
});

// 10. Exact TP net-target accuracy (C7)
test('10. solveRequiredGrossTpPct achieves exact target net return with zero premature rounding', () => {
  const cases: Array<{ side: 'LONG' | 'SHORT'; fee: number; slip: number; spread: number; fundBps: number; targetPct: number }> = [
    { side: 'LONG', fee: 4, slip: 1.5, spread: 2, fundBps: 1, targetPct: 0.25 },
    { side: 'SHORT', fee: 4, slip: 1.5, spread: 2, fundBps: 1, targetPct: 0.25 },
    { side: 'LONG', fee: 10, slip: 5, spread: 2, fundBps: -3, targetPct: 0.4 },
    { side: 'SHORT', fee: 10, slip: 5, spread: 2, fundBps: -3, targetPct: 0.4 },
  ];

  for (const c of cases) {
    const entryFeeRate = c.fee / 10_000;
    const exitFeeRate = c.fee / 10_000;
    const entryImpact = (c.slip + c.spread / 2) / 10_000;
    const exitImpact = (c.slip + c.spread / 2) / 10_000;
    const fundingFraction = computeSignedFundingFraction(c.fundBps / 10_000, 0.25, c.side);

    const grossPct = solveRequiredGrossTpPct({
      targetNetPct: c.targetPct,
      side: c.side,
      entryFeeRate,
      exitFeeRate,
      entryImpactRate: entryImpact,
      exitImpactRate: exitImpact,
      fundingFraction,
    });
    const x = grossPct / 100;
    // Simulate exact trade P&L on $1000 notional at raw price 100
    const rawEntry = 100;
    const rawExit = c.side === 'LONG' ? rawEntry * (1 + x) : rawEntry * (1 - x);
    const entryPrice = c.side === 'LONG' ? rawEntry * (1 + entryImpact) : rawEntry * (1 - entryImpact);
    const exitPrice = c.side === 'LONG' ? rawExit * (1 - exitImpact) : rawExit * (1 + exitImpact);
    const notional = 1000;
    const qty = notional / entryPrice;
    const entryFee = notional * entryFeeRate;
    const exitFee = qty * exitPrice * exitFeeRate;
    const funding = notional * fundingFraction;
    const net =
      (c.side === 'LONG' ? (exitPrice - entryPrice) * qty : (entryPrice - exitPrice) * qty) -
      entryFee -
      exitFee -
      funding;
    const realizedNetPct = (net / notional) * 100;
    assert.ok(
      Math.abs(realizedNetPct - c.targetPct) < 1e-5,
      `TP accuracy error for ${JSON.stringify(c)}: realized ${realizedNetPct}% vs target ${c.targetPct}%`
    );
  }
});

// 11. Partial fill remainder handling (C10)
test('11. Partial maker fills explicitly cancel and record unfilled remainder metrics', () => {
  const candles = makeRealisticTestCandles(320);
  const cfg = makeActiveConfig({
    targetNetProfitPct: 0.65,
    stopLossRatio: 0.5,
    useAdaptiveTargets: false,
    costs: { ...makeActiveConfig().costs, makerFeeBps: 2, takerFeeBps: 5, spreadBps: 1, makerSlippageBps: 0.5, takerSlippageBps: 2 },
  });
  const makerCfg = createDefaultMakerSimConfig({
    queuePenetrationBps: 90,
    minFillVolumeRatio: 0.1,
    partialFillMinPct: 0.35,
    orderTtlBars: 8,
    emergencyExitFeeBps: 5,
    emergencyExitSlippageBps: 2,
    adverseSelectionBaseBps: 1,
    adverseSelectionSpikeBps: 2,
  });

  const bt = runRealisticScalpBacktest({
    symbol: 'BTCUSDT',
    interval: '5m',
    source: 'binance',
    marketType: 'usd_m_perpetual',
    candles,
    config: cfg,
    makerConfig: makerCfg,
    requireHtfConfirm: false,
  });

  assert.ok(bt.metrics.executionStats.partialFills >= 1, `Expected at least 1 partial fill, got stats=${JSON.stringify(bt.metrics.executionStats)}`);
  assert.ok(
    (bt.metrics.executionStats.partialRemaindersCancelled ?? 0) >= 1,
    'Expected partialRemaindersCancelled >= 1'
  );
  assert.ok(
    (bt.metrics.executionStats.totalRemainderCancelledUsd ?? 0) > 0,
    'Expected totalRemainderCancelledUsd > 0'
  );

  const partialTrade = bt.trades.find((t) => (t.remainingNotionalUsd ?? 0) > 0);
  assert.ok(partialTrade, 'Expected a trade with remainingNotionalUsd > 0');
  assert.ok((partialTrade.requestedNotionalUsd ?? 0) > partialTrade.notionalUsd);
  assert.ok(
    typeof partialTrade.remainderCancelledReason === 'string' &&
      partialTrade.remainderCancelledReason.length > 0
  );
  assert.ok(
    Math.abs(
      (partialTrade.requestedNotionalUsd ?? 0) -
        partialTrade.notionalUsd -
        (partialTrade.remainingNotionalUsd ?? 0)
    ) < 1e-4
  );
});

// 12. Spot data cannot enter a futures backtest (C3)
test('12. Spot data is rejected across futures guards, backtesters, and matrices; adapter never falls back to Spot', async () => {
  const candles = makeTrendingCandles(300);
  const cfg = makeActiveConfig();

  assert.throws(() => assertPerpetualMarketData('spot', 'unit-test'), /Market-type integrity violation/);
  assert.throws(() => assertPerpetualMarketData(undefined, 'unit-test'), /Market-type integrity violation/);

  assert.throws(
    () =>
      runScalpBacktest({
        symbol: 'BTCUSDT',
        interval: '5m',
        source: 'binance',
        marketType: 'spot',
        candles,
        config: cfg,
      }),
    /Market-type integrity violation/
  );

  assert.throws(
    () =>
      runRealisticScalpBacktest({
        symbol: 'BTCUSDT',
        interval: '5m',
        source: 'binance',
        marketType: 'spot',
        candles,
        config: cfg,
        makerConfig: createDefaultMakerSimConfig(),
      }),
    /Market-type integrity violation/
  );

  const spotMock = async (): Promise<MarketKlinesResponse> => ({
    source: 'binance',
    marketType: 'spot',
    symbol: 'BTCUSDT',
    interval: '5m',
    candles,
    fetchedAt: Date.now(),
    cached: false,
    lastPrice: candles[candles.length - 1].close,
    changePct: 0,
    validation: {
      totalCandles: candles.length,
      closedCandles: candles.length,
      gapCount: 0,
      missingIntervals: 0,
      duplicateCount: 0,
      invalidCandleCount: 0,
      firstTimestamp: candles[0].openTime,
      lastTimestamp: candles[candles.length - 1].closeTime,
      ageMs: 0,
      isStale: false,
      expectedIntervalMs: FIVE_MIN_MS,
      warnings: [],
    },
  });

  await assert.rejects(
    () =>
      runScalpMatrix({
        symbols: ['BTCUSDT'],
        intervals: ['5m' as ScalpInterval],
        config: cfg,
        fetchKlinesFn: spotMock,
      }),
    /Market-type integrity violation/
  );

  await assert.rejects(
    () =>
      runExecutionMatrix({
        symbols: ['BTCUSDT'],
        intervals: ['5m' as ScalpInterval],
        baseConfig: cfg,
        fetchKlinesFn: spotMock,
      }),
    /Market-type integrity violation/
  );

  // Ensure fetchFuturesKlines never hits Spot endpoints and throws when futures feeds fail
  const calledUrls: string[] = [];
  await assert.rejects(
    () =>
      fetchFuturesKlines('BTCUSDT', '5m', 100, {
        forceRefresh: true,
        fetchJsonFn: async (url: string) => {
          calledUrls.push(url);
          throw new Error('simulated futures outage');
        },
      }),
    /futures/i
  );
  assert.ok(calledUrls.length >= 1);
  for (const u of calledUrls) {
    assert.ok(
      !u.includes('api.binance.com/api/v3/'),
      `Futures adapter must NEVER fall back to Spot URL: ${u}`
    );
  }
});

// 13. Missing historical funding is explicitly disclosed
test('13. Missing historical funding is explicitly disclosed with UNAVAILABLE status and estimated_fallback', async () => {
  const rawBinanceRows = makeTrendingCandles(80).map((c) => [
    c.openTime,
    String(c.open),
    String(c.high),
    String(c.low),
    String(c.close),
    String(c.volume),
    c.closeTime,
  ]);
  const res = await fetchFuturesKlines('BTCUSDT', '5m', 80, {
    forceRefresh: true,
    fetchJsonFn: async (url: string) => {
      if (url.includes('fapi/v1/klines')) return rawBinanceRows;
      throw new Error('funding history endpoint unavailable');
    },
  });
  assert.equal(res.marketType, 'usd_m_perpetual');
  assert.equal(res.fundingHistoryStatus, 'UNAVAILABLE');
  assert.match(res.fundingHistoryNote, /unavailable|fallback/i);
  assert.equal(res.fundingHistory.length, 0);

  const bt = runScalpBacktest({
    symbol: 'BTCUSDT',
    interval: '5m',
    source: res.source,
    marketType: res.marketType,
    candles: makeVolatileScalpCandles(240),
    config: makeActiveConfig(),
    fundingHistory: [],
  });
  assert.equal(bt.fundingHistoryStatus, 'UNAVAILABLE');
  assert.match(bt.fundingHistoryNote ?? '', /unavailable|fallback/i);
  assert.ok(bt.trades.length >= 1);
  assert.equal(bt.trades[0].fundingSource, 'estimated_fallback');
});

// 14. liveModeLocked remains true even if persisted state is tampered with
test('14. ScalpPaperStore forces liveModeLocked = true even when disk state attempts to unlock it', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'arblab-lock-'));
  const filePath = path.join(tmpDir, 'scalp-paper-state.json');
  try {
    fs.writeFileSync(
      filePath,
      JSON.stringify({
        startingCapitalUsd: 10_000,
        liveModeLocked: false,
        runtime: {
          autoEnabled: false,
          emergencyPaused: false,
          liveModeLocked: false,
          symbols: ['BTCUSDT'],
          interval: '5m',
        },
      }),
      'utf8'
    );
    const store = new ScalpPaperStore({ stateFilePath: filePath });
    const state = store.getState();
    assert.equal(state.liveModeLocked, true);
    assert.equal(state.runtime.liveModeLocked, true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// 15. LONG/SHORT side-aware cost gates under positive funding
test('15. evaluateScalpBar applies side-aware cost gates under positive funding (LONG blocked, SHORT eligible)', () => {
  const candles = makeShortTriggerCandles(220);
  const cfgBase = makeActiveConfig({
    targetNetProfitPct: 0.25,
    maxHoldBars: 96,
    useAdaptiveTargets: false,
    costs: { ...makeActiveConfig().costs, fundingRate8hBps: 50 },
    filters: { ...makeActiveConfig().filters, maxCostToGrossRatio: 0.5, minRewardToRisk: 0.1, allowShort: true },
  });
  const ind = buildScalpIndicators(candles, cfgBase.filters.vwapWindow);
  const longCost = computeScalpCostBreakdown(cfgBase, '5m', 'LONG');
  const shortCost = computeScalpCostBreakdown(cfgBase, '5m', 'SHORT');
  assert.ok(longCost.costToGrossRatio > cfgBase.filters.maxCostToGrossRatio, 'Expected LONG to exceed cost ratio cap under high positive funding');
  assert.ok(shortCost.costToGrossRatio < cfgBase.filters.maxCostToGrossRatio, 'Expected SHORT to pass cost ratio cap under high positive funding');

  let foundShortCand = false;
  for (let idx = 60; idx < candles.length; idx++) {
    const res = evaluateScalpBar({ candles, ind, idx, interval: '5m', cfg: cfgBase });
    assert.ok(res.diagnostics.sideCosts.long.fundingPct > 0);
    assert.ok(res.diagnostics.sideCosts.short.fundingPct < 0);
    assert.equal(res.diagnostics.preFilterFlags.costGateLong !== null, true);
    assert.equal(res.diagnostics.preFilterFlags.costGateShort, null);
    assert.equal(res.diagnostics.preFilterFlags.costGateBothSides, false);
    if (res.candidate) {
      assert.equal(res.candidate.side, 'SHORT');
      assert.equal(res.costBreakdown.side, 'SHORT');
      foundShortCand = true;
    }
  }
  assert.ok(foundShortCand, 'Expected at least one SHORT candidate to pass side-aware cost gate under positive funding');
});

// 16. LONG/SHORT side-aware cost gates under negative funding
test('16. evaluateScalpBar applies side-aware cost gates under negative funding (SHORT blocked, LONG eligible)', () => {
  const candles = makeTrendingCandles(220, 0.35);
  const cfgBase = makeActiveConfig({
    targetNetProfitPct: 0.25,
    maxHoldBars: 96,
    useAdaptiveTargets: false,
    costs: { ...makeActiveConfig().costs, fundingRate8hBps: -50 },
    filters: { ...makeActiveConfig().filters, maxCostToGrossRatio: 0.5, minRewardToRisk: 0.1, allowShort: true },
  });
  const ind = buildScalpIndicators(candles, cfgBase.filters.vwapWindow);
  const longCost = computeScalpCostBreakdown(cfgBase, '5m', 'LONG');
  const shortCost = computeScalpCostBreakdown(cfgBase, '5m', 'SHORT');
  assert.ok(longCost.costToGrossRatio < cfgBase.filters.maxCostToGrossRatio, 'Expected LONG to pass cost ratio cap under high negative funding');
  assert.ok(shortCost.costToGrossRatio > cfgBase.filters.maxCostToGrossRatio, 'Expected SHORT to exceed cost ratio cap under high negative funding');

  let foundLongCand = false;
  for (let idx = 60; idx < candles.length; idx++) {
    const res = evaluateScalpBar({ candles, ind, idx, interval: '5m', cfg: cfgBase });
    assert.ok(res.diagnostics.sideCosts.long.fundingPct < 0);
    assert.ok(res.diagnostics.sideCosts.short.fundingPct > 0);
    assert.equal(res.diagnostics.preFilterFlags.costGateLong, null);
    assert.equal(res.diagnostics.preFilterFlags.costGateShort !== null, true);
    assert.equal(res.diagnostics.preFilterFlags.costGateBothSides, false);
    if (res.candidate) {
      assert.equal(res.candidate.side, 'LONG');
      assert.equal(res.costBreakdown.side, 'LONG');
      foundLongCand = true;
    }
  }
  assert.ok(foundLongCand, 'Expected at least one LONG candidate to pass side-aware cost gate under negative funding');
});

// 17. Cost helper reconciliation between TP solver and realistic maker TP accounting
test('17. solveRequiredGrossTpPct with realistic maker TP assumptions reconciles with exact TP net return', () => {
  const cfg = createDefaultScalpConfig({ targetNetProfitPct: 0.25 });
  const makerCfg = createDefaultMakerSimConfig();
  const periods = computeEstimatedFundingPeriods('5m', cfg.maxHoldBars);

  for (const side of ['LONG', 'SHORT'] as const) {
    const feeRate = cfg.costs.makerFeeBps / 10_000;
    const advRate = makerCfg.adverseSelectionBaseBps / 10_000;
    const fundFrac = computeSignedFundingFraction(cfg.costs.fundingRate8hBps / 10_000, periods, side);

    const tpGrossPct = solveRequiredGrossTpPct({
      targetNetPct: cfg.targetNetProfitPct,
      side,
      entryFeeRate: feeRate,
      exitFeeRate: feeRate,
      entryImpactRate: 0,
      exitImpactRate: 0,
      fundingFraction: fundFrac,
      adverseSelectionFraction: advRate,
    });
    const x = tpGrossPct / 100;
    const notional = 2500;
    const entryPrice = 100;
    const qty = notional / entryPrice;
    const tpExitPrice = side === 'LONG' ? entryPrice * (1 + x) : entryPrice * (1 - x);
    const gross = side === 'LONG' ? (tpExitPrice - entryPrice) * qty : (entryPrice - tpExitPrice) * qty;
    const entryFee = notional * feeRate;
    const exitFee = qty * tpExitPrice * feeRate;
    const advUsd = notional * advRate;
    const fundUsd = notional * fundFrac;
    const net = gross - entryFee - exitFee - advUsd - fundUsd;
    const realizedNetPct = (net / notional) * 100;
    assert.ok(
      Math.abs(realizedNetPct - cfg.targetNetProfitPct) < 1e-6,
      `Realistic TP solver mismatch for ${side}: got ${realizedNetPct}%, expected ${cfg.targetNetProfitPct}%`
    );
  }
});

// 18 & 19. Blended expected cost reconciliation & unblended emergency exit costs (no double-counting/damping)
test('18-19. Realistic cost model separates optimistic TP, unblended SL taker, and blended RT with zero double-counting', () => {
  const cfg = createDefaultScalpConfig({ targetNetProfitPct: 0.25, stopLossRatio: 0.85 });
  const makerCfg = createDefaultMakerSimConfig();
  const winProb = 0.55;
  const lossProb = 1 - winProb;

  for (const side of ['LONG', 'SHORT'] as const) {
    const model = computeRealisticMakerCostModel({
      cfg,
      makerCfg,
      interval: '5m',
      side,
      winProb,
      marketType: 'usd_m_perpetual',
    });
    // Maker TP must have zero spread/slippage
    assert.equal(model.makerTpExit.spreadPct, 0);
    assert.equal(model.makerTpExit.slippagePct, 0);
    // Emergency taker exit must have FULL unblended half-spread and slippage
    assert.ok(Math.abs(model.emergencyTakerExit.halfSpreadPct - cfg.costs.spreadBps / 200) < 1e-12);
    assert.ok(Math.abs(model.emergencyTakerExit.slippagePct - makerCfg.emergencyExitSlippageBps / 100) < 1e-12);
    // Exact probability-weighted reconciliation
    const weightedTotal =
      winProb * model.makerTpExit.totalCostPct + lossProb * model.emergencyTakerExit.totalCostPct;
    assert.ok(
      Math.abs(model.blendedRoundTrip.totalExpectedCostPct - weightedTotal) < 1e-12,
      `Blended cost mismatch for ${side}: ${model.blendedRoundTrip.totalExpectedCostPct} vs ${weightedTotal}`
    );
    // Optimistic TP cost must be strictly lower than blended RT cost
    assert.ok(model.makerTpExit.totalCostPct < model.blendedRoundTrip.totalExpectedCostPct);
    assert.ok(model.blendedRoundTrip.totalExpectedCostPct < model.emergencyTakerExit.totalCostPct);
    // Verify evaluateNetExpectancy reconciles exactly with E[Net] = p*netWin - (1-p)*netLoss
    const cand = {
      style: 'ema_pullback' as const,
      side,
      confidence: 0.65,
      rationale: 'reconcile',
      targetGrossPct: 0.75,
      stopGrossPct: 0.5,
      expectedNetPct: 0.4,
      rewardToRiskNet: 1.0,
    };
    const est = evaluateNetExpectancy({ candidate: cand, interval: '5m', cfg, makerCfg, pastTrades: [] });
    assert.ok(est.costModel);
    const p = est.costModel.blendedRoundTrip.winProbUsed;
    const netWin = cand.targetGrossPct - est.costModel.makerTpExit.totalCostPct;
    const netLoss = cand.stopGrossPct + est.costModel.emergencyTakerExit.totalCostPct;
    const expectedNet = p * netWin - (1 - p) * netLoss;
    assert.ok(
      Math.abs(est.expectedNetPnlPct - expectedNet) < 1e-3,
      `Expectancy mismatch for ${side}: ${est.expectedNetPnlPct} vs ${expectedNet}`
    );
    assert.ok(
      Math.abs(est.rewardToRiskNet - netWin / netLoss) < 1e-2,
      `Reward-to-risk must use unblended TP/SL costs: ${est.rewardToRiskNet} vs ${netWin / netLoss}`
    );
  }
});

// 20 & 21. Exclusive rejection counts sum to evaluatedBars; overlapping counts marked non-exclusive
test('20-21. Exclusive rejection counts reconcile exactly to evaluatedBars and overlapping counts are flagged non-exclusive', () => {
  const candles = makeVolatileScalpCandles(260);
  const cfg = createDefaultScalpConfig({ targetNetProfitPct: 0.25, stopLossRatio: 0.85 });
  const makerCfg = createDefaultMakerSimConfig();

  const naive = runScalpBacktest({
    symbol: 'BTCUSDT',
    interval: '5m',
    source: 'binance',
    marketType: 'usd_m_perpetual',
    candles,
    config: cfg,
  });
  assert.ok(naive.rejectionDiagnostics);
  assert.equal(naive.rejectionDiagnostics.exclusiveSum, naive.rejectionDiagnostics.evaluatedBars);

  const real = runRealisticScalpBacktest({
    symbol: 'BTCUSDT',
    interval: '5m',
    source: 'binance',
    marketType: 'usd_m_perpetual',
    candles,
    config: cfg,
    makerConfig: makerCfg,
  });
  const diag = real.metrics.rejectionDiagnostics;
  assert.ok(diag);
  assert.equal(diag.exclusiveSum, diag.evaluatedBars);
  assert.equal(diag.overlappingIsMutuallyExclusive, false);
  const sumManual = Object.values(diag.exclusive).reduce((a, v) => a + v, 0);
  assert.equal(sumManual, diag.evaluatedBars);
  assert.ok(Array.isArray(diag.rejectionDetails));
});

// 22 & 23. Cold-start diagnostic exposes exact unreachable state without changing gate decisions
test('22-23. Cold-start expectancy diagnostic reports unreachable positive expectancy accurately without altering decisions', () => {
  const cfg = createDefaultScalpConfig({
    targetNetProfitPct: 0.25,
    stopLossRatio: 0.85,
    useAdaptiveTargets: true,
    costs: {
      executionMode: 'maker_limit',
      makerFeeBps: 4,
      takerFeeBps: 10,
      spreadBps: 2,
      makerSlippageBps: 1.5,
      takerSlippageBps: 5,
      fundingRate8hBps: 1,
    },
  });
  const makerCfg = createDefaultMakerSimConfig();
  const longCost = computeScalpCostBreakdown(cfg, '5m', 'LONG');
  const maxTp = longCost.requiredGrossTpPct * 1.45;
  const cand = {
    style: 'micro_trend' as const,
    side: 'LONG' as const,
    confidence: 0.95,
    rationale: 'cold-start deadlock check',
    targetGrossPct: maxTp,
    stopGrossPct: maxTp * cfg.stopLossRatio,
    expectedNetPct: maxTp - longCost.totalCostPct,
    rewardToRiskNet: 0.8,
  };
  const est = evaluateNetExpectancy({ candidate: cand, interval: '5m', cfg, makerCfg, pastTrades: [] });
  assert.equal(est.allowed, false, 'Cold-start negative expectancy MUST remain rejected');
  assert.ok(est.diagnostic);
  assert.equal(est.diagnostic.sampleSizeForPrior, 0);
  assert.ok(Math.abs(est.diagnostic.maxReachableColdStartWinProb - 0.57) < 1e-12);
  assert.equal(est.diagnostic.reachableUnderCurrentCandidate, false);
  assert.equal(est.diagnostic.reachableUnderCurrentConfig, false);
  assert.equal(est.diagnostic.blockingConstraint, 'cold_start_prior_cap_below_breakeven');
  assert.ok(est.diagnostic.minRequiredWinProb !== null && est.diagnostic.minRequiredWinProb > 0.57);

  // Verify exact break-even property: E[Net](p*) === 0
  const pStar = est.diagnostic.minRequiredWinProb!;
  const netWin = cand.targetGrossPct - est.costModel!.makerTpExit.totalCostPct;
  const netLoss = cand.stopGrossPct + est.costModel!.emergencyTakerExit.totalCostPct;
  assert.ok(Math.abs(pStar * netWin - (1 - pStar) * netLoss) < 1e-12);

  // Verify standalone diagnostic call is strictly pure and matches
  const directDiag = computeColdStartExpectancyDiagnostic({
    candidate: cand,
    interval: '5m',
    cfg,
    makerCfg,
    sampleSizeForPrior: 0,
    confAdjust: 0.05,
    winProbUsed: est.costModel!.blendedRoundTrip.winProbUsed,
    expectedGrossProfitPct: est.expectedGrossProfitPct,
    expectedCostPct: est.costModel!.blendedRoundTrip.totalExpectedCostPct,
    costModel: est.costModel!,
    expectedNetPnlPct: est.expectedNetPnlPct,
    costToGrossRatio: est.costToGrossRatio,
    rewardToRiskNet: est.rewardToRiskNet,
    minConfidence: 0.48,
    costMultiplier: 1,
    marketType: 'usd_m_perpetual',
    tpCostPct: est.costModel!.makerTpExit.totalCostPct,
    slCostPct: est.costModel!.emergencyTakerExit.totalCostPct,
  });
  assert.equal(directDiag.minRequiredWinProb, est.diagnostic.minRequiredWinProb);
  assert.equal(solveBreakEvenWinProb({ tpGrossPct: 0.05, slGrossPct: 0.2, tpCostPct: 0.1, slCostPct: 0.2 }), null);
});

// 24. No NaN / Infinity pass through evaluateScalpBar or evaluateNetExpectancy
test('24. Non-finite (NaN/Infinity) values are rejected defensively in evaluateScalpBar and evaluateNetExpectancy', () => {
  const candles = makeVolatileScalpCandles(120);
  const cfg = createDefaultScalpConfig();
  const makerCfg = createDefaultMakerSimConfig();
  const ind = buildScalpIndicators(candles, cfg.filters.vwapWindow);

  const badCandles = candles.map((c, i) => (i === 90 ? { ...c, close: Number.NaN } : c));
  const barRes = evaluateScalpBar({ candles: badCandles, ind, idx: 90, interval: '5m', cfg });
  assert.equal(barRes.candidate, null);
  assert.equal(barRes.rejectType, 'nonFiniteRejected');
  assert.equal(barRes.diagnostics.preFilterFlags.nonFinite, true);

  const nanEst = evaluateNetExpectancy({
    candidate: {
      style: 'ema_pullback',
      side: 'LONG',
      confidence: Number.NaN,
      rationale: 'nan test',
      targetGrossPct: 0.5,
      stopGrossPct: 0.4,
      expectedNetPct: 0.1,
      rewardToRiskNet: 1,
    },
    interval: '5m',
    cfg,
    makerCfg,
    pastTrades: [],
  });
  assert.equal(nanEst.allowed, false);
  assert.equal(nanEst.diagnostic?.blockingConstraint, 'non_finite');

  const infEst = evaluateNetExpectancy({
    candidate: {
      style: 'ema_pullback',
      side: 'LONG',
      confidence: 0.65,
      rationale: 'inf test',
      targetGrossPct: Number.POSITIVE_INFINITY,
      stopGrossPct: 0.4,
      expectedNetPct: 0.1,
      rewardToRiskNet: 1,
    },
    interval: '5m',
    cfg,
    makerCfg,
    pastTrades: [],
  });
  assert.equal(infEst.allowed, false);
  assert.equal(infEst.diagnostic?.blockingConstraint, 'non_finite');
});

// 25 & 26. liveModeLocked === true and PAPER mode remain enforced on default store
test('25-26. Default ScalpPaperStore remains strictly PAPER mode with liveModeLocked === true', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'arblab-paper-'));
  const filePath = path.join(tmpDir, 'scalp-paper-state.json');
  try {
    const store = new ScalpPaperStore({ stateFilePath: filePath });
    const s = store.getState();
    assert.equal(s.liveModeLocked, true);
    assert.equal(s.runtime.liveModeLocked, true);
    assert.equal(s.positions.length, 0);
    assert.equal(s.pendingOrders.length, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// 27. Bayesian prior uses latest closed style trades, regardless of storage ordering, and excludes future exits
test('27. Bayesian history selects the latest 30 closed style trades and excludes future trades', () => {
  const cfg = createDefaultScalpConfig();
  const makerCfg = createDefaultMakerSimConfig();
  const candidate = {
    style: 'ema_pullback' as const,
    side: 'LONG' as const,
    confidence: 0.58,
    rationale: 'history ordering regression',
    targetGrossPct: 0.75,
    stopGrossPct: 0.5,
    expectedNetPct: 0.1,
    rewardToRiskNet: 1,
  };
  const makeTrade = (exitTime: number, netPnlUsd: number) => ({
    style: 'ema_pullback',
    exitTime,
    netPnlUsd,
  }) as unknown as RealisticScalpTradeRecord;

  // Mirror ScalpPaperStore: newest-first. Ten latest closed trades won; older trades lost.
  const newestFirst = [
    ...Array.from({ length: 5 }, (_, i) => makeTrade(11_000 + i, 1)), // future: must be excluded
    ...Array.from({ length: 10 }, (_, i) => makeTrade(9_000 - i * 10, 1)),
    ...Array.from({ length: 25 }, (_, i) => makeTrade(8_000 - i * 10, -1)),
  ];

  const estimate = evaluateNetExpectancy({
    candidate,
    interval: '5m',
    cfg,
    makerCfg,
    pastTrades: newestFirst,
    asOfTimeMs: 10_000,
  });

  assert.equal(estimate.sampleSizeForPrior, 30, 'Only the latest 30 eligible closed trades should be sampled');
  assert.ok(
    Math.abs(estimate.winProbUsed - 0.38) < 1e-12,
    `Expected 10 wins shrunk by 10 prior observations to 38%, got ${estimate.winProbUsed}`
  );
});


test('realistic maker funding charges only crossed historical settlements', async () => {
  const { computeRealisticMakerFundingUsd } = await import('../server/ai/adaptive/executionOptimizer.ts');
  const history: HistoricalFundingRate[] = [
    { fundingTime: 1_000, fundingRate: 0.0001, source: 'binance' as HistoricalFundingRate['source'] },
    { fundingTime: 2_000, fundingRate: -0.0002, source: 'binance' as HistoricalFundingRate['source'] },
    { fundingTime: 3_000, fundingRate: 0.0003, source: 'binance' as HistoricalFundingRate['source'] },
  ];
  const base = {
    fundingHistory: history,
    fundingHistoryStatus: 'AVAILABLE' as const,
    entryTime: 1_000,
    exitTime: 3_000,
    notionalUsd: 10_000,
    marketType: 'usd_m_perpetual' as const,
    fallbackRate8h: 0.0001,
    costMultiplier: 1,
  };
  const long = computeRealisticMakerFundingUsd({ ...base, side: 'LONG' });
  assert.ok(Math.abs(long.fundingUsd - 1) < 1e-10);
  assert.equal(long.source, 'historical');
  const short = computeRealisticMakerFundingUsd({ ...base, side: 'SHORT' });
  assert.ok(Math.abs(short.fundingUsd + 1) < 1e-10);
  const noneCrossed = computeRealisticMakerFundingUsd({
    ...base, entryTime: 3_000, exitTime: 3_500, side: 'LONG',
  });
  assert.equal(noneCrossed.fundingUsd, 0);
  const fallback = computeRealisticMakerFundingUsd({
    ...base, fundingHistoryStatus: 'PARTIAL', entryTime: 0, exitTime: 8 * 60 * 60 * 1000, side: 'LONG',
  });
  assert.ok(Math.abs(fallback.fundingUsd - 1) < 1e-10);
  assert.equal(fallback.source, 'estimated_fallback');
  const spot = computeRealisticMakerFundingUsd({ ...base, marketType: 'spot', side: 'LONG' });
  assert.equal(spot.fundingUsd, 0);
  assert.equal(spot.source, 'none');
});


test('funding history paginates Binance until the requested window is covered', async () => {
  const { fetchFuturesFundingHistory } = await import('../server/ai/futuresMarketData.ts');
  const calls: URL[] = [];
  const fetchJsonFn = async (rawUrl: string): Promise<unknown> => {
    const url = new URL(rawUrl);
    if (url.pathname.endsWith('/fapi/v1/fundingInfo')) return [];
    calls.push(url);
    const start = Number(url.searchParams.get('startTime') ?? 0);
    const rows = start <= 0
      ? Array.from({ length: 10 }, (_, i) => ({ fundingTime: (i + 1) * 1_000, fundingRate: '0.0001' }))
      : [{ fundingTime: 11_000, fundingRate: '0.0001' }, { fundingTime: 12_000, fundingRate: '0.0001' }];
    return rows;
  };
  const result = await fetchFuturesFundingHistory('BTCUSDT', 'binance', {
    startTimeMs: 0, endTimeMs: 12_000, limit: 10, fetchJsonFn,
  });
  assert.equal(result.status, 'AVAILABLE');
  assert.equal(result.rates.length, 12);
  assert.equal(calls.length, 2);
  assert.equal(Number(calls[1].searchParams.get('startTime')), 10_001);
});

test('funding history paginates Bybit backwards and preserves the lower time bound', async () => {
  const { fetchFuturesFundingHistory } = await import('../server/ai/futuresMarketData.ts');
  const calls: URL[] = [];
  const fetchJsonFn = async (rawUrl: string): Promise<unknown> => {
    const url = new URL(rawUrl);
    if (url.pathname.endsWith('/v5/market/instruments-info')) {
      return { retCode: 0, result: { list: [{ fundingInterval: '1' }] } };
    }
    calls.push(url);
    const end = Number(url.searchParams.get('endTime'));
    const list = end > 10_000
      ? Array.from({ length: 10 }, (_, i) => ({ fundingRateTimestamp: String(12_000 - i * 1_000), fundingRate: '0.0001' }))
      : [{ fundingRateTimestamp: '2000', fundingRate: '0.0001' }, { fundingRateTimestamp: '1000', fundingRate: '0.0001' }];
    return { retCode: 0, result: { list } };
  };
  const result = await fetchFuturesFundingHistory('BTCUSDT', 'bybit', {
    startTimeMs: 0, endTimeMs: 12_000, limit: 10, fetchJsonFn,
  });
  assert.equal(result.status, 'AVAILABLE');
  assert.equal(result.rates.length, 12);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].searchParams.get('startTime'), '0');
});

test('funding history paginates OKX using its older-than cursor', async () => {
  const { fetchFuturesFundingHistory } = await import('../server/ai/futuresMarketData.ts');
  const calls: URL[] = [];
  const fetchJsonFn = async (rawUrl: string): Promise<unknown> => {
    const url = new URL(rawUrl);
    if (url.pathname.endsWith('/api/v5/public/funding-rate')) {
      return { code: '0', data: [{ fundingTime: '0', nextFundingTime: '1000' }] };
    }
    calls.push(url);
    const after = Number(url.searchParams.get('after') ?? Infinity);
    const data = after === Infinity
      ? Array.from({ length: 10 }, (_, i) => ({ fundingTime: String(12_000 - i * 1_000), fundingRate: '0.0001', realizedRate: '0.0007' }))
      : [{ fundingTime: '2000', fundingRate: '0.0001', realizedRate: '0.0007' }, { fundingTime: '1000', fundingRate: '0.0001', realizedRate: '0.0007' }];
    return { code: '0', data };
  };
  const result = await fetchFuturesFundingHistory('BTCUSDT', 'okx', {
    startTimeMs: 0, endTimeMs: 12_000, limit: 10, fetchJsonFn,
  });
  assert.equal(result.status, 'AVAILABLE');
  assert.equal(result.rates.length, 12);
  assert.equal(result.rates[0].fundingRate, 0.0007, 'Use OKX realizedRate, not its fundingRate field');
  assert.equal(calls.length, 2);
  assert.equal(Number(calls[1].searchParams.get('after')), 2_999);
});

test('funding history remains PARTIAL when the requested end is not covered', async () => {
  const { fetchFuturesFundingHistory } = await import('../server/ai/futuresMarketData.ts');
  const start = 1_000_000_000;
  const end = 2_000_000_000;
  const fetchJsonFn = async (rawUrl: string): Promise<unknown> => {
    if (rawUrl.includes('binance')) {
      return [
        { fundingTime: start, fundingRate: '0.0001' },
        { fundingTime: end - 9 * 60 * 60 * 1000, fundingRate: '0.0001' },
      ];
    }
    if (rawUrl.includes('bybit')) return { retCode: 0, result: { list: [] } };
    return { code: '0', data: [] };
  };
  const result = await fetchFuturesFundingHistory('BTCUSDT', 'binance', {
    startTimeMs: start, endTimeMs: end, fetchJsonFn,
  });
  assert.equal(result.status, 'PARTIAL');
  assert.match(result.note, /complete requested-window coverage could not be proven/);
});
