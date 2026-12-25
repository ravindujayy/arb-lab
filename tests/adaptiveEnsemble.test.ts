import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { MarketInterval, OhlcvCandle } from '../src/aiTypes.ts';
import { buildIndicatorSeries } from '../server/ai/indicators.ts';
import { AdaptiveAiStore } from '../server/ai/adaptive/adaptiveStore.ts';
import { evaluateCostGate } from '../server/ai/adaptive/costGate.ts';
import { createDefaultAdaptiveConfig } from '../server/ai/adaptive/defaults.ts';
import { AdaptiveDiscoveryManager } from '../server/ai/adaptive/discovery.ts';
import { runAdaptiveBacktest } from '../server/ai/adaptive/ensembleEngine.ts';
import {
  buildCausalForecastSeries,
  extractCausalFeatures,
  fitGbdtStumps,
  fitLogisticRegression,
  predictGbdt,
  predictLogistic,
} from '../server/ai/adaptive/forecastModel.ts';
import { buildCausalRegimeSeries } from '../server/ai/adaptive/regimeDetector.ts';
import { selectEnsembleDecision } from '../server/ai/adaptive/selector.ts';
import { evaluateAllSpecialists } from '../server/ai/adaptive/specialists.ts';
import {
  computeBootstrapUncertainty,
  runAdaptiveValidation,
} from '../server/ai/adaptive/validator.ts';

function makeSyntheticCandles(
  count: number,
  pattern: 'uptrend' | 'downtrend' | 'sideways' | 'mixed'
): OhlcvCandle[] {
  const out: OhlcvCandle[] = [];
  const baseMs = Date.UTC(2025, 0, 1);
  const stepMs = 4 * 60 * 60 * 1000;
  let price = 50_000;
  for (let i = 0; i < count; i++) {
    let drift = 0;
    if (pattern === 'uptrend') drift = 0.0045;
    else if (pattern === 'downtrend') drift = -0.0045;
    else if (pattern === 'mixed') {
      const phase = i % 160;
      drift = phase < 65 ? 0.006 : phase < 120 ? -0.0055 : Math.sin(i * 0.7) * 0.004;
    } else {
      drift = Math.sin(i * 0.65) * 0.006;
    }
    const noise = Math.sin(i * 1.9 + 0.3) * 0.003;
    const open = price;
    const close = Math.max(100, open * (1 + drift + noise));
    const spread = Math.max(Math.abs(close - open) * 0.5, open * 0.008);
    const high = Math.max(open, close) + spread * 0.6;
    const low = Math.max(50, Math.min(open, close) - spread * 0.6);
    out.push({
      openTime: baseMs + i * stepMs,
      closeTime: baseMs + (i + 1) * stepMs - 1,
      open,
      high,
      low,
      close,
      volume: 1000 + (i % 15 === 0 ? 1200 : Math.abs(Math.sin(i)) * 400),
      closed: true,
    });
    price = close;
  }
  return out;
}

test('6-regime HMM detector probabilities sum to 1 and are strictly causal', () => {
  const full = makeSyntheticCandles(260, 'mixed');
  const fullRegimes = buildCausalRegimeSeries(full);
  const cut = 180;
  const prefixRegimes = buildCausalRegimeSeries(full.slice(0, cut));

  // Verify probability simplex
  const latest = fullRegimes[fullRegimes.length - 1];
  const probSum = Object.values(latest.hmmProbabilities).reduce((a, b) => a + b, 0);
  assert.ok(Math.abs(probSum - 1) < 0.01, `Expected HMM probabilities sum ~1, got ${probSum}`);

  // Verify strong uptrend detects bullish/trend state
  const up = buildCausalRegimeSeries(makeSyntheticCandles(220, 'uptrend'));
  const upEnd = up[up.length - 1];
  assert.ok(
    upEnd.regime === 'STRONG_UPTREND' || upEnd.hmmProbabilities.STRONG_UPTREND > 0.35,
    `Expected STRONG_UPTREND signal, got ${upEnd.regime}`
  );

  // Verify strict causality: truncating future bars NEVER alters past regime or probabilities
  for (let i = 40; i < cut; i++) {
    assert.equal(fullRegimes[i].regime, prefixRegimes[i].regime, `Regime leaked future at bar ${i}`);
    assert.equal(
      fullRegimes[i].hmmProbabilities.STRONG_UPTREND,
      prefixRegimes[i].hmmProbabilities.STRONG_UPTREND,
      `HMM prob leaked future at bar ${i}`
    );
  }
});

