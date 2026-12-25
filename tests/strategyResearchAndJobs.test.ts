import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { IndicatorPoint, MarketKlinesResponse, OhlcvCandle, StrategyConfig } from '../src/aiTypes.ts';
import { classifyMarketRegime } from '../server/ai/indicators.ts';
import { runBacktestOnCandles } from '../server/ai/backtester.ts';
import { validateCandles } from '../server/ai/marketData.ts';
import { computeRegimeStabilityScore, runStrategyOptimization } from '../server/ai/optimizer.ts';
import {
  buildBoundedSearchSpace,
  computeParamHash,
  StrategySearchManager,
} from '../server/ai/searchEngine.ts';

function makeCandles(closes: number[], startTime = 1_700_000_000_000, stepMs = 4 * 3_600_000): OhlcvCandle[] {
  return closes.map((c, i) => ({
    openTime: startTime + i * stepMs,
    closeTime: startTime + (i + 1) * stepMs - 1,
    open: i === 0 ? c : closes[i - 1],
    high: Math.max(c, i === 0 ? c : closes[i - 1]) * 1.008,
    low: Math.min(c, i === 0 ? c : closes[i - 1]) * 0.992,
    close: c,
    volume: 1000 + i * 2,
    closed: true,
  }));
}

function makeFakeKlines(candles: OhlcvCandle[]): MarketKlinesResponse {
  const { validation } = validateCandles(candles, '4h', candles[candles.length - 1].closeTime + 1000);
  return {
    symbol: 'BTCUSDT',
    interval: '4h',
    source: 'binance',
    fetchedAt: Date.now(),
    cached: false,
    candles,
    validation,
    lastPrice: candles[candles.length - 1].close,
    changePct: 0,
  };
}

function makePt(overrides: Partial<IndicatorPoint>): IndicatorPoint {
  return {
    time: 0,
    open: 100,
    high: 101,
    low: 99,
    close: 100,
    volume: 10,
    sma20: 100,
    ema20: 100,
    ema50: 100,
    ema200: 100,
    rsi14: 50,
    macd: 0,
    macdSignal: 0,
    macdHist: 0,
    atr14: 1.2,
    adx14: 15,
    plusDi14: 15,
    minusDi14: 15,
    supertrend: 98,
    supertrendDir: 1,
    bbUpper: 102,
    bbMiddle: 100,
    bbLower: 98,
    bbPctB: 0.5,
    volumeSma20: 10,
    volumeRatio: 1,
    ...overrides,
  };
}

test('Market regime detector classifies all 5 distinct regimes accurately', () => {
  assert.equal(classifyMarketRegime(null).regime, 'UNKNOWN');
  assert.equal(classifyMarketRegime(makePt({ atr14: 4.0, close: 100 })).regime, 'HIGH_VOLATILITY');
  assert.equal(
    classifyMarketRegime(makePt({ adx14: 28, ema20: 105, ema50: 100, close: 108, atr14: 1.5 })).regime,
    'STRONG_UPTREND'
  );
  assert.equal(
    classifyMarketRegime(makePt({ adx14: 28, ema20: 95, ema50: 100, close: 92, atr14: 1.5 })).regime,
    'STRONG_DOWNTREND'
  );
  assert.equal(
    classifyMarketRegime(makePt({ adx14: 14, atr14: 0.4, close: 100 })).regime,
    'LOW_VOLATILITY'
  );
  assert.equal(
    classifyMarketRegime(makePt({ adx14: 18, atr14: 1.5, close: 100 })).regime,
    'SIDEWAYS'
  );
});

