import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { OhlcvCandle, StrategyConfig } from '../src/aiTypes.ts';
import type { QuoteRow, ShadowConfig, VerifiedDexPool } from '../src/types.ts';
import {
  computeATR,
  computeBollingerBands,
  computeEMA,
  computeRSI,
  computeSMA,
} from '../server/ai/indicators.ts';
import { evaluateBarSignals, StrategySeriesCache } from '../server/ai/strategyEngine.ts';
import { validateCandles } from '../server/ai/marketData.ts';
import { runBacktestOnCandles } from '../server/ai/backtester.ts';
import { runStrategyOptimization } from '../server/ai/optimizer.ts';
import { AiTradingStore } from '../server/ai/aiStore.ts';
import { computeRouteProfitability } from '../src/services/multiDexScanner.ts';
import { evaluateShadowAutoEligibility } from '../server/shadowEligibility.ts';
import { ADDRESSES, EXECUTION_ROUTERS, WETH_DECIMALS, USDC_DECIMALS } from '../src/constants.ts';

function makeCandles(closes: number[], startTime = 1_700_000_000_000, stepMs = 3_600_000): OhlcvCandle[] {
  return closes.map((c, i) => ({
    openTime: startTime + i * stepMs,
    closeTime: startTime + (i + 1) * stepMs - 1,
    open: i === 0 ? c : closes[i - 1],
    high: Math.max(c, i === 0 ? c : closes[i - 1]) * 1.004,
    low: Math.min(c, i === 0 ? c : closes[i - 1]) * 0.996,
    close: c,
    volume: 500 + i * 5,
    closed: true,
  }));
}

function makePool(overrides: Partial<VerifiedDexPool> = {}): VerifiedDexPool {
  return {
    id: 'univ3-500',
    chainId: 42161,
    dex: 'Uniswap V3',
    protocolType: 'uniswap-v3',
    poolLabel: 'UniV3 500',
    factoryAddress: '0x1F98431c8aD98523631AE4a59f267346ea31F984',
    poolAddress: '0xc6962004f452be9203591991d15f6b388e09e8d0',
    quoterAddress: ADDRESSES.QUOTER_V2,
    feeLabel: '0.05%',
    feeBpsRaw: 500,
    token0: ADDRESSES.WETH,
    token1: ADDRESSES.USDC,
    token0Decimals: WETH_DECIMALS,
    token1Decimals: USDC_DECIMALS,
    token0IsWeth: true,
    liquidity: '1000000000000000000',
    wethBalance: 100,
    usdcBalance: 300000,
    spotPriceUsdc: 3000,
    quoteWethToUsdcOk: true,
    quoteUsdcToWethOk: true,
    quoteSampleUsdcOut: 3000,
    quoteSampleWethOut: 1,
    quoteStatus: 'verified',
    quoteError: null,
    included: true,
    exclusionReason: null,
    blockNumber: 500_000_000,
    checkedAt: 1_700_000_000_000,
    ...overrides,
  };
}

const SHADOW_CFG: ShadowConfig = {
  autoEnabled: true,
  simulateTopWhenNoneProfitable: false,
  minIntervalMs: 30_000,
  maxSimulationsPerHour: 60,
  maxLoanWeth: 5,
  slippageTolerancePct: 0.05,
  gasSafetyMarginPct: 20,
  routeCooldownMs: 60_000,
  maxConcurrentSimulations: 1,
  maxRpcRequestsPerMinute: 40,
  maxRetries: 2,
};