test('ML forecasting models (LogReg & GBDT) train deterministically with strict embargo causality', () => {
  const candles = makeSyntheticCandles(320, 'mixed');
  const series = buildIndicatorSeries(candles);

  // Direct unit check on linearly separable synthetic features
  const X: number[][] = [];
  const y: number[] = [];
  for (let i = 0; i < 120; i++) {
    const label = i % 2 === 0 ? 1 : 0;
    const row = new Array(14).fill(0);
    row[0] = label === 1 ? 0.05 : -0.05;
    row[4] = label === 1 ? 0.04 : -0.04;
    X.push(row);
    y.push(label);
  }
  const lr = fitLogisticRegression(X, y);
  const gbdt = fitGbdtStumps(X, y);
  const posX = new Array(14).fill(0);
  posX[0] = 0.06;
  posX[4] = 0.05;
  const negX = new Array(14).fill(0);
  negX[0] = -0.06;
  negX[4] = -0.05;
  assert.ok(predictLogistic(lr, posX) > predictLogistic(lr, negX));
  assert.ok(predictGbdt(gbdt, posX) > predictGbdt(gbdt, negX));

  // Verify feature extraction is finite & causal
  const feat = extractCausalFeatures(candles, series, 200);
  assert.ok(feat && feat.length === 14 && feat.every(Number.isFinite));

  // Verify embargoed walk-forward predictions are strictly causal
  const cut = 260;
  const fullPreds = buildCausalForecastSeries(candles, series, { horizonBars: 6, minTrainSamples: 60 });
  const prefSeries = buildIndicatorSeries(candles.slice(0, cut));
  const prefPreds = buildCausalForecastSeries(candles.slice(0, cut), prefSeries, {
    horizonBars: 6,
    minTrainSamples: 60,
  });
  for (let i = 0; i < cut; i++) {
    assert.deepEqual(
      fullPreds.predictions[i],
      prefPreds.predictions[i],
      `ML prediction leaked future bar at index ${i}`
    );
  }
  assert.equal(fullPreds.report.embargoBars, 6);
  assert.ok(fullPreds.report.gbdt.evalSamples > 20);
});

test('Cost gate blocks stale data, low R:R, and edge below required cost multiple', () => {
  const cfg = createDefaultAdaptiveConfig();
  const stale = evaluateCostGate({
    costs: cfg.costs,
    interval: '4h',
    side: 'LONG',
    expectedMovePct: 5,
    stopDistAtr: 2,
    tpDistAtr: 5,
    dataStale: true,
  });
  assert.equal(stale.allowed, false);
  assert.match(stale.reason, /stale/i);

  const lowRr = evaluateCostGate({
    costs: cfg.costs,
    interval: '4h',
    side: 'LONG',
    expectedMovePct: 5,
    stopDistAtr: 3,
    tpDistAtr: 2.5,
  });
  assert.equal(lowRr.allowed, false);
  assert.match(lowRr.reason, /reward-to-risk/i);

  const tooSmallMove = evaluateCostGate({
    costs: cfg.costs,
    interval: '4h',
    side: 'LONG',
    expectedMovePct: 0.35,
    stopDistAtr: 2,
    tpDistAtr: 5,
  });
  assert.equal(tooSmallMove.allowed, false);

  const good = evaluateCostGate({
    costs: cfg.costs,
    interval: '4h',
    side: 'LONG',
    expectedMovePct: 3.5,
    stopDistAtr: 2.5,
    tpDistAtr: 5.5,
  });
  assert.equal(good.allowed, true);
  assert.ok(good.expectedEdgeAfterCostsPct > 2.5);
});