test('Backtester models spread, fees, slippage, funding, regime breakdown, recovery factor, and net-profitability guard', () => {
  const closes = Array.from({ length: 300 }, (_, i) => 100 + Math.sin(i / 6) * 10 + i * 0.04);
  const candles = makeCandles(closes);
  const { validation } = validateCandles(candles, '4h', candles[candles.length - 1].closeTime + 1000);

  const strat: StrategyConfig = {
    name: 'Spread & Regime Check',
    description: 'Verifies full cost accounting',
    symbol: 'BTCUSDT',
    timeframe: '4h',
    direction: 'BOTH',
    marketType: 'perp',
    entryLong: {
      logic: 'AND',
      conditions: [
        { left: { kind: 'indicator', indicator: 'ema', period: 5 }, operator: 'crosses_above', right: { kind: 'indicator', indicator: 'ema', period: 14 } },
      ],
    },
    exitLong: {
      logic: 'OR',
      conditions: [
        { left: { kind: 'indicator', indicator: 'ema', period: 5 }, operator: 'crosses_below', right: { kind: 'indicator', indicator: 'ema', period: 14 } },
      ],
    },
    entryShort: {
      logic: 'AND',
      conditions: [
        { left: { kind: 'indicator', indicator: 'ema', period: 5 }, operator: 'crosses_below', right: { kind: 'indicator', indicator: 'ema', period: 14 } },
      ],
    },
    exitShort: {
      logic: 'OR',
      conditions: [
        { left: { kind: 'indicator', indicator: 'ema', period: 5 }, operator: 'crosses_above', right: { kind: 'indicator', indicator: 'ema', period: 14 } },
      ],
    },
    risk: { stopLossType: 'atr', stopLossValue: 2, takeProfitType: 'atr', takeProfitValue: 4, riskPerTradePct: 1, maxPositionPct: 30 },
    fees: { makerBps: 6, takerBps: 10, slippageBps: 5, spreadBps: 4, fundingRate8hBps: 1 },
  };

  const bt = runBacktestOnCandles({
    config: strat,
    candles,
    source: 'binance',
    validation,
    startingBalanceUsd: 10_000,
  });

  assert.ok(bt.metrics.totalTrades > 0);
  assert.ok((bt.metrics.totalSpreadUsd ?? 0) > 0, 'Explicit spread cost must be deducted');
  assert.ok(bt.metrics.totalCostsUsd > bt.metrics.totalFeesUsd + bt.metrics.totalSlippageUsd);
  assert.ok((bt.metrics.avgHoldingHours ?? 0) > 0, 'avgHoldingHours must be computed');
  assert.equal(bt.metrics.isNetProfitable, bt.metrics.totalTrades > 0 && bt.metrics.netProfitUsd > 0 && bt.metrics.returnPct > 0);
  assert.ok((bt.metrics.regimeBreakdown?.length ?? 0) > 0, 'regimeBreakdown must be populated');
  assert.ok(typeof bt.metrics.riskScore === 'number' && bt.metrics.riskScore >= 0 && bt.metrics.riskScore <= 100);
  const sumTrades = (bt.metrics.regimeBreakdown ?? []).reduce((a, r) => a + r.trades, 0);
  assert.equal(sumTrades, bt.metrics.totalTrades);

  // Verify gross - costs matches net closely
  const reconciled = bt.metrics.grossProfitUsd - bt.metrics.totalCostsUsd;
  assert.ok(Math.abs(reconciled - bt.metrics.netProfitUsd) < 1.5, `Cost reconciliation drift too large: ${reconciled} vs ${bt.metrics.netProfitUsd}`);

  // Zero look-ahead on entryRegime: mutating future candles after bar 120 must not affect earlier trades
  const mutated = makeCandles([...closes.slice(0, 120), ...closes.slice(120).map((_, i) => (i % 2 === 0 ? 500 : 10))]);
  const btMut = runBacktestOnCandles({ config: strat, candles: mutated, source: 'binance', validation, startingBalanceUsd: 10_000 });
  const earlyTime = candles[110].closeTime;
  const origEarly = bt.trades.filter((t) => t.exitTime <= earlyTime).map((t) => ({ side: t.side, entryPrice: t.entryPrice, entryRegime: t.entryRegime }));
  const mutEarly = btMut.trades.filter((t) => t.exitTime <= earlyTime).map((t) => ({ side: t.side, entryPrice: t.entryPrice, entryRegime: t.entryRegime }));
  assert.deepEqual(origEarly, mutEarly);
});