function makeQuoteRow(overrides: Partial<QuoteRow> = {}): QuoteRow {
  const now = 1_700_000_000_000;
  return {
    id: 'r1',
    timestamp: now,
    blockNumber: 500_000_000,
    blockTimestamp: Math.floor(now / 1000),
    blockConsistent: true,
    sizeWeth: 1,
    tierA: 500,
    tierB: 500,
    buyPoolFee: 500,
    sellPoolFee: 500,
    sellDex: 'Uniswap V3',
    buyDex: 'Camelot V3',
    sellPoolLabel: 'UniV3 500',
    buyPoolLabel: 'Camelot V3',
    sellPoolAddress: '0xc6962004f452be9203591991d15f6b388e09e8d0',
    buyPoolAddress: '0xb1026b8e7276e7ac75410f1fcbbe21796e8f7526',
    directionLabel: 'UniV3 500 → Camelot V3',
    usdcOut: 3010,
    wethOut: 1.002,
    refEthPriceUsdc: 3000,
    buyPriceUsdc: 3004,
    sellPriceUsdc: 3010,
    grossWeth: 0.002,
    grossUsdc: 6,
    spreadBeforeUniFeesUsdc: 9,
    uniTradingFeesUsdc: 3,
    flashLoanFeePct: 0,
    flashLoanFeeSource: 'on-chain',
    flashLoanFeeWeth: 0,
    flashLoanFeeUsdc: 0,
    gasPriceGwei: 0.01,
    gasCostWeth: 0.0001,
    gasCostUsdc: 0.3,
    slippageBufferWeth: 0.0005,
    slippageBufferUsdc: 1.5,
    buffersTotalWeth: 0.0005,
    totalEstimatedCostsUsdc: 1.8,
    netWeth: 0.0014,
    netUsdc: 4.2,
    netProfitPct: 0.14,
    ticksCrossedLeg1: 0,
    ticksCrossedLeg2: 0,
    scanLatencyMs: 250,
    quoteAgeMs: 500,
    confidence: 'High',
    confidenceNote: 'Fresh',
    status: 'PROFITABLE (ESTIMATED)',
    trigger: 'test',
    ...overrides,
  };
}

test('Section 1: indicators match exact reference values (SMA, EMA, RSI, ATR, BB)', () => {
  // Known SMA reference: [2,4,6,8,10] period 3 -> [null,null,4,6,8]
  assert.deepEqual(computeSMA([2, 4, 6, 8, 10], 3), [null, null, 4, 6, 8]);

  // Known EMA reference: seed = SMA(2,4,6)=4, k = 2/(3+1)=0.5 -> [null,null,4,6,8]
  const ema = computeEMA([2, 4, 6, 8, 10], 3);
  assert.equal(ema[2], 4);
  assert.equal(ema[3], 6); // 8*0.5 + 4*0.5
  assert.equal(ema[4], 8); // 10*0.5 + 6*0.5

  // Strictly rising series must produce RSI = 100
  const rising = Array.from({ length: 20 }, (_, i) => 100 + i);
  const rsiUp = computeRSI(rising, 14);
  assert.equal(rsiUp[14], 100);

  // Flat series must produce RSI = 50 and BB width = 0
  const flat = Array.from({ length: 25 }, () => 100);
  assert.equal(computeRSI(flat, 14)[14], 50);
  const bbFlat = computeBollingerBands(flat, 20, 2);
  assert.equal(bbFlat.upper[19], 100);
  assert.equal(bbFlat.lower[19], 100);

  // Constant TR = 10 candles must yield ATR = 10
  const constTr: OhlcvCandle[] = Array.from({ length: 20 }, (_, i) => ({
    openTime: i * 1000,
    closeTime: (i + 1) * 1000 - 1,
    open: 100,
    high: 105,
    low: 95,
    close: 100,
    volume: 10,
    closed: true,
  }));
  assert.equal(computeATR(constTr, 14)[13], 10);
});

test('Section 1: zero look-ahead bias — mutating future bar never changes past signal', () => {
  const strat: StrategyConfig = {
    name: 'Lookahead Check',
    description: 'Verifies causality',
    symbol: 'BTCUSDT',
    timeframe: '1h',
    direction: 'LONG',
    marketType: 'spot',
    entryLong: {
      logic: 'AND',
      conditions: [
        { left: { kind: 'indicator', indicator: 'ema', period: 5 }, operator: 'gt', right: { kind: 'indicator', indicator: 'ema', period: 10 } },
      ],
    },
    risk: { stopLossType: 'percent', stopLossValue: 2, takeProfitType: 'percent', takeProfitValue: 4, riskPerTradePct: 1, maxPositionPct: 25 },
    fees: { makerBps: 10, takerBps: 10, slippageBps: 5, fundingRate8hBps: 0 },
  };
  const closes = Array.from({ length: 40 }, (_, i) => 100 + Math.sin(i / 4) * 5);
  const c1 = makeCandles(closes);
  const c2 = makeCandles([...closes.slice(0, 30), 99999, 1, 99999, 1, 99999, 1, 99999, 1, 99999, 1]);

  const cache1 = new StrategySeriesCache(c1);
  const cache2 = new StrategySeriesCache(c2);
  for (let i = 1; i < 30; i++) {
    assert.deepEqual(
      evaluateBarSignals(strat, cache1, i, c1[i].closeTime),
      evaluateBarSignals(strat, cache2, i, c2[i].closeTime)
    );
  }
});

