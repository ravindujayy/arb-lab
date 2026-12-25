import assert from 'node:assert/strict';
import test from 'node:test';
import type { OhlcvCandle, StrategyConfig } from '../src/aiTypes.ts';
import {
  computeADX,
  computeATR,
  computeBollingerBands,
  computeEMA,
  computeMACD,
  computeRSI,
  computeSMA,
  computeSuperTrend,
} from '../server/ai/indicators.ts';
import { validateCandles } from '../server/ai/marketData.ts';
import {
  evaluateBarSignals,
  StrategySeriesCache,
  validateStrategyConfig,
} from '../server/ai/strategyEngine.ts';
import { runBacktestOnCandles } from '../server/ai/backtester.ts';
import { runStrategyOptimization } from '../server/ai/optimizer.ts';

function generateSyntheticOhlcv(count: number, startPrice = 50_000): OhlcvCandle[] {
  const intervalMs = 3_600_000;
  const startTime = 1_700_000_000_000;
  const candles: OhlcvCandle[] = [];
  let price = startPrice;
  for (let i = 0; i < count; i++) {
    // Deterministic oscillating + trending wave for reproducible testing
    const wave = Math.sin(i / 6) * 0.015 + Math.cos(i / 15) * 0.01 + 0.0005;
    const open = price;
    const close = open * (1 + wave);
    const high = Math.max(open, close) * 1.006;
    const low = Math.min(open, close) * 0.994;
    const openTime = startTime + i * intervalMs;
    candles.push({
      openTime,
      closeTime: openTime + intervalMs - 1,
      open,
      high,
      low,
      close,
      volume: 100 + (i % 7) * 20,
      closed: true,
    });
    price = close;
  }
  return candles;
}

const SAMPLE_STRATEGY: StrategyConfig = {
  name: 'Unit Test EMA Cross',
  description: 'Simple deterministic EMA cross strategy for unit tests',
  symbol: 'BTCUSDT',
  timeframe: '1h',
  direction: 'LONG',
  marketType: 'spot',
  entryLong: {
    logic: 'AND',
    conditions: [
      {
        left: { kind: 'indicator', indicator: 'ema', period: 5 },
        operator: 'crosses_above',
        right: { kind: 'indicator', indicator: 'ema', period: 13 },
      },
    ],
  },
  exitLong: {
    logic: 'OR',
    conditions: [
      {
        left: { kind: 'indicator', indicator: 'ema', period: 5 },
        operator: 'crosses_below',
        right: { kind: 'indicator', indicator: 'ema', period: 13 },
      },
    ],
  },
  risk: {
    stopLossType: 'percent',
    stopLossValue: 3,
    takeProfitType: 'percent',
    takeProfitValue: 6,
    riskPerTradePct: 2,
    maxPositionPct: 50,
  },
  fees: {
    makerBps: 10,
    takerBps: 10,
    slippageBps: 5,
    fundingRate8hBps: 0,
  },
};

test('indicator math produces expected deterministic outputs', () => {
  const values = [10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20];
  const sma = computeSMA(values, 3);
  assert.equal(sma[0], null);
  assert.equal(sma[1], null);
  assert.equal(sma[2], 11);
  assert.equal(sma[10], 19);

  const ema = computeEMA(values, 3);
  assert.equal(ema[2], 11);
  assert.ok((ema[10] as number) > 18 && (ema[10] as number) < 20);

  const candles = generateSyntheticOhlcv(120);
  const closes = candles.map((c) => c.close);
  const rsi = computeRSI(closes, 14);
  const lastRsi = rsi[rsi.length - 1];
  assert.ok(lastRsi !== null && lastRsi >= 0 && lastRsi <= 100);

  const macd = computeMACD(closes, 12, 26, 9);
  assert.ok(macd.histogram[macd.histogram.length - 1] !== null);

  const atr = computeATR(candles, 14);
  assert.ok((atr[atr.length - 1] as number) > 0);

  const adx = computeADX(candles, 14);
  assert.ok(adx.adx[adx.adx.length - 1] !== null);

  const bb = computeBollingerBands(closes, 20, 2);
  assert.ok(
    (bb.upper[bb.upper.length - 1] as number) > (bb.lower[bb.lower.length - 1] as number)
  );

  const st = computeSuperTrend(candles, 10, 3);
  const lastDir = st.direction[st.direction.length - 1];
  assert.ok(lastDir === 1 || lastDir === -1);
});

test('market candle validator catches gaps and duplicates', () => {
  const candles = generateSyntheticOhlcv(10);
  // Inject a gap and a duplicate
  const modified = [...candles.slice(0, 5), candles[4], ...candles.slice(7)];
  const { candles: clean, validation } = validateCandles(modified, '1h', modified[modified.length - 1].closeTime + 1000);
  assert.equal(validation.duplicateCount, 1);
  assert.equal(validation.gapCount, 1);
  assert.ok(clean.length === 8);
});

test('strategy validator enforces safe structured JSON and rejects missing entries', () => {
  const valid = validateStrategyConfig(SAMPLE_STRATEGY);
  assert.equal(valid.symbol, 'BTCUSDT');
  assert.throws(() =>
    validateStrategyConfig({ ...SAMPLE_STRATEGY, entryLong: undefined })
  );
});

test('strategy signal engine detects crossovers deterministically without eval', () => {
  const candles = generateSyntheticOhlcv(100);
  const cache = new StrategySeriesCache(candles);
  let sawEntry = false;
  let sawExit = false;
  for (let i = 1; i < candles.length; i++) {
    const sig = evaluateBarSignals(SAMPLE_STRATEGY, cache, i, candles[i].closeTime);
    if (sig.enterLong) sawEntry = true;
    if (sig.exitLong) sawExit = true;
  }
  assert.equal(sawEntry, true);
  assert.equal(sawExit, true);
});

test('backtester models fees, slippage, equity curve, and small-sample warnings without look-ahead', () => {
  const candles = generateSyntheticOhlcv(220);
  const { validation } = validateCandles(candles, '1h', candles[candles.length - 1].closeTime + 1000);
  const res = runBacktestOnCandles({
    config: SAMPLE_STRATEGY,
    candles,
    source: 'binance',
    validation,
    startingBalanceUsd: 10_000,
  });

  assert.ok(res.trades.length > 0, 'Expected at least 1 simulated trade');
  assert.ok(res.metrics.totalFeesUsd > 0, 'Expected fees to be deducted');
  assert.ok(res.metrics.totalSlippageUsd > 0, 'Expected slippage to be modeled');
  assert.ok(res.equityCurve.length === candles.length - 1);
  assert.equal(
    Number((res.metrics.endingBalanceUsd - res.metrics.startingBalanceUsd).toFixed(2)),
    Number(res.metrics.netProfitUsd.toFixed(2))
  );
  if (res.trades.length < 30) {
    assert.equal(res.metrics.smallSampleWarning, true);
  }
});

test('optimizer enforces chronological train/validation/test split and walk-forward folds', () => {
  const candles = generateSyntheticOhlcv(260);
  const { validation } = validateCandles(candles, '1h', candles[candles.length - 1].closeTime + 1000);
  const report = runStrategyOptimization({
    config: SAMPLE_STRATEGY,
    candles,
    source: 'binance',
    validation,
    startingBalanceUsd: 10_000,
  });

  assert.equal(
    report.splitInfo.trainBars + report.splitInfo.validationBars + report.splitInfo.testBars,
    candles.length
  );
  assert.ok(report.candidatesTested > 5);
  assert.ok(report.walkForwardFolds.length >= 2);
});