test('Optimizer strictly rejects losing/insufficient strategies and computes regime stability + walk-forward stability', () => {
  const closes = Array.from({ length: 320 }, (_, i) => 100 + Math.sin(i / 4) * 6);
  const candles = makeCandles(closes);
  const { validation } = validateCandles(candles, '4h', candles[candles.length - 1].closeTime + 1000);

  // Impossible entry strategy -> must reject all candidates (insufficient trades)
  const deadStrat: StrategyConfig = {
    name: 'Dead Strategy',
    description: 'Never triggers',
    symbol: 'BTCUSDT',
    timeframe: '4h',
    direction: 'LONG',
    marketType: 'spot',
    entryLong: {
      logic: 'AND',
      conditions: [
        { left: { kind: 'indicator', indicator: 'rsi', period: 14 }, operator: 'lt', right: { kind: 'constant', value: 1 } },
      ],
    },
    risk: { stopLossType: 'percent', stopLossValue: 2, takeProfitType: 'percent', takeProfitValue: 4, riskPerTradePct: 1, maxPositionPct: 25 },
    fees: { makerBps: 10, takerBps: 10, slippageBps: 5, spreadBps: 2, fundingRate8hBps: 0 },
  };
  const optDead = runStrategyOptimization({ config: deadStrat, candles, source: 'binance', validation, startingBalanceUsd: 10_000 });
  assert.equal(optDead.bestCandidate, null);
  assert.equal(optDead.candidatesPassed, 0);
  assert.equal(optDead.walkForwardFolds.length, 3);

  // Regime stability score penalizes single-regime blowups
  const unstableScore = computeRegimeStabilityScore({
    startingBalanceUsd: 10_000,
    endingBalanceUsd: 10_000,
    grossProfitUsd: 0,
    netProfitUsd: 0,
    returnPct: 0,
    buyAndHoldReturnPct: 0,
    totalTrades: 12,
    winningTrades: 6,
    losingTrades: 6,
    winRatePct: 50,
    profitFactor: 1,
    maxDrawdownPct: 5,
    maxDrawdownUsd: 500,
    avgWinUsd: 100,
    avgLossUsd: -100,
    expectancyUsd: 0,
    sharpeRatio: 0,
    sortinoRatio: 0,
    avgDurationBars: 5,
    exposurePct: 20,
    totalFeesUsd: 10,
    totalSlippageUsd: 5,
    totalFundingUsd: 0,
    totalCostsUsd: 15,
    smallSampleWarning: true,
    warnings: [],
    regimeBreakdown: [
      { regime: 'STRONG_UPTREND', trades: 6, winningTrades: 5, winRatePct: 83, netProfitUsd: 400, avgReturnPct: 2, profitFactor: 3 },
      { regime: 'SIDEWAYS', trades: 6, winningTrades: 1, winRatePct: 17, netProfitUsd: -400, avgReturnPct: -2, profitFactor: 0.2 },
    ],
  });
  assert.ok(unstableScore < 50, `Expected penalized regime stability score, got ${unstableScore}`);
});

