import test from 'node:test';
import assert from 'node:assert/strict';
import {
  computeRouteProfitability,
  resolveRouteGasEstimate,
  sqrtPriceX96ToUsdcPerWeth,
} from '../src/services/multiDexScanner.ts';
import {
  evaluateShadowAutoEligibility,
  makeShadowDedupKey,
  makeShadowRouteId,
} from '../server/shadowEligibility.ts';
import type { QuoteRow, ShadowConfig, VerifiedDexPool } from '../src/types.ts';

function encodeSqrtPriceX96(priceRaw: number): bigint {
  const scaled = Math.sqrt(priceRaw) * 2 ** 96;
  return BigInt(Math.round(scaled));
}

test('sqrtPriceX96ToUsdcPerWeth handles token ordering and decimals accurately', () => {
  // WETH (18 dec) as token0, USDC (6 dec) as token1, target = 1560 USDC per WETH
  const targetPrice = 1560;
  const rawPriceWeth0 = targetPrice / 10 ** (18 - 6);
  const sqrtWeth0 = encodeSqrtPriceX96(rawPriceWeth0);
  const computed0 = sqrtPriceX96ToUsdcPerWeth(sqrtWeth0, true, 18, 6);
  assert.ok(computed0 !== null);
  assert.ok(Math.abs(computed0 - targetPrice) < 0.01, `got ${computed0}`);

  // USDC (6 dec) as token0, WETH (18 dec) as token1 (reversed ordering)
  const rawPriceUsdc0 = 10 ** (18 - 6) / targetPrice;
  const sqrtUsdc0 = encodeSqrtPriceX96(rawPriceUsdc0);
  const computed1 = sqrtPriceX96ToUsdcPerWeth(sqrtUsdc0, false, 18, 6);
  assert.ok(computed1 !== null);
  assert.ok(Math.abs(computed1 - targetPrice) < 0.01, `got ${computed1}`);

  // Same decimals (18/18, e.g. WETH/wstETH ~1.18)
  const sqrtSameDec = encodeSqrtPriceX96(1.18);
  const sameDecPrice = sqrtPriceX96ToUsdcPerWeth(sqrtSameDec, true, 18, 18);
  assert.ok(sameDecPrice !== null);
  assert.ok(Math.abs(sameDecPrice - 1.18) < 1e-4);

  // Zero / negative sqrtPriceX96 returns null
  assert.equal(sqrtPriceX96ToUsdcPerWeth(0n, true, 18, 6), null);
  assert.equal(sqrtPriceX96ToUsdcPerWeth(-10n, true, 18, 6), null);
});