test('Specialists respect regime gates and selector enforces hysteresis + min hold period', () => {
  const candles = makeSyntheticCandles(200, 'uptrend');
  const series = buildIndicatorSeries(candles);
  const regimes = buildCausalRegimeSeries(candles, series);
  const cfg = createDefaultAdaptiveConfig();

  const upRegime = { ...regimes[180], regime: 'STRONG_UPTREND' as const };
  const sigs = evaluateAllSpecialists({
    candles,
    series,
    index: 180,
    regime: upRegime,
    forecast: null,
    config: cfg,
  });
  const mr = sigs.find((s) => s.specialistId === 'range_mean_reversion')!;
  assert.equal(mr.active, false, 'Mean reversion must be disabled inside STRONG_UPTREND');
  assert.equal(mr.signal, 'FLAT');

  // Hysteresis + min hold: holding adx_ema_trend at barsSinceSwitch=1 resists switching on small score gap
  const mockSpecialists = [
    {
      specialistId: 'adx_ema_trend' as const,
      signal: 'LONG' as const,
      active: true,
      confidence: 0.70,
      expectedMovePct: 4,
      stopDistAtr: 2.5,
      tpDistAtr: 5.5,
      trailingStopAtr: 2.0,
      sizeMultiplier: 1,
      rationale: 'Trend',
      rejectionReason: null,
    },
    {
      specialistId: 'momentum_breakout' as const,
      signal: 'LONG' as const,
      active: true,
      confidence: 0.74,
      expectedMovePct: 4,
      stopDistAtr: 2.2,
      tpDistAtr: 5.0,
      trailingStopAtr: 2.0,
      sizeMultiplier: 1,
      rationale: 'Breakout',
      rejectionReason: null,
    },
  ];
  const held = selectEnsembleDecision({
    timestamp: Date.now(),
    symbol: 'BTCUSDT',
    interval: '4h',
    regime: upRegime,
    specialists: mockSpecialists,
    forecast: null,
    pastTrades: [],
    config: cfg,
    selectorState: { activeSpecialist: 'adx_ema_trend', barsSinceSwitch: 1 },
  });
  assert.equal(held.decision.selectedSpecialist, 'adx_ema_trend');
  assert.equal(held.decision.switched, false);
});

test('Adaptive backtester has zero look-ahead bias and computes exact cost reconciliation', () => {
  const full = makeSyntheticCandles(380, 'mixed');
  const cut = 260;
  // Mutate future bars wildly after index `cut`
  const mutated = full.map((c, idx) =>
    idx > cut
      ? { ...c, open: c.open * 3, high: c.high * 3.2, low: c.low * 2.8, close: c.close * 3 }
      : c
  );
  const cfg = createDefaultAdaptiveConfig();
  const r1 = runAdaptiveBacktest({
    symbol: 'BTCUSDT',
    interval: '4h',
    source: 'binance',
    candles: full,
    config: cfg,
    startingBalanceUsd: 10_000,
    endIndex: cut,
    includeBaselines: false,
  });
  const r2 = runAdaptiveBacktest({
    symbol: 'BTCUSDT',
    interval: '4h',
    source: 'binance',
    candles: mutated,
    config: cfg,
    startingBalanceUsd: 10_000,
    endIndex: cut,
    includeBaselines: false,
  });
  assert.equal(r1.trades.length, r2.trades.length);
  assert.equal(Number(r1.metrics.endingBalanceUsd.toFixed(4)), Number(r2.metrics.endingBalanceUsd.toFixed(4)));
  const sumTradesNet = r1.trades.reduce((a, t) => a + t.netPnlUsd, 0);
  assert.ok(
    Math.abs((r1.metrics.endingBalanceUsd - 10_000) - sumTradesNet) < 0.05,
    'Ending balance must reconcile exactly with sum of closed trade net PnLs'
  );
});

test('Strict validator enforces INCONCLUSIVE on low sample & deterministic bootstrap CI', () => {
  const shortCandles = makeSyntheticCandles(160, 'sideways');
  const cfg = createDefaultAdaptiveConfig();
  const report = runAdaptiveValidation({
    symbol: 'BTCUSDT',
    interval: '4h',
    source: 'binance',
    candles: shortCandles,
    config: cfg,
    startingBalanceUsd: 10_000,
    minValTrades: 8,
    minTestTrades: 8,
  });
  assert.ok(
    report.verdict === 'INCONCLUSIVE' || report.verdict === 'REJECTED',
    `Short sideways sample must not falsely validate, got ${report.verdict}`
  );
  assert.ok(report.splitInfo.purgeEmbargoBars >= 6);
  assert.equal(report.costSensitivity.length, 4);
  assert.equal(report.parameterStability.perturbationsTested, 6);

  // Deterministic bootstrap test
  const fakeTrades = Array.from({ length: 12 }, (_, i) => ({
    id: `t${i}`,
    symbol: 'BTCUSDT',
    interval: '4h' as const,
    specialistId: 'adx_ema_trend' as const,
    entryRegime: 'STRONG_UPTREND' as const,
    side: 'LONG' as const,
    entryTime: i,
    exitTime: i + 1,
    entryBarIndex: i,
    exitBarIndex: i + 1,
    entryPrice: 100,
    exitPrice: 102,
    quantity: 1,
    notionalUsd: 100,
    grossPnlUsd: 2,
    feesUsd: 0.2,
    spreadUsd: 0.02,
    slippageUsd: 0.1,
    fundingUsd: 0,
    netPnlUsd: i % 3 === 0 ? -0.5 : 1.5,
    returnPct: i % 3 === 0 ? -0.5 : 1.5,
    barsHeld: 4,
    holdHours: 16,
    exitReason: 'TAKE_PROFIT' as const,
    confidence: 0.7,
    expectedEdgePct: 1.5,
  }));
  const b1 = computeBootstrapUncertainty(fakeTrades, 200);
  const b2 = computeBootstrapUncertainty(fakeTrades, 200);
  assert.deepEqual(b1, b2);
});