test('StrategySearchManager: deterministic hashes, dedup, pause/resume/restart recovery, error isolation, and cancel', async () => {
  // Deterministic param hashing independent of key order
  const h1 = computeParamHash('adx_ema_trend', 'BTCUSDT', '4h', { a: 1, b: 2 });
  const h2 = computeParamHash('adx_ema_trend', 'BTCUSDT', '4h', { b: 2, a: 1 });
  assert.equal(h1, h2);

  const space = buildBoundedSearchSpace({
    symbol: 'BTCUSDT',
    interval: '4h',
    limit: 300,
    startingBalanceUsd: 10_000,
    families: ['adx_ema_trend', 'ema_cross'],
    maxCombinations: 8,
    concurrency: 1,
    includeShort: true,
  });
  assert.equal(space.length, 8);
  assert.equal(new Set(space.map((s) => s.paramHash)).size, 8);

  const closes = Array.from({ length: 280 }, (_, i) => 100 + Math.sin(i / 5) * 12 + i * 0.05);
  const fakeKlines = makeFakeKlines(makeCandles(closes));
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'arblab-search-'));
  const jobsFile = path.join(tmpDir, 'jobs.json');

  try {
    // 1. Run job with simulated failure on 1 candidate -> must isolate error and complete all remaining
    let failOnce = true;
    const mgr1 = new StrategySearchManager({
      stateFilePath: jobsFile,
      fetchKlinesFn: async () => fakeKlines,
      evaluateOverrideFn: (spec) => {
        if (failOnce && spec.paramHash === space[1].paramHash) {
          failOnce = false;
          throw new Error('Synthetic candidate failure');
        }
      },
    });
    const job = mgr1.createJob({
      symbol: 'BTCUSDT',
      interval: '4h',
      limit: 280,
      families: ['adx_ema_trend', 'ema_cross'],
      maxCombinations: 6,
      concurrency: 1,
      includeShort: true,
    });

    // Reject duplicate concurrent active job
    assert.throws(
      () =>
        mgr1.createJob({
          symbol: 'BTCUSDT',
          interval: '4h',
          limit: 280,
          families: ['adx_ema_trend', 'ema_cross'],
          maxCombinations: 6,
          concurrency: 1,
          includeShort: true,
        }),
      /already/i
    );

    const finished = await mgr1.waitForJob(job.id, 10_000);
    assert.equal(finished?.status, 'COMPLETED');
    assert.equal(finished?.testedCount, 6);
    assert.equal(finished?.remainingCount, 0);
    assert.equal(finished?.failedCount, 1);
    assert.equal(finished?.progressPct, 100);
    assert.equal(finished?.errors.length, 1);

    // 2. Restart recovery: persist a partially completed RUNNING job on disk, confirm new instance resumes cleanly
    const raw = JSON.parse(fs.readFileSync(jobsFile, 'utf8'));
    const partialHashes = space.slice(0, 3).map((s) => s.paramHash);
    raw.jobs.unshift({
      ...raw.jobs[0],
      id: 'srch_resume_test',
      dedupKey: 'resume_unique',
      status: 'RUNNING',
      totalCombinations: 6,
      testedCount: 3,
      remainingCount: 3,
      failedCount: 0,
      completedHashes: partialHashes,
      errors: [],
      progressPct: 50,
    });
    fs.writeFileSync(jobsFile, JSON.stringify(raw, null, 2), 'utf8');

    const mgr2 = new StrategySearchManager({
      stateFilePath: jobsFile,
      fetchKlinesFn: async () => fakeKlines,
    });
    mgr2.recoverOnStartup();
    const resumed = await mgr2.waitForJob('srch_resume_test', 10_000);
    assert.equal(resumed?.status, 'COMPLETED');
    assert.equal(resumed?.testedCount, 6);
    assert.equal(resumed?.remainingCount, 0);

    // 3. Cancel stops cleanly
    const job3 = mgr2.createJob({
      symbol: 'ETHUSDT',
      interval: '4h',
      limit: 280,
      families: ['adx_ema_trend', 'ema_cross'],
      maxCombinations: 10,
      concurrency: 1,
      includeShort: true,
    });
    const cancelled = mgr2.cancelJob(job3.id);
    assert.equal(cancelled.status, 'CANCELLED');
    const afterCancel = await mgr2.waitForJob(job3.id, 5_000);
    assert.equal(afterCancel?.status, 'CANCELLED');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