test('resolveRouteGasEstimate labels actual winning gas source without double-counting L1 gas', () => {
  const now = 1_800_000_000_000;
  const gasPriceWei = 20_000_000n; // 0.02 gwei

  // 1. Fresh shadow measurement ABOVE configured floor -> shadow-measured
  const sHigh = resolveRouteGasEstimate({
    configuredGasUnits: 600_000,
    sizeWeth: 0.05,
    sellPoolLabel: 'UniV3 500',
    buyPoolLabel: 'Camelot V3',
    leg1GasEstimate: 130_000,
    leg2GasEstimate: 140_000,
    lastMeasuredGasByRoute: {
      '0.05:UniV3 500->Camelot V3': {
        estimatedGasWithMargin: 713_200,
        updatedAt: now - 30_000,
        blockNumber: 100,
      },
    },
    gasPriceWei,
    nowMs: now,
  });
  assert.equal(sHigh.routeGasUnitsUsed, 713_200);
  assert.equal(sHigh.gasSource, 'shadow-measured');
  assert.equal(sHigh.shadowMeasurementIsFresh, true);
  assert.ok(Math.abs((sHigh.routeGasCostWeth ?? 0) - 713_200 * 2e-11) < 1e-12);

  // 2. Fresh shadow measurement BELOW configured floor -> floor wins, label MUST be configured-estimate
  const sLow = resolveRouteGasEstimate({
    configuredGasUnits: 600_000,
    sizeWeth: 0.05,
    sellPoolLabel: 'UniV3 500',
    buyPoolLabel: 'Camelot V3',
    leg1GasEstimate: 130_000,
    leg2GasEstimate: 140_000,
    lastMeasuredGasByRoute: {
      '0.05:UniV3 500->Camelot V3': {
        estimatedGasWithMargin: 540_000,
        updatedAt: now - 30_000,
        blockNumber: 100,
      },
    },
    gasPriceWei,
    nowMs: now,
  });
  assert.equal(sLow.routeGasUnitsUsed, 600_000);
  assert.equal(sLow.gasSource, 'configured-estimate');

  // 3. Stale (>5 min) and future-dated shadow measurements are ignored
  for (const badUpdatedAt of [now - 6 * 60_000, now + 10_000, 0, Number.NaN]) {
    const staleRes = resolveRouteGasEstimate({
      configuredGasUnits: 600_000,
      sizeWeth: 0.05,
      sellPoolLabel: 'UniV3 500',
      buyPoolLabel: 'Camelot V3',
      leg1GasEstimate: 130_000,
      leg2GasEstimate: 140_000,
      lastMeasuredGasByRoute: {
        '0.05:UniV3 500->Camelot V3': {
          estimatedGasWithMargin: 900_000,
          updatedAt: badUpdatedAt,
          blockNumber: 100,
        },
      },
      gasPriceWei,
      nowMs: now,
    });
    assert.equal(staleRes.shadowMeasurementIsFresh, false);
    assert.equal(staleRes.routeGasUnitsUsed, 600_000);
    assert.equal(staleRes.gasSource, 'configured-estimate');
  }

  // 4. Quoter sum above floor: both legs -> quoter-measured; one leg -> mixed
  const qBoth = resolveRouteGasEstimate({
    configuredGasUnits: 400_000,
    sizeWeth: 1,
    sellPoolLabel: 'UniV3 500',
    buyPoolLabel: 'SushiV3 500',
    leg1GasEstimate: 250_000,
    leg2GasEstimate: 260_000,
    lastMeasuredGasByRoute: {},
    gasPriceWei,
    nowMs: now,
  });
  assert.equal(qBoth.routeGasUnitsUsed, 510_000);
  assert.equal(qBoth.gasSource, 'quoter-measured');

  const qOne = resolveRouteGasEstimate({
    configuredGasUnits: 200_000,
    sizeWeth: 1,
    sellPoolLabel: 'UniV3 500',
    buyPoolLabel: 'Camelot V3',
    leg1GasEstimate: 250_000,
    leg2GasEstimate: null,
    lastMeasuredGasByRoute: {},
    gasPriceWei,
    nowMs: now,
  });
  assert.equal(qOne.routeGasUnitsUsed, 250_000);
  assert.equal(qOne.gasSource, 'mixed');

  // 5. Missing gas price -> null cost (fail safe)
  const noGas = resolveRouteGasEstimate({
    configuredGasUnits: 600_000,
    sizeWeth: 0.05,
    sellPoolLabel: 'UniV3 500',
    buyPoolLabel: 'Camelot V3',
    leg1GasEstimate: null,
    leg2GasEstimate: null,
    lastMeasuredGasByRoute: {},
    gasPriceWei: null,
    nowMs: now,
  });
  assert.equal(noGas.routeGasCostWeth, null);
});