test('AdaptiveAiStore persists state, enforces live lock, supports version rollback, and isolates discovery', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'arb-adaptive-test-'));
  const stateFile = path.join(tmpDir, 'adaptive-state.json');
  const discFile = path.join(tmpDir, 'adaptive-disc.json');
  const synthetic = makeSyntheticCandles(280, 'uptrend');
  const mockKlines = async (symbol: string, interval: MarketInterval) => ({
    symbol,
    interval,
    source: 'binance' as const,
    fetchedAt: Date.now(),
    cached: false,
    candles: synthetic,
    validation: {
      totalCandles: synthetic.length,
      closedCandles: synthetic.length,
      gapCount: 0,
      missingIntervals: 0,
      duplicateCount: 0,
      invalidCandleCount: 0,
      firstTimestamp: synthetic[0].openTime,
      lastTimestamp: synthetic[synthetic.length - 1].openTime,
      ageMs: 0,
      isStale: false,
      expectedIntervalMs: 4 * 60 * 60 * 1000,
      warnings: [],
    },
    lastPrice: synthetic[synthetic.length - 1].close,
    changePct: 20,
  });

  try {
    const store1 = new AdaptiveAiStore({
      stateFilePath: stateFile,
      discoveryStateFilePath: discFile,
      fetchKlinesFn: mockKlines,
      fetchTickerFn: async (symbol) => ({
        symbol,
        source: 'binance',
        price: synthetic[synthetic.length - 1].close,
        change24hPct: 2,
        high24h: synthetic[synthetic.length - 1].high,
        low24h: synthetic[synthetic.length - 1].low,
        volume24h: 1_000_000,
        fetchedAt: Date.now(),
      }),
    });

    assert.equal(store1.getState().liveModeLocked, true);
    const tick = await store1.runTick();
    assert.ok(tick.evaluated >= 1);

    // Config apply preserves hard risk limits and allows rollback
    const origRisk = store1.getState().activeConfig.risk.riskPerTradePct;
    const tampered = {
      ...store1.getState().activeConfig,
      adxTrendThreshold: 28,
      risk: { ...store1.getState().activeConfig.risk, riskPerTradePct: 99 },
    };
    const applied = store1.applyConfig(tampered, 'Test candidate');
    assert.equal(applied.activeConfig.adxTrendThreshold, 28);
    assert.equal(applied.activeConfig.risk.riskPerTradePct, origRisk, 'Hard risk limit must never be silently loosened');
    const rolled = store1.rollbackToVersion(1);
    assert.equal(rolled.activeConfig.adxTrendThreshold, 22);

    // Restart recovery check
    const store2 = new AdaptiveAiStore({
      stateFilePath: stateFile,
      discoveryStateFilePath: discFile,
      fetchKlinesFn: mockKlines,
    });
    assert.equal(store2.getState().runtime.cyclesCompleted, store1.getState().runtime.cyclesCompleted);
    assert.equal(store2.getState().activeConfig.version, rolled.activeConfig.version);

    // Bounded discovery manager dedup check
    const dm = new AdaptiveDiscoveryManager({
      stateFilePath: path.join(tmpDir, 'dm.json'),
      fetchKlinesFn: mockKlines,
    });
    const job = dm.createJob({ symbol: 'BTCUSDT', interval: '4h', limit: 280, maxCombinations: 4 });
    assert.throws(() => dm.createJob({ symbol: 'BTCUSDT', interval: '4h', limit: 280, maxCombinations: 4 }));
    dm.cancelJob(job.id);
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(dm.listJobs()[0].status, 'CANCELLED');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