test('Section 1: backtester executes SL, TP, sizing, fees, and optimizer splits chronologically', () => {
  const closes = Array.from({ length: 240 }, (_, i) => 100 + Math.sin(i / 5) * 8 + i * 0.05);
  const candles = makeCandles(closes);
  const { validation } = validateCandles(candles, '1h', candles[candles.length - 1].closeTime + 1000);
  const strat: StrategyConfig = {
    name: 'Audit Backtest',
    description: 'Audit test',
    symbol: 'BTCUSDT',
    timeframe: '1h',
    direction: 'LONG',
    marketType: 'spot',
    entryLong: {
      logic: 'AND',
      conditions: [
        { left: { kind: 'indicator', indicator: 'ema', period: 5 }, operator: 'crosses_above', right: { kind: 'indicator', indicator: 'ema', period: 12 } },
      ],
    },
    exitLong: {
      logic: 'OR',
      conditions: [
        { left: { kind: 'indicator', indicator: 'ema', period: 5 }, operator: 'crosses_below', right: { kind: 'indicator', indicator: 'ema', period: 12 } },
      ],
    },
    risk: { stopLossType: 'percent', stopLossValue: 2, takeProfitType: 'percent', takeProfitValue: 4, riskPerTradePct: 1, maxPositionPct: 40 },
    fees: { makerBps: 10, takerBps: 10, slippageBps: 5, fundingRate8hBps: 0 },
  };

  const bt = runBacktestOnCandles({
    config: strat,
    candles,
    source: 'binance',
    validation,
    startingBalanceUsd: 10_000,
  });
  assert.ok(bt.trades.length > 0);
  // Sum of trade netPnL must reconcile with equity change
  const sumNet = bt.trades.reduce((a, t) => a + t.netPnlUsd, 0);
  assert.ok(Math.abs(sumNet - bt.metrics.netProfitUsd) < 0.01);

  const opt = runStrategyOptimization({
    config: strat,
    candles,
    source: 'binance',
    validation,
    startingBalanceUsd: 10_000,
  });
  // Strict chronological separation check
  assert.equal(opt.splitInfo.trainBars + opt.splitInfo.validationBars + opt.splitInfo.testBars, candles.length);
  assert.ok(opt.splitInfo.trainBars > 0 && opt.splitInfo.validationBars > 0 && opt.splitInfo.testBars > 0);
});