test('computeRouteProfitability reconciles exactly without double-counting DEX swap fees', () => {
  const res = computeRouteProfitability({
    sizeWeth: 0.05,
    usdcOut: 78.153769,
    wethOut: 0.04996659,
    sellFeeRaw: 100, // 0.01% (Camelot V3)
    buyFeeRaw: 500,  // 0.05% (PancakeV3 500)
    spotLeg1: 1563.3,
    spotLeg2: 1563.25,
    refEthPriceUsdc: 1563.31,
    routeGasCostWeth: 0.00001202,
    flashLoanFeeWeth: 0,
    slippageBufferWeth: 0.000025,
  });

  assert.equal(res.allCostsKnown, true);
  assert.ok(res.totalEstimatedCostsUsdc !== null && res.netUsdc !== null);

  // Exact reconciliation: grossUsdc - totalEstimatedCostsUsdc === netUsdc
  const diff = Math.abs(res.grossUsdc - res.totalEstimatedCostsUsdc - res.netUsdc);
  assert.ok(diff < 1e-12, `reconciliation diff ${diff}`);

  // Informational embedded fee identity: spreadBeforeUniFeesUsdc - uniTradingFeesUsdc === grossUsdc
  const feeIdentityDiff = Math.abs(
    res.spreadBeforeUniFeesUsdc - res.uniTradingFeesUsdc - res.grossUsdc
  );
  assert.ok(feeIdentityDiff < 1e-12, `fee identity diff ${feeIdentityDiff}`);

  // Non-zero Balancer flash-loan fee must be deducted exactly once
  const withFlashFee = computeRouteProfitability({
    sizeWeth: 1,
    usdcOut: 1560,
    wethOut: 1.001,
    sellFeeRaw: 500,
    buyFeeRaw: 500,
    spotLeg1: 1561,
    spotLeg2: 1559,
    refEthPriceUsdc: 1560,
    routeGasCostWeth: 0.00002,
    flashLoanFeeWeth: 0.0005, // 0.05% override
    slippageBufferWeth: 0.0005,
  });
  assert.ok(withFlashFee.netWeth !== null);
  assert.ok(Math.abs(withFlashFee.netWeth - (0.001 - 0.0005 - 0.00002 - 0.0005)) < 1e-12);
  assert.ok(withFlashFee.totalEstimatedCostsUsdc !== null && withFlashFee.netUsdc !== null);
  assert.ok(
    Math.abs(withFlashFee.grossUsdc - withFlashFee.totalEstimatedCostsUsdc - withFlashFee.netUsdc) < 1e-12
  );

  // Missing gas or flash fee -> allCostsKnown=false and netWeth=null
  const missingGas = computeRouteProfitability({
    sizeWeth: 0.05,
    usdcOut: 78,
    wethOut: 0.0501,
    sellFeeRaw: 100,
    buyFeeRaw: 500,
    spotLeg1: 1560,
    spotLeg2: 1560,
    refEthPriceUsdc: 1560,
    routeGasCostWeth: null,
    flashLoanFeeWeth: 0,
    slippageBufferWeth: 0.000025,
  });
  assert.equal(missingGas.allCostsKnown, false);
  assert.equal(missingGas.netWeth, null);
  assert.equal(missingGas.totalEstimatedCostsUsdc, null);
});

test('evaluateShadowAutoEligibility records per-route rejections and falls through blocked #1 routes', () => {
  const now = 1_800_000_000_000;
  const cfg: ShadowConfig = {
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

  const makePool = (dex: string, label: string, addr: string, fee: number): VerifiedDexPool => ({
    id: label,
    chainId: 42161,
    dex,
    protocolType: dex === 'Camelot V3' ? 'algebra-v3' : 'uniswap-v3',
    poolLabel: label,
    factoryAddress: '0x1111111111111111111111111111111111111111',
    poolAddress: addr,
    quoterAddress: '0x2222222222222222222222222222222222222222',
    feeLabel: String(fee),
    feeBpsRaw: fee,
    token0: '0x82aF49447D8a07e3bd95BD0d56f35241523fBab1',
    token1: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831',
    token0Decimals: 18,
    token1Decimals: 6,
    token0IsWeth: true,
    liquidity: '1000000',
    wethBalance: 100,
    usdcBalance: 150000,
    spotPriceUsdc: 1560,
    quoteWethToUsdcOk: true,
    quoteUsdcToWethOk: true,
    quoteSampleUsdcOut: 1560,
    quoteSampleWethOut: 1,
    quoteStatus: 'verified',
    quoteError: null,
    included: true,
    exclusionReason: null,
    blockNumber: 100,
    checkedAt: now,
  });

  const pools = [
    makePool('Uniswap V3', 'UniV3 500', '0xC6962004f452bE9203591991D15f6b388e09E8D0', 500),
    makePool('Camelot V3', 'Camelot V3', '0xB1026b8e7276e7AC75410F1fcbbe21796e8f7526', 100),
  ];

  const makeRow = (overrides: Partial<QuoteRow>): QuoteRow => ({
    id: 'r',
    timestamp: now - 1000,
    blockNumber: 536000000,
    blockTimestamp: Math.floor((now - 1000) / 1000),
    l1BlockNumber: 26700000,
    blockConsistent: true,
    sizeWeth: 0.5,
    tierA: 500,
    tierB: 100,
    buyPoolFee: 100,
    sellPoolFee: 500,
    sellDex: 'Uniswap V3',
    buyDex: 'Camelot V3',
    sellPoolLabel: 'UniV3 500',
    buyPoolLabel: 'Camelot V3',
    sellPoolAddress: pools[0].poolAddress,
    buyPoolAddress: pools[1].poolAddress,
    isCrossDex: true,
    directionLabel: 'Buy Camelot V3 → Sell UniV3 500',
    usdcOut: 780,
    wethOut: 0.5005,
    refEthPriceUsdc: 1560,
    buyPriceUsdc: 1559,
    sellPriceUsdc: 1560,
    grossWeth: 0.0005,
    grossUsdc: 0.78,
    spreadBeforeUniFeesUsdc: 1.25,
    uniTradingFeesUsdc: 0.47,
    flashLoanFeePct: 0,
    flashLoanFeeSource: 'on-chain',
    flashLoanFeeWeth: 0,
    flashLoanFeeUsdc: 0,
    gasPriceGwei: 0.02,
    gasCostWeth: 0.000012,
    gasCostUsdc: 0.01872,
    slippageBufferWeth: 0.00025,
    slippageBufferUsdc: 0.39,
    buffersTotalWeth: 0.00025,
    totalEstimatedCostsUsdc: 0.40872,
    netWeth: 0.000238,
    netUsdc: 0.37128,
    netProfitPct: 0.0476,
    ticksCrossedLeg1: 0,
    ticksCrossedLeg2: 0,
    gasUnitsUsed: 600000,
    gasSource: 'configured-estimate',
    scanLatencyMs: 500,
    quoteAgeMs: 1000,
    confidence: 'High',
    confidenceNote: 'ok',
    status: 'PROFITABLE (ESTIMATED)',
    trigger: 'test',
    ...overrides,
  });

  // Blocked #1 (maxLoan), #2 (duplicate), #3 (cooldown) -> selects #4 and populates per-route details
  const r1 = makeRow({ id: 'big', sizeWeth: 10, netUsdc: 5.0, netWeth: 0.0032 });
  const r2 = makeRow({ id: 'dup', sizeWeth: 1, netUsdc: 2.0, netWeth: 0.00128 });
  const r3 = makeRow({ id: 'cool', sizeWeth: 0.25, netUsdc: 1.0, netWeth: 0.00064 });
  const r4 = makeRow({ id: 'ok', sizeWeth: 0.1, netUsdc: 0.4, netWeth: 0.00026 });
  const d = evaluateShadowAutoEligibility({
    rows: [r1, r2, r3, r4],
    discoveredPools: pools,
    shadowConfig: cfg,
    scannerThresholdWeth: 0.00015,
    minNetProfitUsdc: 0.1,
    nowMs: now,
    activeShadowCount: 0,
    lastShadowRunAt: 0,
    rpcRequestsLastMinute: 0,
    recentAutoSimCount: 0,
    simulatedShadowKeys: [makeShadowDedupKey(r2)],
    shadowRouteCooldowns: { [makeShadowRouteId(r3)]: now - 5_000 },
  });

  assert.equal(d.selected?.id, 'ok');
  assert.ok(Array.isArray(d.diagnostics.routeRejections));
  assert.equal(d.diagnostics.routeRejections?.length, 4);
  assert.equal(d.diagnostics.routeRejections?.[0].reasonCode, 'exceeds_max_loan');
  assert.equal(d.diagnostics.routeRejections?.[1].reasonCode, 'duplicate');
  assert.equal(d.diagnostics.routeRejections?.[2].reasonCode, 'cooldown');
  assert.equal(d.diagnostics.routeRejections?.[3].reasonCode, 'eligible');
});