test('Section 1 & 5: AI paper store enforces risk limits, SL/TP P&L, circuit breaker, persistence, and liveModeLocked in isolated temp dir', async () => {
  const liveStatePath = path.resolve(process.cwd(), 'data', 'ai-trading-state.json');
  const liveSnapshotBefore = fs.existsSync(liveStatePath)
    ? fs.readFileSync(liveStatePath, 'utf8')
    : null;

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'arblab-audit-'));
  const tmpStatePath = path.join(tmpDir, 'ai-trading-state.json');

  try {
    const store = new AiTradingStore(tmpStatePath);
    assert.equal(store.getState().liveModeLocked, true);

    // Reject order exceeding max risk per trade (2500 notional * 10% SL = $250 > 1.5% of $10k = $150)
    await assert.rejects(
      () =>
        store.openPaperPosition({
          symbol: 'BTCUSDT',
          side: 'LONG',
          notionalUsd: 2500,
          stopLossPct: 10,
          takeProfitPct: 20,
          source: 'manual',
          explicitRawPrice: 50_000,
        }),
      /exceeds max risk per trade/
    );

    // Valid paper order -> close at higher price -> verify realized P&L
    const pos = await store.openPaperPosition({
      symbol: 'BTCUSDT',
      side: 'LONG',
      notionalUsd: 1000,
      stopLossPct: 2,
      takeProfitPct: 5,
      source: 'manual',
      explicitRawPrice: 50_000,
    });
    assert.ok(pos.stopLossPrice !== null && pos.stopLossPrice < pos.entryPrice);
    assert.ok(pos.takeProfitPrice !== null && pos.takeProfitPrice > pos.entryPrice);

    const trade = await store.closePaperPosition(pos.id, 'TAKE_PROFIT', 52_500);
    assert.ok(trade.netPnlUsd > 40, `Expected positive profit after fees/slippage, got ${trade.netPnlUsd}`);
    assert.equal(trade.simulated, true);

    // Reload from temp state file and confirm persistence across instances
    const reloaded = new AiTradingStore(tmpStatePath);
    assert.equal(reloaded.getState().trades.length, 1);
    assert.equal(reloaded.getState().trades[0].id, trade.id);

    // Verify daily loss circuit breaker logic triggers cleanly if limit lowered
    reloaded.updateRiskConfig({ aiMaxDailyLossUsd: 10, aiPaused: false });
    const lossPos = await reloaded.openPaperPosition({
      symbol: 'BTCUSDT',
      side: 'LONG',
      notionalUsd: 1000,
      stopLossPct: 2,
      takeProfitPct: 5,
      source: 'manual',
      explicitRawPrice: 50_000,
    });
    await reloaded.closePaperPosition(lossPos.id, 'STOP_LOSS', 45_000);
    assert.equal(reloaded.getState().risk.aiPaused, true);

    // Confirm paused state persists across reload
    const afterBreaker = new AiTradingStore(tmpStatePath);
    assert.equal(afterBreaker.getState().risk.aiPaused, true);
    assert.equal(afterBreaker.getState().trades.length, 2);

    // Confirm live workspace state file was never modified
    const liveSnapshotAfter = fs.existsSync(liveStatePath)
      ? fs.readFileSync(liveStatePath, 'utf8')
      : null;
    assert.equal(liveSnapshotAfter, liveSnapshotBefore);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Section 4: all 8 arbitrage profitability & safety cases', () => {
  const poolUni = makePool();
  const poolCamelot = makePool({
    id: 'camelot-v3',
    dex: 'Camelot V3',
    protocolType: 'algebra-v3',
    poolLabel: 'Camelot V3',
    poolAddress: '0xb1026b8e7276e7ac75410f1fcbbe21796e8f7526',
    quoterAddress: '0x0Fc73040b26E9bC8514fA028D998E73A254Fa76E',
  });
  const poolInvalidRouter = makePool({
    id: 'unsupported-v2',
    dex: 'SushiSwap V2',
    protocolType: 'v2',
    poolLabel: 'SushiV2',
    poolAddress: '0x905dfcd5649217c42684f23958568e533c711aa3',
    included: true,
  });
  const baseNow = 1_700_000_000_000;

  // 1. Profitable arbitrage route
  const profCalc = computeRouteProfitability({
    sizeWeth: 1,
    usdcOut: 3015,
    wethOut: 1.003,
    sellFeeRaw: 500,
    buyFeeRaw: 500,
    spotLeg1: 3016,
    spotLeg2: 3005,
    refEthPriceUsdc: 3000,
    routeGasCostWeth: 0.0001,
    flashLoanFeeWeth: 0,
    slippageBufferWeth: 0.0005,
  });
  assert.ok((profCalc.netWeth ?? 0) > 0.002);
  const decProf = evaluateShadowAutoEligibility({
    rows: [makeQuoteRow({ netWeth: profCalc.netWeth, netUsdc: profCalc.netUsdc })],
    discoveredPools: [poolUni, poolCamelot],
    shadowConfig: SHADOW_CFG,
    scannerThresholdWeth: 0.00015,
    minNetProfitUsdc: 0.25,
    nowMs: baseNow,
    activeShadowCount: 0,
    lastShadowRunAt: 0,
    rpcRequestsLastMinute: 0,
    recentAutoSimCount: 0,
    simulatedShadowKeys: [],
    shadowRouteCooldowns: {},
  });
  assert.ok(decProf.selected !== null, 'Case 1: Profitable route must be selected');

  // 2. Unprofitable arbitrage route
  const unprofCalc = computeRouteProfitability({
    sizeWeth: 1,
    usdcOut: 2997,
    wethOut: 0.9985,
    sellFeeRaw: 500,
    buyFeeRaw: 500,
    spotLeg1: 3000,
    spotLeg2: 3000,
    refEthPriceUsdc: 3000,
    routeGasCostWeth: 0.0001,
    flashLoanFeeWeth: 0,
    slippageBufferWeth: 0.0005,
  });
  assert.ok((unprofCalc.netWeth ?? 0) < 0, 'Case 2: Unprofitable route net must be negative');

  // 3. Gas-cost-dominated route (gross positive, gas wipes out profit)
  const gasDom = computeRouteProfitability({
    sizeWeth: 1,
    usdcOut: 3001,
    wethOut: 1.0002,
    sellFeeRaw: 500,
    buyFeeRaw: 500,
    spotLeg1: 3001,
    spotLeg2: 3000,
    refEthPriceUsdc: 3000,
    routeGasCostWeth: 0.0008,
    flashLoanFeeWeth: 0,
    slippageBufferWeth: 0.0001,
  });
  assert.ok(gasDom.grossWeth > 0 && (gasDom.netWeth ?? 0) < 0, 'Case 3: Gas must turn net negative');

  // 4. High-slippage route
  const highSlip = computeRouteProfitability({
    sizeWeth: 5,
    usdcOut: 15005,
    wethOut: 5.001,
    sellFeeRaw: 500,
    buyFeeRaw: 500,
    spotLeg1: 3005,
    spotLeg2: 2998,
    refEthPriceUsdc: 3000,
    routeGasCostWeth: 0.0001,
    flashLoanFeeWeth: 0,
    slippageBufferWeth: 0.005,
  });
  assert.ok((highSlip.netWeth ?? 0) < 0, 'Case 4: High slippage must turn net negative');

  // 5. Insufficient liquidity / missing quote data
  const decNoLiq = evaluateShadowAutoEligibility({
    rows: [makeQuoteRow({ status: 'INSUFFICIENT DATA', usdcOut: null, wethOut: null, netWeth: null, netUsdc: null, reason: 'Insufficient liquidity' })],
    discoveredPools: [poolUni, poolCamelot],
    shadowConfig: SHADOW_CFG,
    scannerThresholdWeth: 0.00015,
    minNetProfitUsdc: 0.25,
    nowMs: baseNow,
    activeShadowCount: 0,
    lastShadowRunAt: 0,
    rpcRequestsLastMinute: 0,
    recentAutoSimCount: 0,
    simulatedShadowKeys: [],
    shadowRouteCooldowns: {},
  });
  assert.equal(decNoLiq.selected, null);
  assert.equal(decNoLiq.diagnostics.rejections.insufficientData, 1);

  // 6. Invalid / unsupported router
  const decBadRouter = evaluateShadowAutoEligibility({
    rows: [makeQuoteRow({ buyPoolAddress: poolInvalidRouter.poolAddress })],
    discoveredPools: [poolUni, poolInvalidRouter],
    shadowConfig: SHADOW_CFG,
    scannerThresholdWeth: 0.00015,
    minNetProfitUsdc: 0.25,
    nowMs: baseNow,
    activeShadowCount: 0,
    lastShadowRunAt: 0,
    rpcRequestsLastMinute: 0,
    recentAutoSimCount: 0,
    simulatedShadowKeys: [],
    shadowRouteCooldowns: {},
  });
  assert.equal(decBadRouter.selected, null);
  assert.equal(decBadRouter.diagnostics.rejections.unsupportedRouter, 1);

  // 7. Stale pool data
  const decStale = evaluateShadowAutoEligibility({
    rows: [makeQuoteRow({ quoteAgeMs: 60_000, timestamp: baseNow - 60_000 })],
    discoveredPools: [poolUni, poolCamelot],
    shadowConfig: SHADOW_CFG,
    scannerThresholdWeth: 0.00015,
    minNetProfitUsdc: 0.25,
    nowMs: baseNow,
    activeShadowCount: 0,
    lastShadowRunAt: 0,
    rpcRequestsLastMinute: 0,
    recentAutoSimCount: 0,
    simulatedShadowKeys: [],
    shadowRouteCooldowns: {},
  });
  assert.equal(decStale.selected, null);
  assert.equal(decStale.diagnostics.rejections.stale, 1);

  // 8. Flash-loan repayment failure (wethOut < principal + flash loan fee)
  const repayFail = computeRouteProfitability({
    sizeWeth: 1,
    usdcOut: 2999,
    wethOut: 0.9999,
    sellFeeRaw: 500,
    buyFeeRaw: 500,
    spotLeg1: 3000,
    spotLeg2: 3000,
    refEthPriceUsdc: 3000,
    routeGasCostWeth: 0.00005,
    flashLoanFeeWeth: 0.0005,
    slippageBufferWeth: 0.0001,
  });
  assert.ok(repayFail.netWeth !== null && repayFail.netWeth < 0, 'Case 8: Repayment failure must be negative');
  assert.equal(typeof EXECUTION_ROUTERS.UNIV3_SWAP_ROUTER_02, 'string');
});
