import crypto from 'node:crypto';
import type { ExchangeSource, MarketInstrumentType, MarketInterval, MarketKlinesResponse, MarketRegime, OhlcvCandle } from '../../../src/aiTypes.ts';
import type { AdaptiveEnsembleConfig, ValidationVerdict } from '../../../src/adaptiveTypes.ts';
import type {
  MakerSimConfig,
  RealisticMakerCostModel,
  ScalpBacktestResult,
  ScalpComparisonReport,
  ScalpConfig,
  ScalpDailyPnlPoint,
  ScalpExecutionMode,
  ScalpExecutionModelLabel,
  ScalpFrequencyMetrics,
  ScalpFundingStatus,
  ScalpGateCheck,
  ScalpInterval,
  ScalpMatrixCell,
  ScalpMatrixReport,
  ScalpOptimizationReport,
  ScalpRegimeBreakdownRow,
  ScalpRejectionStats,
  ScalpRoundTripCostBreakdown,
  ScalpSignalCandidate,
  ScalpStyle,
  ScalpStyleBreakdownRow,
  ScalpTargetOptimizationRow,
  ScalpTradeRecord,
} from '../../../src/scalpTypes.ts';
import { SCALP_TARGET_GRID } from '../../../src/scalpTypes.ts';
import {
  assertPerpetualMarketData,
  fetchFuturesKlines,
  type FuturesKlinesResponse,
  type HistoricalFundingRate,
} from '../futuresMarketData.ts';
import { buildIndicatorSeries, computeATR, computeEMA, computeRSI, computeSMA } from '../indicators.ts';
import { INTERVAL_MS, normalizeSymbol } from '../marketData.ts';
import { createDefaultAdaptiveConfig } from './defaults.ts';
import { runAdaptiveBacktest } from './ensembleEngine.ts';
import { buildCausalRegimeSeries } from './regimeDetector.ts';

export function createDefaultScalpConfig(overrides: Partial<ScalpConfig> = {}): ScalpConfig {
  const base: ScalpConfig = {
    version: 1,
    name: 'Arb Lab Frequent Net-Profit Engine',
    targetNetProfitPct: 0.25,
    stopLossRatio: 0.85,
    maxHoldBars: 24,
    enabledStyles: {
      short_momentum: true,
      micro_trend: true,
      ema_pullback: true,
      vwap_reversion: true,
      range_scalp: true,
    },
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
    risk: {
      riskPerTradePct: 0.35,
      maxPositionPct: 25,
      maxTotalExposurePct: 60,
      maxConcurrentPositions: 3,
      maxCorrelationExposure: 2,
      cooldownBarsAfterLosses: 6,
      consecutiveLossesForCooldown: 3,
      maxTradesPerDay: 24,
      dailyProfitProtectionPct: 1.5,
      dailyLossLimitPct: 1.5,
      maxDrawdownPct: 8.0,
    },
    filters: {
      minVolumeRatio: 0.65,
      maxIntrabarRangePct: 1.6,
      minAtrPct: 0.08,
      maxAtrPct: 1.8,
      maxCostToGrossRatio: 0.65,
      minRewardToRisk: 0.45,
      vwapWindow: 48,
      vwapZEntry: 1.75,
      allowShort: true,
    },
  };

  return {
    ...base,
    ...overrides,
    enabledStyles: { ...base.enabledStyles, ...(overrides.enabledStyles ?? {}) },
    costs: { ...base.costs, ...(overrides.costs ?? {}) },
    risk: { ...base.risk, ...(overrides.risk ?? {}) },
    filters: { ...base.filters, ...(overrides.filters ?? {}) },
  };
}

export function cloneScalpConfig(cfg: ScalpConfig): ScalpConfig {
  return JSON.parse(JSON.stringify(cfg)) as ScalpConfig;
}

/**
 * Consistent USD-M perpetual futures signed funding fraction.
 * Positive rate => LONG pays (+), SHORT receives (-).
 * Negative rate => LONG receives (-), SHORT pays (+).
 */
export function computeSignedFundingFraction(
  fundingRate8h: number,
  fundingPeriods: number,
  side: 'LONG' | 'SHORT'
): number {
  const safePeriods = Math.max(0, fundingPeriods);
  return fundingRate8h * safePeriods * (side === 'LONG' ? 1 : -1);
}


export function computeTradeFunding(params: {
  notionalUsd: number;
  entryTime: number;
  exitTime: number;
  side: 'LONG' | 'SHORT';
  fundingHistory: HistoricalFundingRate[];
  fundingHistoryStatus: ScalpFundingStatus;
  fallbackRate8h: number;
  fallbackPeriods: number;
  costMultiplier?: number;
}): { fundingUsd: number; source: ScalpTradeRecord['fundingSource'] } {
  const {
    notionalUsd, entryTime, exitTime, side, fundingHistory,
    fundingHistoryStatus, fallbackRate8h, fallbackPeriods, costMultiplier = 1,
  } = params;
  if (fundingHistoryStatus === 'AVAILABLE') {
    const settledRate = fundingHistory
      .filter((rate) => rate.fundingTime > entryTime && rate.fundingTime <= exitTime)
      .reduce((sum, rate) => sum + rate.fundingRate * costMultiplier, 0);
    return {
      fundingUsd: notionalUsd * computeSignedFundingFraction(settledRate, 1, side),
      source: 'historical',
    };
  }
  return {
    fundingUsd: notionalUsd * computeSignedFundingFraction(fallbackRate8h, fallbackPeriods, side),
    source: 'estimated_fallback',
  };
}

/**
 * Charges historical perpetual funding only at actual settlement timestamps crossed
 * while the position was open. If historical coverage is not complete, explicitly
 * uses the configured prorated estimate instead of treating partial history as zero.
 */
export function computeTradeFunding(params: {
  notionalUsd: number;
  entryTime: number;
  exitTime: number;
  side: 'LONG' | 'SHORT';
  fundingHistory: HistoricalFundingRate[];
  fundingHistoryStatus: ScalpFundingStatus;
  fallbackRate8h: number;
  fallbackPeriods: number;
  costMultiplier?: number;
}): { fundingUsd: number; source: ScalpTradeRecord['fundingSource'] } {
  const {
    notionalUsd, entryTime, exitTime, side, fundingHistory,
    fundingHistoryStatus, fallbackRate8h, fallbackPeriods, costMultiplier = 1,
  } = params;
  if (fundingHistoryStatus === 'AVAILABLE') {
    const settledRate = fundingHistory
      .filter((rate) => rate.fundingTime > entryTime && rate.fundingTime <= exitTime)
      .reduce((sum, rate) => sum + rate.fundingRate * costMultiplier, 0);
    return {
      fundingUsd: notionalUsd * computeSignedFundingFraction(settledRate, 1, side),
      source: 'historical',
    };
  }
  return {
    fundingUsd: notionalUsd * computeSignedFundingFraction(fallbackRate8h, fallbackPeriods, side),
    source: 'estimated_fallback',
  };
}

/**
 * Shared estimated perpetual funding periods helper (in 8h funding intervals).
 */
export function computeEstimatedFundingPeriods(interval: ScalpInterval, maxHoldBars: number): number {
  const intervalHours = INTERVAL_MS[interval] / (60 * 60 * 1000);
  const estHoldHours = Math.max(intervalHours, Math.max(3, Math.round(maxHoldBars * 0.45)) * intervalHours);
  return estHoldHours / 8;
}

/**
 * Exact algebraic solver for raw take-profit move fraction `x` required so that
 * realized net P&L / notionalUsd === targetNetPct / 100 after entry/exit impact,
 * entry fee, exit-notional fee, signed funding, and optional adverse selection.
 * All rate inputs are decimal fractions (e.g. 4 bps = 0.0004). Returns percentage (e.g. 0.35 = 0.35%).
 */
export function solveRequiredGrossTpPct(params: {
  targetNetPct: number;
  side: 'LONG' | 'SHORT';
  entryFeeRate: number;
  exitFeeRate: number;
  entryImpactRate: number;
  exitImpactRate: number;
  fundingFraction: number;
  adverseSelectionFraction?: number;
}): number {
  const {
    targetNetPct,
    side,
    entryFeeRate,
    exitFeeRate,
    entryImpactRate,
    exitImpactRate,
    fundingFraction,
    adverseSelectionFraction = 0,
  } = params;
  const t = targetNetPct / 100;
  const fixedDrag = fundingFraction + adverseSelectionFraction;
  if (side === 'LONG') {
    const num = (1 + t + entryFeeRate + fixedDrag) * (1 + entryImpactRate);
    const den = (1 - exitImpactRate) * (1 - exitFeeRate);
    if (den <= 0) return targetNetPct;
    return (num / den - 1) * 100;
  }
  const num = (1 - t - entryFeeRate - fixedDrag) * (1 - entryImpactRate);
  const den = (1 + exitImpactRate) * (1 + exitFeeRate);
  if (den <= 0) return targetNetPct;
  return (1 - num / den) * 100;
}

/**
 * Single source of truth for realistic maker-limit cost modeling (% of entry notional).
 * Explicitly separates:
 *  1. makerTpExit: optimistic resting maker entry + resting maker TP exit (0 spread, 0 slippage).
 *  2. emergencyTakerExit: unblended conditional taker exit (SL / TIME_STOP / END_OF_DATA).
 *  3. blendedRoundTrip: probability-weighted expected cost = p * makerTpExit + (1-p) * emergencyTakerExit.
 */
export function computeRealisticMakerCostModel(params: {
  cfg: ScalpConfig;
  makerCfg: MakerSimConfig;
  interval: ScalpInterval;
  side: 'LONG' | 'SHORT';
  winProb: number;
  costMultiplier?: number;
  marketType?: MarketInstrumentType;
}): RealisticMakerCostModel {
  const {
    cfg,
    makerCfg,
    interval,
    side,
    winProb,
    costMultiplier = 1,
    marketType = 'usd_m_perpetual',
  } = params;
  const mult = Math.max(0.5, costMultiplier);
  const pWin = Math.max(0, Math.min(1, winProb));
  const lossProb = 1 - pWin;

  const entryFeePct = (cfg.costs.makerFeeBps * mult) / 100;
  const tpExitFeePct = (cfg.costs.makerFeeBps * mult) / 100;
  const emergencyExitFeePct = (makerCfg.emergencyExitFeeBps * mult) / 100;
  const halfSpreadPct = (cfg.costs.spreadBps * mult) / 100 / 2;
  const emergencySlippagePct = (makerCfg.emergencyExitSlippageBps * mult) / 100;
  const adverseBasePct = (makerCfg.adverseSelectionBaseBps * mult) / 100;
  const adverseSpikeUnitPct = (makerCfg.adverseSelectionSpikeBps * 0.35 * mult) / 100;

  const fundingPeriods = computeEstimatedFundingPeriods(interval, cfg.maxHoldBars);
  const fundingRate8h = marketType === 'spot' ? 0 : (cfg.costs.fundingRate8hBps * mult) / 10_000;
  const fundingPct =
    marketType === 'spot' ? 0 : computeSignedFundingFraction(fundingRate8h, fundingPeriods, side) * 100;

  // 1. Optimistic maker TP exit cost (no spread crossing, no slippage)
  const makerTpTotalExAdv = entryFeePct + tpExitFeePct + fundingPct;
  const makerTpTotal = makerTpTotalExAdv + adverseBasePct;

  // 2. Conditional emergency taker exit cost (UNBLENDED — full half-spread + full taker slippage)
  const emergencyAdversePct = adverseBasePct + adverseSpikeUnitPct;
  const emergencyTotal =
    entryFeePct +
    emergencyExitFeePct +
    halfSpreadPct +
    emergencySlippagePct +
    emergencyAdversePct +
    fundingPct;

  // 3. Probability-weighted expected blended round-trip cost
  const exitFeeBlendedPct = pWin * tpExitFeePct + lossProb * emergencyExitFeePct;
  const spreadBlendedPct = lossProb * halfSpreadPct;
  const slippageBlendedPct = lossProb * emergencySlippagePct;
  const expectedAdverseSelectionPct = adverseBasePct + lossProb * adverseSpikeUnitPct;
  const totalExpectedCostPct =
    entryFeePct +
    exitFeeBlendedPct +
    spreadBlendedPct +
    slippageBlendedPct +
    fundingPct +
    expectedAdverseSelectionPct;

  return {
    side,
    marketType,
    costMultiplier: mult,
    fundingPeriods,
    units: 'pct_of_notional',
    makerTpExit: {
      entryFeePct,
      exitFeePct: tpExitFeePct,
      spreadPct: 0,
      slippagePct: 0,
      adverseSelectionBasePct: adverseBasePct,
      fundingPct,
      totalCostPct: makerTpTotal,
      totalCostExAdverseSelectionPct: makerTpTotalExAdv,
    },
    emergencyTakerExit: {
      entryFeePct,
      exitFeePct: emergencyExitFeePct,
      halfSpreadPct,
      slippagePct: emergencySlippagePct,
      adverseSelectionPct: emergencyAdversePct,
      fundingPct,
      totalCostPct: emergencyTotal,
    },
    blendedRoundTrip: {
      winProbUsed: pWin,
      lossProb,
      entryFeePct,
      exitFeeBlendedPct,
      spreadBlendedPct,
      slippageBlendedPct,
      fundingPct,
      expectedAdverseSelectionPct,
      totalExpectedCostPct,
    },
  };
}

export function computeScalpCostBreakdown(
  cfg: ScalpConfig,
  interval: ScalpInterval,
  side: 'LONG' | 'SHORT' = 'LONG',
  costMultiplier = 1,
  marketType: MarketInstrumentType = 'usd_m_perpetual'
): ScalpRoundTripCostBreakdown {
  const mode = cfg.costs.executionMode;
  const mult = Math.max(0.5, costMultiplier);
  const entryFeeRate = ((mode === 'maker_limit' ? cfg.costs.makerFeeBps : cfg.costs.takerFeeBps) * mult) / 10_000;
  // Naive baseline TP cost model assumes symmetric mode fees on TP; emergency exits use taker in backtest.
  const tpExitFeeRate = entryFeeRate;
  const entrySlipRate =
    ((mode === 'maker_limit' ? cfg.costs.makerSlippageBps : cfg.costs.takerSlippageBps) * mult) / 10_000;
  const exitSlipRate = entrySlipRate;
  const halfSpreadRate = (cfg.costs.spreadBps * mult) / 10_000 / 2;
  const entryImpactRate = entrySlipRate + halfSpreadRate;
  const exitImpactRate = exitSlipRate + halfSpreadRate;

  const feeRoundTripPct = (entryFeeRate + tpExitFeeRate) * 100;
  const spreadPct = (halfSpreadRate * 2) * 100;
  const slippageRoundTripPct = (entrySlipRate + exitSlipRate) * 100;

  const fundingPeriods = computeEstimatedFundingPeriods(interval, cfg.maxHoldBars);
  const fundingRate8h = marketType === 'spot' ? 0 : (cfg.costs.fundingRate8hBps * mult) / 10_000;
  const fundingFraction =
    marketType === 'spot' ? 0 : computeSignedFundingFraction(fundingRate8h, fundingPeriods, side);
  const fundingPct = fundingFraction * 100;

  const requiredGrossTpPct = solveRequiredGrossTpPct({
    targetNetPct: cfg.targetNetProfitPct,
    side,
    entryFeeRate,
    exitFeeRate: tpExitFeeRate,
    entryImpactRate,
    exitImpactRate,
    fundingFraction,
  });
  // Exact total cost % implied by the net-return equation (full precision, no premature rounding)
  const totalCostPct = requiredGrossTpPct - cfg.targetNetProfitPct;
  const costToGrossRatio = requiredGrossTpPct > 0 ? totalCostPct / requiredGrossTpPct : 1;

  return {
    executionMode: mode,
    side,
    marketType,
    costModelLabel: mode === 'maker_limit' ? 'naive_maker_tp_rt' : 'naive_taker_rt',
    units: 'pct_of_notional',
    feeRoundTripPct,
    spreadPct,
    slippageRoundTripPct,
    fundingPct,
    totalCostPct,
    requiredGrossTpPct,
    costToGrossRatio,
  };
}

export interface ScalpIndicators {
  ema8: Array<number | null>;
  ema21: Array<number | null>;
  ema55: Array<number | null>;
  rsi7: Array<number | null>;
  atr10: Array<number | null>;
  volSma20: Array<number | null>;
  vwap: Array<number | null>;
  vwapStd: Array<number | null>;
  vwapZ: Array<number | null>;
  baseSeries: ReturnType<typeof buildIndicatorSeries>;
  regimes: ReturnType<typeof buildCausalRegimeSeries>;
}

/**
 * Strictly causal rolling VWAP and z-score (uses only bars [i - window + 1 .. i]).
 */
export function computeRollingVwap(
  candles: OhlcvCandle[],
  window = 48
): { vwap: Array<number | null>; std: Array<number | null>; zScore: Array<number | null> } {
  const n = candles.length;
  const vwap: Array<number | null> = new Array(n).fill(null);
  const std: Array<number | null> = new Array(n).fill(null);
  const zScore: Array<number | null> = new Array(n).fill(null);
  const w = Math.max(8, Math.floor(window));

  for (let i = w - 1; i < n; i++) {
    let pvSum = 0;
    let vSum = 0;
    for (let j = i - w + 1; j <= i; j++) {
      const c = candles[j];
      const tp = (c.high + c.low + c.close) / 3;
      const v = Math.max(1e-9, c.volume);
      pvSum += tp * v;
      vSum += v;
    }
    if (vSum <= 0) continue;
    const mean = pvSum / vSum;
    let varNum = 0;
    for (let j = i - w + 1; j <= i; j++) {
      const c = candles[j];
      const tp = (c.high + c.low + c.close) / 3;
      const v = Math.max(1e-9, c.volume);
      const d = tp - mean;
      varNum += v * d * d;
    }
    const sd = Math.sqrt(varNum / vSum);
    vwap[i] = mean;
    std[i] = sd;
    zScore[i] = sd > 1e-12 ? (candles[i].close - mean) / sd : 0;
  }

  return { vwap, std, zScore };
}

export function buildScalpIndicators(candles: OhlcvCandle[], vwapWindow = 48): ScalpIndicators {
  const closes = candles.map((c) => c.close);
  const volumes = candles.map((c) => c.volume);
  const baseSeries = buildIndicatorSeries(candles);
  const regimes = buildCausalRegimeSeries(candles, baseSeries);
  const vwapObj = computeRollingVwap(candles, vwapWindow);
  return {
    ema8: computeEMA(closes, 8),
    ema21: computeEMA(closes, 21),
    ema55: computeEMA(closes, 55),
    rsi7: computeRSI(closes, 7),
    atr10: computeATR(candles, 10),
    volSma20: computeSMA(volumes, 20),
    vwap: vwapObj.vwap,
    vwapStd: vwapObj.std,
    vwapZ: vwapObj.zScore,
    baseSeries,
    regimes,
  };
}

function makeTargetLevels(
  cfg: ScalpConfig,
  cost: ScalpRoundTripCostBreakdown,
  atrPct: number
): { targetGrossPct: number; stopGrossPct: number; expectedNetPct: number; rewardToRiskNet: number } {
  const baseGrossTp = cost.requiredGrossTpPct;
  // Adaptive TP scales cleanly with active volatility so we don't chase tiny targets inside wide candle noise
  const targetGrossPct = cfg.useAdaptiveTargets
    ? Math.max(baseGrossTp, Math.min(baseGrossTp * 1.45, atrPct * 1.35))
    : baseGrossTp;
  const expectedNetPct = targetGrossPct - cost.totalCostPct;
  const stopGrossPct = Math.min(
    targetGrossPct * 1.15,
    Math.max(targetGrossPct * Math.max(0.55, cfg.stopLossRatio), atrPct * 0.9)
  );
  const netLossIfStop = stopGrossPct + cost.totalCostPct;
  const rewardToRiskNet = netLossIfStop > 0 ? Math.max(0, expectedNetPct / netLossIfStop) : 0;
  return {
    targetGrossPct,
    stopGrossPct,
    expectedNetPct,
    rewardToRiskNet,
  };
}

export interface ScalpBarEvaluationDiagnostics {
  preFilterFlags: {
    liquiditySpread: string | null;
    volatility: string | null;
    costGateLong: string | null;
    costGateShort: string | null;
    costGateBothSides: boolean;
    nonFinite: boolean;
  };
  rawSignals: Array<{ style: ScalpStyle; side: 'LONG' | 'SHORT' }>;
  sideCosts: {
    long: ScalpRoundTripCostBreakdown;
    short: ScalpRoundTripCostBreakdown;
  };
}

/**
 * Evaluates all enabled scalping styles strictly on completed bar `idx`.
 * Returns the highest-confidence valid candidate or a clear rejection reason.
 * Cost ratio, 3xATR reachability, net R:R, and VWAP reversion distance checks are all SIDE-AWARE.
 */
export function evaluateScalpBar(params: {
  candles: OhlcvCandle[];
  ind: ScalpIndicators;
  idx: number;
  interval: ScalpInterval;
  cfg: ScalpConfig;
  costMultiplier?: number;
  styleOnly?: ScalpStyle;
  marketType?: MarketInstrumentType;
}): {
  candidate: ScalpSignalCandidate | null;
  rejectType: keyof ScalpRejectionStats | null;
  reason: string;
  costBreakdown: ScalpRoundTripCostBreakdown;
  atrPct: number;
  volumeRatio: number;
  rangePct: number;
  vwap: number | null;
  vwapZ: number | null;
  regime: MarketRegime;
  diagnostics: ScalpBarEvaluationDiagnostics;
} {
  const {
    candles,
    ind,
    idx,
    interval,
    cfg,
    costMultiplier = 1,
    styleOnly,
    marketType = 'usd_m_perpetual',
  } = params;
  const bar = candles[idx];
  const prev = candles[Math.max(0, idx - 1)];
  const pt = ind.baseSeries[idx];
  const regime = ind.regimes[idx]?.regime ?? 'UNKNOWN';
  const costLong = computeScalpCostBreakdown(cfg, interval, 'LONG', costMultiplier, marketType);
  const costShort = computeScalpCostBreakdown(cfg, interval, 'SHORT', costMultiplier, marketType);

  const atr = ind.atr10[idx] ?? pt?.atr14 ?? bar.close * 0.002;
  const atrPct = bar.close > 0 ? (atr / bar.close) * 100 : 0;
  const volSma = ind.volSma20[idx] ?? bar.volume;
  const volumeRatio = volSma > 0 ? bar.volume / volSma : 1;
  const rangePct = bar.close > 0 ? ((bar.high - bar.low) / bar.close) * 100 : 0;
  const vwap = ind.vwap[idx];
  const vwapZ = ind.vwapZ[idx];

  const emptyDiag = (nonFinite = false): ScalpBarEvaluationDiagnostics => ({
    preFilterFlags: {
      liquiditySpread: null,
      volatility: null,
      costGateLong: null,
      costGateShort: null,
      costGateBothSides: false,
      nonFinite,
    },
    rawSignals: [],
    sideCosts: { long: costLong, short: costShort },
  });

  const baseMeta = {
    costBreakdown: costLong,
    atrPct,
    volumeRatio,
    rangePct,
    vwap,
    vwapZ,
    regime,
  };

  if (
    !Number.isFinite(bar.open) ||
    !Number.isFinite(bar.high) ||
    !Number.isFinite(bar.low) ||
    !Number.isFinite(bar.close) ||
    !Number.isFinite(bar.volume) ||
    bar.close <= 0 ||
    !Number.isFinite(atrPct) ||
    !Number.isFinite(volumeRatio) ||
    !Number.isFinite(rangePct) ||
    !Number.isFinite(costLong.totalCostPct) ||
    !Number.isFinite(costLong.requiredGrossTpPct) ||
    !Number.isFinite(costShort.totalCostPct) ||
    !Number.isFinite(costShort.requiredGrossTpPct)
  ) {
    return {
      candidate: null,
      rejectType: 'nonFiniteRejected',
      reason: 'Non-finite input or cost value (NaN/Infinity).',
      ...baseMeta,
      diagnostics: emptyDiag(true),
    };
  }

  if (idx < Math.max(55, cfg.filters.vwapWindow)) {
    return {
      candidate: null,
      rejectType: 'noSignal',
      reason: 'Warming up indicators.',
      ...baseMeta,
      diagnostics: emptyDiag(false),
    };
  }

  const levelsLong = makeTargetLevels(cfg, costLong, atrPct);
  const levelsShort = makeTargetLevels(cfg, costShort, atrPct);

  const checkSideCostGate = (
    c: ScalpRoundTripCostBreakdown,
    lv: ReturnType<typeof makeTargetLevels>
  ): { ratioFail: string | null; atrFail: string | null; rrFail: string | null } => {
    const ratioFail =
      c.costToGrossRatio > cfg.filters.maxCostToGrossRatio
        ? `Cost gate (${c.side}): ${c.totalCostPct.toFixed(3)}% RT cost is ${(c.costToGrossRatio * 100).toFixed(0)}% of ${c.requiredGrossTpPct.toFixed(3)}% gross TP (cap ${(cfg.filters.maxCostToGrossRatio * 100).toFixed(0)}%).`
        : null;
    const atrFail =
      atrPct * 3.0 < c.requiredGrossTpPct
        ? `Insufficient move vs cost (${c.side}): 3×ATR (${(atrPct * 3).toFixed(3)}%) < gross TP (${c.requiredGrossTpPct.toFixed(3)}%).`
        : null;
    const rrFail =
      lv.rewardToRiskNet < cfg.filters.minRewardToRisk
        ? `Net R:R (${c.side}) ${lv.rewardToRiskNet.toFixed(2)} below floor ${cfg.filters.minRewardToRisk.toFixed(2)}.`
        : null;
    return { ratioFail, atrFail, rrFail };
  };

  const longCostCheck = checkSideCostGate(costLong, levelsLong);
  const shortCostCheck = checkSideCostGate(costShort, levelsShort);
  const longCostAnyFail = longCostCheck.ratioFail ?? longCostCheck.atrFail ?? longCostCheck.rrFail;
  const shortCostAnyFail = shortCostCheck.ratioFail ?? shortCostCheck.atrFail ?? shortCostCheck.rrFail;

  // Evaluate independent pre-filter flags WITHOUT short-circuiting so overlapping diagnostics stay exact.
  const liquidityFail =
    volumeRatio < cfg.filters.minVolumeRatio
      ? `Liquidity filter: volume ratio ${volumeRatio.toFixed(2)}× < ${cfg.filters.minVolumeRatio.toFixed(2)}×.`
      : rangePct > cfg.filters.maxIntrabarRangePct
        ? `Spread/range filter: candle range ${rangePct.toFixed(2)}% > cap ${cfg.filters.maxIntrabarRangePct.toFixed(2)}%.`
        : null;

  const volatilityFail =
    atrPct < cfg.filters.minAtrPct
      ? `Low volatility: ATR ${atrPct.toFixed(3)}% < min ${cfg.filters.minAtrPct.toFixed(3)}%.`
      : atrPct > cfg.filters.maxAtrPct
        ? `Extreme volatility freeze: ATR ${atrPct.toFixed(2)}% > max ${cfg.filters.maxAtrPct.toFixed(2)}%.`
        : null;

  const ema8 = ind.ema8[idx];
  const ema21 = ind.ema21[idx];
  const ema55 = ind.ema55[idx];
  const ema8Prev = ind.ema8[idx - 1];
  const ema21Prev = ind.ema21[idx - 1];
  const rsi7 = ind.rsi7[idx];
  const rsi7Prev = ind.rsi7[idx - 1];
  const adx = pt?.adx14 ?? 0;
  const plusDi = pt?.plusDi14 ?? 0;
  const minusDi = pt?.minusDi14 ?? 0;
  const bbPctB = pt?.bbPctB;

  const indicatorsReady =
    ema8 !== null && ema21 !== null && ema55 !== null && rsi7 !== null && rsi7Prev !== null;

  const rawSignals: Array<{ style: ScalpStyle; side: 'LONG' | 'SHORT' }> = [];
  const candidates: ScalpSignalCandidate[] = [];

  if (indicatorsReady) {
    const candleRange = Math.max(1e-9, bar.high - bar.low);
    const bodyRatio = Math.abs(bar.close - bar.open) / candleRange;
    const bullBar = bar.close > bar.open;
    const bearBar = bar.close < bar.open;
    const lowerWickRatio = (Math.min(bar.open, bar.close) - bar.low) / candleRange;
    const upperWickRatio = (bar.high - Math.max(bar.open, bar.close)) / candleRange;
    const ret1Pct = prev.close > 0 ? ((bar.close - prev.close) / prev.close) * 100 : 0;

    const isEnabled = (s: ScalpStyle) => (styleOnly ? styleOnly === s : cfg.enabledStyles[s]);

    const pushCand = (
      style: ScalpStyle,
      side: 'LONG' | 'SHORT',
      confidence: number,
      rationale: string
    ) => {
      if (side === 'SHORT' && !cfg.filters.allowShort) return;
      rawSignals.push({ style, side });
      const sideCost = side === 'LONG' ? costLong : costShort;
      const sideLevels = side === 'LONG' ? levelsLong : levelsShort;
      const sideFail = side === 'LONG' ? longCostAnyFail : shortCostAnyFail;
      if (sideFail) return;
      if (
        !Number.isFinite(sideLevels.expectedNetPct) ||
        !Number.isFinite(sideLevels.rewardToRiskNet) ||
        !Number.isFinite(confidence) ||
        sideLevels.expectedNetPct <= 0
      ) {
        return;
      }
      candidates.push({
        style,
        side,
        confidence: Math.min(0.95, Math.max(0.1, confidence)),
        rationale,
        ...sideLevels,
      });
      void sideCost;
    };

    // Style 1: Short-Horizon Momentum
    if (
      isEnabled('short_momentum') &&
      (regime === 'STRONG_UPTREND' ||
        regime === 'STRONG_DOWNTREND' ||
        regime === 'TRANSITION' ||
        regime === 'LOW_VOLATILITY')
    ) {
      const momLong =
        ema8 > ema21 &&
        bar.close > ema8 &&
        bullBar &&
        bodyRatio >= 0.48 &&
        volumeRatio >= 1.15 &&
        rsi7 >= 52 &&
        rsi7 <= 74 &&
        ret1Pct >= atrPct * 0.25 &&
        ret1Pct <= atrPct * 1.65;
      const momShort =
        ema8 < ema21 &&
        bar.close < ema8 &&
        bearBar &&
        bodyRatio >= 0.48 &&
        volumeRatio >= 1.15 &&
        rsi7 <= 48 &&
        rsi7 >= 26 &&
        ret1Pct <= -atrPct * 0.25 &&
        ret1Pct >= -atrPct * 1.65;

      if (momLong) {
        pushCand(
          'short_momentum',
          'LONG',
          0.52 + Math.min(0.28, (volumeRatio - 1) * 0.2 + bodyRatio * 0.14),
          `Bull momentum impulse (${volumeRatio.toFixed(2)}× vol, RSI7 ${rsi7.toFixed(0)}) targeting +${cfg.targetNetProfitPct.toFixed(2)}% net.`
        );
      } else if (momShort) {
        pushCand(
          'short_momentum',
          'SHORT',
          0.52 + Math.min(0.28, (volumeRatio - 1) * 0.2 + bodyRatio * 0.14),
          `Bear momentum impulse (${volumeRatio.toFixed(2)}× vol, RSI7 ${rsi7.toFixed(0)}) targeting +${cfg.targetNetProfitPct.toFixed(2)}% net.`
        );
      }
    }

    // Style 2: Micro-Trend Continuation (ADX-gated EMA8/21/55)
    if (
      isEnabled('micro_trend') &&
      (regime === 'STRONG_UPTREND' || regime === 'STRONG_DOWNTREND') &&
      adx >= 18
    ) {
      const slopeUp = ema8Prev !== null && ema21Prev !== null && ema8 > ema8Prev && ema21 > ema21Prev;
      const slopeDn = ema8Prev !== null && ema21Prev !== null && ema8 < ema8Prev && ema21 < ema21Prev;
      if (ema8 > ema21 && ema21 > ema55 && plusDi > minusDi && slopeUp && bar.close > ema8 && rsi7 < 76) {
        pushCand(
          'micro_trend',
          'LONG',
          0.55 + Math.min(0.3, (adx - 18) * 0.01 + (volumeRatio - 0.8) * 0.08),
          `Micro-uptrend EMA8>21>55 (ADX ${adx.toFixed(1)}, +DI>${minusDi.toFixed(0)}) targeting +${cfg.targetNetProfitPct.toFixed(2)}% net.`
        );
      } else if (ema8 < ema21 && ema21 < ema55 && minusDi > plusDi && slopeDn && bar.close < ema8 && rsi7 > 24) {
        pushCand(
          'micro_trend',
          'SHORT',
          0.55 + Math.min(0.3, (adx - 18) * 0.01 + (volumeRatio - 0.8) * 0.08),
          `Micro-downtrend EMA8<21<55 (ADX ${adx.toFixed(1)}, -DI>${plusDi.toFixed(0)}) targeting +${cfg.targetNetProfitPct.toFixed(2)}% net.`
        );
      }
    }

    // Style 3: EMA Pullback Entry
    if (
      isEnabled('ema_pullback') &&
      (regime === 'STRONG_UPTREND' || regime === 'STRONG_DOWNTREND' || regime === 'TRANSITION')
    ) {
      const touchedUpZone = prev.low <= ema8 * 1.0015 || bar.low <= ema21 * 1.0015;
      const reclaimedUp = ema21 > ema55 && bar.close > ema8 && bullBar && rsi7 >= 40 && rsi7 <= 64 && rsi7 > rsi7Prev;
      const touchedDnZone = prev.high >= ema8 * 0.9985 || bar.high >= ema21 * 0.9985;
      const reclaimedDn = ema21 < ema55 && bar.close < ema8 && bearBar && rsi7 <= 60 && rsi7 >= 36 && rsi7 < rsi7Prev;

      if (touchedUpZone && reclaimedUp) {
        pushCand(
          'ema_pullback',
          'LONG',
          0.58 + Math.min(0.24, bodyRatio * 0.16 + Math.max(0, (volumeRatio - 0.8) * 0.08)),
          `EMA8/21 pullback reclaim in uptrend (RSI7 ${rsi7Prev.toFixed(0)}→${rsi7.toFixed(0)}).`
        );
      } else if (touchedDnZone && reclaimedDn) {
        pushCand(
          'ema_pullback',
          'SHORT',
          0.58 + Math.min(0.24, bodyRatio * 0.16 + Math.max(0, (volumeRatio - 0.8) * 0.08)),
          `EMA8/21 pullback reject in downtrend (RSI7 ${rsi7Prev.toFixed(0)}→${rsi7.toFixed(0)}).`
        );
      }
    }

    // Style 4: VWAP Mean Reversion (side-aware distance check!)
    if (
      isEnabled('vwap_reversion') &&
      vwap !== null &&
      vwapZ !== null &&
      adx < 27 &&
      (regime === 'SIDEWAYS' || regime === 'LOW_VOLATILITY' || regime === 'TRANSITION')
    ) {
      const distPct = Math.abs(((bar.close - vwap) / vwap) * 100);
      if (
        distPct >= costLong.requiredGrossTpPct * 0.85 &&
        vwapZ <= -cfg.filters.vwapZEntry &&
        (bullBar || lowerWickRatio >= 0.42) &&
        rsi7 <= 36
      ) {
        pushCand(
          'vwap_reversion',
          'LONG',
          0.54 + Math.min(0.28, (Math.abs(vwapZ) - cfg.filters.vwapZEntry) * 0.18 + lowerWickRatio * 0.12),
          `VWAP z=${vwapZ.toFixed(2)} oversold bounce (${distPct.toFixed(2)}% to VWAP).`
        );
      } else if (
        distPct >= costShort.requiredGrossTpPct * 0.85 &&
        vwapZ >= cfg.filters.vwapZEntry &&
        (bearBar || upperWickRatio >= 0.42) &&
        rsi7 >= 64
      ) {
        pushCand(
          'vwap_reversion',
          'SHORT',
          0.54 + Math.min(0.28, (Math.abs(vwapZ) - cfg.filters.vwapZEntry) * 0.18 + upperWickRatio * 0.12),
          `VWAP z=+${vwapZ.toFixed(2)} overbought fade (${distPct.toFixed(2)}% to VWAP).`
        );
      }
    }

    // Style 5: Range Scalp (strictly inside confirmed low-ADX sideways/low-vol markets)
    if (
      isEnabled('range_scalp') &&
      bbPctB !== null &&
      adx < 20 &&
      (regime === 'SIDEWAYS' || regime === 'LOW_VOLATILITY')
    ) {
      if (bbPctB <= 0.12 && rsi7 <= 34 && rsi7 > rsi7Prev && bullBar) {
        pushCand(
          'range_scalp',
          'LONG',
          0.56 + Math.min(0.22, (0.12 - bbPctB) * 0.8 + lowerWickRatio * 0.15),
          `Range lower-band bounce (%B ${bbPctB.toFixed(2)}, ADX ${adx.toFixed(1)}, RSI7 ${rsi7.toFixed(0)}).`
        );
      } else if (bbPctB >= 0.88 && rsi7 >= 66 && rsi7 < rsi7Prev && bearBar) {
        pushCand(
          'range_scalp',
          'SHORT',
          0.56 + Math.min(0.22, (bbPctB - 0.88) * 0.8 + upperWickRatio * 0.15),
          `Range upper-band fade (%B ${bbPctB.toFixed(2)}, ADX ${adx.toFixed(1)}, RSI7 ${rsi7.toFixed(0)}).`
        );
      }
    }
  }

  const allowShort = cfg.filters.allowShort;
  const bothRatioBlocked =
    longCostCheck.ratioFail !== null && (!allowShort || shortCostCheck.ratioFail !== null);
  const bothAtrBlocked =
    longCostCheck.atrFail !== null && (!allowShort || shortCostCheck.atrFail !== null);
  const bothRrBlocked =
    longCostCheck.rrFail !== null && (!allowShort || shortCostCheck.rrFail !== null);

  const diagnostics: ScalpBarEvaluationDiagnostics = {
    preFilterFlags: {
      liquiditySpread: liquidityFail,
      volatility: volatilityFail,
      costGateLong: longCostAnyFail,
      costGateShort: shortCostAnyFail,
      costGateBothSides: longCostAnyFail !== null && (!allowShort || shortCostAnyFail !== null),
      nonFinite: false,
    },
    rawSignals,
    sideCosts: { long: costLong, short: costShort },
  };

  // Preserve exact gate evaluation order while making each cost gate side-aware:
  // 1. Pre-trade cost ratio gate (only block entire bar if NO allowed side can pass).
  if (bothRatioBlocked) {
    return {
      candidate: null,
      rejectType: 'costGate',
      reason: longCostCheck.ratioFail!,
      ...baseMeta,
      diagnostics,
    };
  }

  // 2. Liquidity / spread proxy filter
  if (liquidityFail) {
    return {
      candidate: null,
      rejectType: 'liquiditySpread',
      reason: liquidityFail,
      ...baseMeta,
      diagnostics,
    };
  }

  // 3. Volatility filter
  if (volatilityFail) {
    return {
      candidate: null,
      rejectType: 'volatility',
      reason: volatilityFail,
      ...baseMeta,
      diagnostics,
    };
  }

  // 4. 3xATR reachability gate (side-aware: only block entire bar if NO allowed side can pass)
  if (bothAtrBlocked) {
    return {
      candidate: null,
      rejectType: 'costGate',
      reason: longCostCheck.atrFail!,
      ...baseMeta,
      diagnostics,
    };
  }

  // 5. Net R:R floor gate (side-aware: only block entire bar if NO allowed side can pass)
  if (bothRrBlocked) {
    return {
      candidate: null,
      rejectType: 'costGate',
      reason: longCostCheck.rrFail!,
      ...baseMeta,
      diagnostics,
    };
  }

  if (!indicatorsReady) {
    return {
      candidate: null,
      rejectType: 'noSignal',
      reason: 'Indicators incomplete.',
      ...baseMeta,
      diagnostics,
    };
  }

  if (candidates.length === 0) {
    // If raw signals fired on a side that failed its own side-specific cost gate, report costGate.
    if (rawSignals.length > 0) {
      const sideReason =
        rawSignals[0].side === 'LONG' ? longCostAnyFail : shortCostAnyFail;
      if (sideReason) {
        return {
          candidate: null,
          rejectType: 'costGate',
          reason: sideReason,
          ...baseMeta,
          diagnostics,
        };
      }
    }
    return {
      candidate: null,
      rejectType: 'noSignal',
      reason: `Staying in cash (${regime}, ADX ${adx.toFixed(1)}, ATR ${atrPct.toFixed(2)}%, z=${vwapZ !== null ? vwapZ.toFixed(2) : '—'}).`,
      ...baseMeta,
      diagnostics,
    };
  }

  candidates.sort((a, b) => b.confidence - a.confidence);
  const best = candidates[0];
  return {
    candidate: best,
    rejectType: null,
    reason: best.rationale,
    ...baseMeta,
    costBreakdown: best.side === 'LONG' ? costLong : costShort,
    diagnostics,
  };
}

function computeMedian(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

export function computeScalpFrequencyMetrics(params: {
  startingBalanceUsd: number;
  endingBalanceUsd: number;
  buyAndHoldReturnPct: number;
  trades: ScalpTradeRecord[];
  barReturns: number[];
  candleCount: number;
  interval: ScalpInterval;
  idleBars: number;
  maxDrawdownPct: number;
  maxDrawdownUsd: number;
  rejections: ScalpRejectionStats;
  spanMs: number;
}): ScalpFrequencyMetrics {
  const {
    startingBalanceUsd,
    endingBalanceUsd,
    buyAndHoldReturnPct,
    trades,
    barReturns,
    candleCount,
    interval,
    idleBars,
    maxDrawdownPct,
    maxDrawdownUsd,
    rejections,
    spanMs,
  } = params;

  const netProfitUsd = endingBalanceUsd - startingBalanceUsd;
  const netRoiPct = startingBalanceUsd > 0 ? (netProfitUsd / startingBalanceUsd) * 100 : 0;
  const totalDays = Math.max(1 / 24, spanMs / (24 * 60 * 60 * 1000));

  const wins = trades.filter((t) => t.netPnlUsd > 0);
  const losses = trades.filter((t) => t.netPnlUsd <= 0);
  const winNetSum = wins.reduce((a, t) => a + t.netPnlUsd, 0);
  const lossNetAbs = Math.abs(losses.reduce((a, t) => a + t.netPnlUsd, 0));
  const grossProfitUsd = trades.reduce((a, t) => a + Math.max(0, t.grossPnlUsd), 0);
  const totalFeesUsd = trades.reduce((a, t) => a + t.feesUsd, 0);
  const totalSpreadUsd = trades.reduce((a, t) => a + t.spreadUsd, 0);
  const totalSlippageUsd = trades.reduce((a, t) => a + t.slippageUsd, 0);
  const totalFundingUsd = trades.reduce((a, t) => a + t.fundingUsd, 0);
  const totalAdverseSelectionUsd = trades.reduce((a, t) => a + (t.adverseSelectionUsd ?? 0), 0);
  const totalCostsUsd =
    totalFeesUsd + totalSpreadUsd + totalSlippageUsd + totalFundingUsd + totalAdverseSelectionUsd;

  // Daily series & daily drawdown
  const dayMap = new Map<string, { trades: number; net: number; gross: number; costs: number }>();
  for (const t of trades) {
    const cur = dayMap.get(t.utcDay) ?? { trades: 0, net: 0, gross: 0, costs: 0 };
    cur.trades += 1;
    cur.net += t.netPnlUsd;
    cur.gross += t.grossPnlUsd;
    cur.costs += t.feesUsd + t.spreadUsd + t.slippageUsd + t.fundingUsd + (t.adverseSelectionUsd ?? 0);
    dayMap.set(t.utcDay, cur);
  }
  const dailyPnlSeries: ScalpDailyPnlPoint[] = [...dayMap.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([day, d]) => ({
      day,
      trades: d.trades,
      netPnlUsd: Number(d.net.toFixed(2)),
      grossPnlUsd: Number(d.gross.toFixed(2)),
      costsUsd: Number(d.costs.toFixed(2)),
      returnPct: startingBalanceUsd > 0 ? Number(((d.net / startingBalanceUsd) * 100).toFixed(3)) : 0,
    }));

  const activeDays = dailyPnlSeries.length;
  const profitableDays = dailyPnlSeries.filter((d) => d.netPnlUsd > 0).length;
  const maxDailyDrawdownPct = dailyPnlSeries.reduce(
    (worst, d) => (d.returnPct < 0 ? Math.max(worst, Math.abs(d.returnPct)) : worst),
    0
  );

  // Max consecutive losses
  let streak = 0;
  let maxConsecutiveLosses = 0;
  for (const t of trades) {
    if (t.netPnlUsd <= 0) {
      streak += 1;
      if (streak > maxConsecutiveLosses) maxConsecutiveLosses = streak;
    } else {
      streak = 0;
    }
  }

  const holdMins = trades.map((t) => t.holdMinutes);
  const medianHoldMinutes = computeMedian(holdMins);
  const avgHoldMinutes =
    holdMins.length > 0 ? holdMins.reduce((a, b) => a + b, 0) / holdMins.length : null;

  const meanBar = barReturns.length > 0 ? barReturns.reduce((a, b) => a + b, 0) / barReturns.length : 0;
  const sdBar =
    barReturns.length > 1
      ? Math.sqrt(barReturns.reduce((acc, r) => acc + (r - meanBar) ** 2, 0) / (barReturns.length - 1))
      : 0;
  const barsPerYear = (365 * 24 * 60 * 60 * 1000) / INTERVAL_MS[interval];
  const sharpeRatio = trades.length >= 2 && sdBar > 1e-8 ? (meanBar / sdBar) * Math.sqrt(barsPerYear) : null;

  // By style
  const styles: ScalpStyle[] = [
    'short_momentum',
    'micro_trend',
    'ema_pullback',
    'vwap_reversion',
    'range_scalp',
  ];
  const byStyle: ScalpStyleBreakdownRow[] = styles.map((style) => {
    const arr = trades.filter((t) => t.style === style);
    if (arr.length === 0) {
      return {
        style,
        trades: 0,
        winningTrades: 0,
        winRatePct: 0,
        netProfitUsd: 0,
        avgNetReturnPct: 0,
        avgHoldMinutes: 0,
        profitFactor: null,
        expectancyUsd: 0,
      };
    }
    const sw = arr.filter((t) => t.netPnlUsd > 0);
    const sl = arr.filter((t) => t.netPnlUsd <= 0);
    const wSum = sw.reduce((a, t) => a + t.netPnlUsd, 0);
    const lAbs = Math.abs(sl.reduce((a, t) => a + t.netPnlUsd, 0));
    const net = arr.reduce((a, t) => a + t.netPnlUsd, 0);
    return {
      style,
      trades: arr.length,
      winningTrades: sw.length,
      winRatePct: (sw.length / arr.length) * 100,
      netProfitUsd: net,
      avgNetReturnPct: arr.reduce((a, t) => a + t.returnPct, 0) / arr.length,
      avgHoldMinutes: arr.reduce((a, t) => a + t.holdMinutes, 0) / arr.length,
      profitFactor: lAbs > 0 ? wSum / lAbs : null,
      expectancyUsd: net / arr.length,
    };
  });

  // By regime
  const regMap = new Map<MarketRegime, ScalpTradeRecord[]>();
  for (const t of trades) {
    const arr = regMap.get(t.entryRegime) ?? [];
    arr.push(t);
    regMap.set(t.entryRegime, arr);
  }
  const byRegime: ScalpRegimeBreakdownRow[] = [...regMap.entries()]
    .map(([regime, arr]) => {
      const rw = arr.filter((t) => t.netPnlUsd > 0);
      const rl = arr.filter((t) => t.netPnlUsd <= 0);
      const wSum = rw.reduce((a, t) => a + t.netPnlUsd, 0);
      const lAbs = Math.abs(rl.reduce((a, t) => a + t.netPnlUsd, 0));
      return {
        regime,
        trades: arr.length,
        winningTrades: rw.length,
        winRatePct: (rw.length / arr.length) * 100,
        netProfitUsd: arr.reduce((a, t) => a + t.netPnlUsd, 0),
        profitFactor: lAbs > 0 ? wSum / lAbs : null,
      };
    })
    .sort((a, b) => b.netProfitUsd - a.netProfitUsd);

  return {
    startingBalanceUsd,
    endingBalanceUsd,
    grossProfitUsd,
    netProfitUsd,
    netRoiPct,
    buyAndHoldReturnPct,
    totalTrades: trades.length,
    winningTrades: wins.length,
    losingTrades: losses.length,
    winRatePct: trades.length > 0 ? (wins.length / trades.length) * 100 : 0,
    profitFactor: lossNetAbs > 0 ? winNetSum / lossNetAbs : null,
    expectancyUsd: trades.length > 0 ? netProfitUsd / trades.length : 0,
    netProfitPerTradeUsd: trades.length > 0 ? netProfitUsd / trades.length : 0,
    netProfitPerTradePct:
      trades.length > 0 ? trades.reduce((a, t) => a + t.returnPct, 0) / trades.length : 0,
    avgTradesPerDay: trades.length / totalDays,
    activeDays,
    totalDays,
    medianHoldMinutes,
    avgHoldMinutes,
    dailyNetPnlAvgUsd: activeDays > 0 ? netProfitUsd / activeDays : 0,
    maxConsecutiveLosses,
    maxDailyDrawdownPct,
    maxDrawdownPct,
    maxDrawdownUsd,
    profitableDaysPct: activeDays > 0 ? (profitableDays / activeDays) * 100 : 0,
    sharpeRatio,
    totalFeesUsd,
    totalSpreadUsd,
    totalSlippageUsd,
    totalFundingUsd,
    totalAdverseSelectionUsd,
    totalCostsUsd,
    costsAsPctOfGrossProfit:
      grossProfitUsd > 0 ? Number(((totalCostsUsd / grossProfitUsd) * 100).toFixed(1)) : null,
    cashIdleBarsPct: candleCount > 0 ? (idleBars / candleCount) * 100 : 100,
    rejections,
    byStyle,
    byRegime,
    dailyPnlSeries,
  };
}

/**
 * Naive baseline scalping backtester (NOT a resting maker-limit fill simulator!).
 * - Evaluates signal on completed bar `i-1`; enters at bar `i` open (assumed fill).
 * - NEVER allows same-bar close -> re-entry: earliest next entry after close on bar `i` is `bar[i+1]`.
 * - Charges taker fees + taker slippage on ALL emergency exits (STOP_LOSS, TIME_STOP, END_OF_DATA).
 * - Uses inclusive bar counts for bar-close exits and exact bar-diff for bar-open TIME_STOP exits.
 * - Uses real historical USD-M perpetual funding rates when supplied, clearly disclosing fallbacks.
 */
/**
 * Resolve a stop-market fill conservatively when the candle opens through the stop.
 * A stop is not guaranteed to execute at its trigger price across a price gap.
 */
export function resolveStopLossFillPrice(
  side: 'LONG' | 'SHORT',
  stopLossPrice: number,
  barOpen: number
): number {
  return side === 'LONG'
    ? Math.min(stopLossPrice, barOpen)
    : Math.max(stopLossPrice, barOpen);
}

export function runScalpBacktest(params: {
  symbol: string;
  interval: ScalpInterval;
  source: ExchangeSource;
  marketType?: MarketInstrumentType;
  candles: OhlcvCandle[];
  config: ScalpConfig;
  fundingHistory?: HistoricalFundingRate[];
  fundingHistoryStatus?: ScalpFundingStatus;
  fundingHistoryNote?: string;
  startingBalanceUsd?: number;
  startIndex?: number;
  endIndex?: number;
  costMultiplier?: number;
  styleOnly?: ScalpStyle;
  precomputedIndicators?: ScalpIndicators;
}): ScalpBacktestResult {
  const {
    symbol,
    interval,
    source,
    config,
    startingBalanceUsd = 10_000,
    costMultiplier = 1,
    styleOnly,
  } = params;

  const marketType: MarketInstrumentType = params.marketType ?? 'usd_m_perpetual';
  if (marketType === 'spot' && (config.filters.allowShort || config.costs.fundingRate8hBps !== 0)) {
    throw new Error(
      `Market-type integrity violation in runScalpBacktest(${symbol} ${interval}): Spot market data cannot run with allowShort=${config.filters.allowShort} or fundingRate8hBps=${config.costs.fundingRate8hBps}.`
    );
  }

  const closed = params.candles.filter((c) => c.closed);
  const safeCandles = closed.length >= 60 ? closed : params.candles;
  const warmup = Math.max(56, config.filters.vwapWindow + 1);
  const startIdx = Math.max(warmup, params.startIndex ?? warmup);
  const endIdx = Math.min(safeCandles.length - 1, params.endIndex ?? safeCandles.length - 1);

  const ind = params.precomputedIndicators ?? buildScalpIndicators(safeCandles, config.filters.vwapWindow);
  const costBreakdown = computeScalpCostBreakdown(config, interval, 'LONG', costMultiplier, marketType);

  const mult = Math.max(0.5, costMultiplier);
  const mode = config.costs.executionMode;
  const executionModel: ScalpExecutionModelLabel =
    mode === 'maker_limit' ? 'naive_touch_baseline' : 'taker_market_sim';
  const entryFeeRate =
    ((mode === 'maker_limit' ? config.costs.makerFeeBps : config.costs.takerFeeBps) * mult) / 10_000;
  const entrySlipRate =
    ((mode === 'maker_limit' ? config.costs.makerSlippageBps : config.costs.takerSlippageBps) * mult) /
    10_000;
  const takerFeeRate = (config.costs.takerFeeBps * mult) / 10_000;
  const takerSlipRate = (config.costs.takerSlippageBps * mult) / 10_000;
  const halfSpreadRate = (config.costs.spreadBps * mult) / 10_000 / 2;
  const entryImpactRate = entrySlipRate + halfSpreadRate;
  const fallbackFundingRate8h = marketType === 'spot' ? 0 : (config.costs.fundingRate8hBps * mult) / 10_000;
  const intervalMins = INTERVAL_MS[interval] / 60_000;

  const fundingHistory = params.fundingHistory ?? [];
  const fundingHistoryStatus: ScalpFundingStatus =
    params.fundingHistoryStatus ?? (fundingHistory.length > 0 ? 'AVAILABLE' : 'UNAVAILABLE');
  const fundingHistoryNote =
    params.fundingHistoryNote ??
    (marketType === 'spot'
      ? 'Spot market: perpetual funding disabled (0 bps).'
      : fundingHistory.length > 0
        ? `Using ${fundingHistory.length} historical funding settlements.`
        : 'Historical funding unavailable; using configured fallback funding estimate.');

  let cash = Math.max(100, startingBalanceUsd);
  let peakEquity = cash;
  let maxDrawdownUsd = 0;
  let maxDrawdownPct = 0;
  let idleBars = 0;
  let prevEquity = cash;

  let utcDay = '';
  let dailyRealizedUsd = 0;
  let dailyTradesCount = 0;
  let dailyProfitLocked = false;
  let dailyLossHalted = false;
  let consecutiveLosses = 0;
  let cooldownRemaining = 0;
  let ddBreakerTripped = false;

  const rejections: ScalpRejectionStats = {
    costGate: 0,
    liquiditySpread: 0,
    volatility: 0,
    cooldown: 0,
    frequencyCap: 0,
    dailyProfitLock: 0,
    dailyLossLimit: 0,
    drawdownBreaker: 0,
    noSignal: 0,
    nonFiniteRejected: 0,
  };
  let ordersSubmitted = 0;
  let sizingTooSmall = 0;
  const rawSignals = {
    total: 0,
    long: 0,
    short: 0,
    byStyle: {
      short_momentum: 0,
      micro_trend: 0,
      ema_pullback: 0,
      vwap_reversion: 0,
      range_scalp: 0,
    } as Record<ScalpStyle, number>,
  };

  const trades: ScalpTradeRecord[] = [];
  const equityCurve: ScalpBacktestResult['equityCurve'] = [];
  const barReturns: number[] = [];

  const benchStartPrice = safeCandles[Math.min(startIdx, safeCandles.length - 1)]?.close || 1;

  let open: {
    style: ScalpStyle;
    entryRegime: MarketRegime;
    side: 'LONG' | 'SHORT';
    entryBarIdx: number;
    entryTime: number;
    entryRawPrice: number;
    entryPrice: number;
    quantity: number;
    notionalUsd: number;
    stopLossPrice: number;
    takeProfitPrice: number;
    entryFeeUsd: number;
    entrySpreadUsd: number;
    entrySlippageUsd: number;
  } | null = null;

  const closeOpen = (
    exitRawPrice: number,
    exitTime: number,
    exitIdx: number,
    exitReason: ScalpTradeRecord['exitReason'],
    isCloseOfBarExit: boolean
  ) => {
    if (!open) return;
    // Only TAKE_PROFIT in maker_limit mode receives maker exit assumptions; all emergency exits are TAKER.
    const exitIsMaker = exitReason === 'TAKE_PROFIT' && mode === 'maker_limit';
    const exitFeeRate = exitIsMaker ? entryFeeRate : takerFeeRate;
    const exitSlipRate = exitIsMaker ? entrySlipRate : takerSlipRate;
    const exitImpactRate = exitSlipRate + halfSpreadRate;

    const exitPrice =
      open.side === 'LONG' ? exitRawPrice * (1 - exitImpactRate) : exitRawPrice * (1 + exitImpactRate);
    const exitFeeUsd = open.quantity * exitPrice * exitFeeRate;
    const exitSlipUsd = exitRawPrice * exitSlipRate * open.quantity;
    const exitSpreadUsd = exitRawPrice * halfSpreadRate * open.quantity;

    // C4: Inclusive bar count for bar-close exits (TP/SL/END_OF_DATA); exact diff for bar-open TIME_STOP.
    const barsHeld = isCloseOfBarExit
      ? Math.max(1, exitIdx - open.entryBarIdx + 1)
      : Math.max(1, exitIdx - open.entryBarIdx);
    const holdMinutes = barsHeld * intervalMins;
    const fundingPeriods = holdMinutes / (8 * 60);

    let fundingUsd = 0;
    let fundingSource: ScalpTradeRecord['fundingSource'] = 'none';
    if (marketType === 'usd_m_perpetual') {
      const funding = computeTradeFunding({
        notionalUsd: open.notionalUsd,
        entryTime: open.entryTime,
        exitTime,
        side: open.side,
        fundingHistory,
        fundingHistoryStatus,
        fallbackRate8h: fallbackFundingRate8h,
        fallbackPeriods: fundingPeriods,
        costMultiplier: mult,
      });
      fundingUsd = funding.fundingUsd;
      fundingSource = funding.source;
    }

    const grossPnlUsd =
      open.side === 'LONG'
        ? (exitRawPrice - open.entryRawPrice) * open.quantity
        : (open.entryRawPrice - exitRawPrice) * open.quantity;
    const feesUsd = open.entryFeeUsd + exitFeeUsd;
    const spreadUsd = open.entrySpreadUsd + exitSpreadUsd;
    const slippageUsd = open.entrySlippageUsd + exitSlipUsd;
    const adverseSelectionUsd = 0;
    const netPnlUsd =
      (open.side === 'LONG'
        ? (exitPrice - open.entryPrice) * open.quantity
        : (open.entryPrice - exitPrice) * open.quantity) -
      feesUsd -
      fundingUsd -
      adverseSelectionUsd;

    cash += open.notionalUsd + netPnlUsd;
    dailyRealizedUsd += netPnlUsd;

    if (netPnlUsd <= 0) {
      consecutiveLosses += 1;
      if (consecutiveLosses >= config.risk.consecutiveLossesForCooldown) {
        cooldownRemaining = config.risk.cooldownBarsAfterLosses;
        consecutiveLosses = 0;
      }
    } else {
      consecutiveLosses = 0;
    }

    const equityNow = cash;
    if (
      config.risk.dailyProfitProtectionPct > 0 &&
      dailyRealizedUsd >= equityNow * (config.risk.dailyProfitProtectionPct / 100)
    ) {
      dailyProfitLocked = true;
    }
    if (dailyRealizedUsd <= -(equityNow * (config.risk.dailyLossLimitPct / 100))) {
      dailyLossHalted = true;
    }

    trades.push({
      id: `sc_${trades.length + 1}`,
      symbol,
      interval,
      style: open.style,
      entryRegime: open.entryRegime,
      side: open.side,
      executionMode: mode,
      executionModel,
      marketType,
      entryTime: open.entryTime,
      exitTime,
      utcDay: new Date(exitTime).toISOString().slice(0, 10),
      entryRawPrice: open.entryRawPrice,
      exitRawPrice,
      entryPrice: open.entryPrice,
      exitPrice,
      quantity: open.quantity,
      notionalUsd: open.notionalUsd,
      grossPnlUsd,
      entryFeeUsd: open.entryFeeUsd,
      exitFeeUsd,
      feesUsd,
      spreadUsd,
      slippageUsd,
      fundingUsd,
      adverseSelectionUsd,
      fundingSource,
      entryWasMaker: mode === 'maker_limit',
      exitWasMaker: exitIsMaker,
      netPnlUsd,
      returnPct: open.notionalUsd > 0 ? (netPnlUsd / open.notionalUsd) * 100 : 0,
      targetNetProfitPct: config.targetNetProfitPct,
      barsHeld,
      holdMinutes,
      exitReason,
    });
    open = null;
  };

  for (let i = startIdx; i <= endIdx; i++) {
    const bar = safeCandles[i];
    const sigIdx = i - 1;
    const barDay = new Date(bar.openTime).toISOString().slice(0, 10);
    if (barDay !== utcDay) {
      utcDay = barDay;
      dailyRealizedUsd = 0;
      dailyTradesCount = 0;
      dailyProfitLocked = false;
      dailyLossHalted = false;
    }

    if (cooldownRemaining > 0 && !open) {
      cooldownRemaining -= 1;
    }

    let closedThisBar = false;

    // 1. Manage existing open position causally:
    //    C6: TIME_STOP executes at bar.open, so it MUST be checked before intrabar high/low SL/TP!
    if (open) {
      const barsHeldAtOpen = i - open.entryBarIdx;
      if (barsHeldAtOpen >= config.maxHoldBars) {
        closeOpen(bar.open, bar.openTime, i, 'TIME_STOP', false);
        closedThisBar = true;
      } else {
        const hitSl =
          (open.side === 'LONG' && bar.low <= open.stopLossPrice) ||
          (open.side === 'SHORT' && bar.high >= open.stopLossPrice);
        const hitTp =
          (open.side === 'LONG' && bar.high >= open.takeProfitPrice) ||
          (open.side === 'SHORT' && bar.low <= open.takeProfitPrice);

        if (hitSl) {
          const stopFillPrice = resolveStopLossFillPrice(open.side, open.stopLossPrice, bar.open);
          closeOpen(stopFillPrice, bar.closeTime, i, 'STOP_LOSS', true);
          closedThisBar = true;
        } else if (hitTp) {
          closeOpen(open.takeProfitPrice, bar.closeTime, i, 'TAKE_PROFIT', true);
          closedThisBar = true;
        }
      }
    }

    // 2. C1: Never enter on the same bar in which an existing position was closed!
    if (!open && !closedThisBar) {
      idleBars += 1;
      const equityNow = cash;
      if (ddBreakerTripped) {
        rejections.drawdownBreaker += 1;
      } else if (dailyLossHalted) {
        rejections.dailyLossLimit += 1;
      } else if (dailyProfitLocked) {
        rejections.dailyProfitLock += 1;
      } else if (cooldownRemaining > 0) {
        rejections.cooldown += 1;
      } else if (dailyTradesCount >= config.risk.maxTradesPerDay) {
        rejections.frequencyCap += 1;
      } else {
        const evalRes = evaluateScalpBar({
          candles: safeCandles,
          ind,
          idx: sigIdx,
          interval,
          cfg: config,
          costMultiplier,
          styleOnly,
          marketType,
        });
        for (const rs of evalRes.diagnostics.rawSignals) {
          rawSignals.total += 1;
          if (rs.side === 'LONG') rawSignals.long += 1;
          else rawSignals.short += 1;
          rawSignals.byStyle[rs.style] += 1;
        }

        if (!evalRes.candidate) {
          if (evalRes.rejectType === 'nonFiniteRejected') {
            rejections.nonFiniteRejected = (rejections.nonFiniteRejected ?? 0) + 1;
          } else if (evalRes.rejectType) {
            rejections[evalRes.rejectType] = (rejections[evalRes.rejectType] ?? 0) + 1;
          }
        } else {
          const cand = evalRes.candidate;
          const slFrac = Math.max(0.001, cand.stopGrossPct / 100);
          const tpFrac = cand.targetGrossPct / 100;
          const volScale = evalRes.atrPct > 0.6 ? Math.max(0.5, 0.6 / evalRes.atrPct) : 1.0;
          const maxPosUsd = equityNow * (Math.min(config.risk.maxPositionPct, config.risk.maxTotalExposurePct) / 100);
          const riskSizedUsd = (equityNow * ((config.risk.riskPerTradePct * volScale) / 100)) / slFrac;
          const notionalUsd = Math.min(cash * 0.96, maxPosUsd, riskSizedUsd);

          if (notionalUsd >= 15) {
            const entryPrice =
              cand.side === 'LONG' ? bar.open * (1 + entryImpactRate) : bar.open * (1 - entryImpactRate);
            const quantity = notionalUsd / entryPrice;
            const entryFeeUsd = notionalUsd * entryFeeRate;
            const entrySlipUsd = bar.open * entrySlipRate * quantity;
            const entrySpreadUsd = bar.open * halfSpreadRate * quantity;
            cash -= notionalUsd;
            dailyTradesCount += 1;
            ordersSubmitted += 1;

            const tpRaw =
              cand.side === 'LONG' ? bar.open * (1 + tpFrac) : Math.max(bar.open * 0.05, bar.open * (1 - tpFrac));
            const slRaw =
              cand.side === 'LONG' ? Math.max(bar.open * 0.05, bar.open * (1 - slFrac)) : bar.open * (1 + slFrac);

            open = {
              style: cand.style,
              entryRegime: evalRes.regime,
              side: cand.side,
              entryBarIdx: i,
              entryTime: bar.openTime,
              entryRawPrice: bar.open,
              entryPrice,
              quantity,
              notionalUsd,
              stopLossPrice: slRaw,
              takeProfitPrice: tpRaw,
              entryFeeUsd,
              entrySpreadUsd,
              entrySlippageUsd: entrySlipUsd,
            };
          } else {
            sizingTooSmall += 1;
            rejections.volatility += 1;
          }
        }
      }
    }

    // 3. Mark-to-market equity
    const unrealized = open
      ? (open.side === 'LONG'
          ? (bar.close - open.entryPrice) * open.quantity
          : (open.entryPrice - bar.close) * open.quantity) - open.entryFeeUsd
      : 0;
    const equity = cash + (open ? open.notionalUsd + unrealized : 0);
    if (equity > peakEquity) peakEquity = equity;
    const ddUsd = Math.max(0, peakEquity - equity);
    const ddPct = peakEquity > 0 ? (ddUsd / peakEquity) * 100 : 0;
    if (ddUsd > maxDrawdownUsd) maxDrawdownUsd = ddUsd;
    if (ddPct > maxDrawdownPct) maxDrawdownPct = ddPct;
    if (ddPct >= config.risk.maxDrawdownPct) ddBreakerTripped = true;
    if (prevEquity > 0) barReturns.push((equity - prevEquity) / prevEquity);
    prevEquity = equity;

    equityCurve.push({
      time: bar.closeTime,
      equityUsd: Number(equity.toFixed(2)),
      drawdownPct: Number(ddPct.toFixed(2)),
    });
  }

  if (open && endIdx >= startIdx) {
    closeOpen(safeCandles[endIdx].close, safeCandles[endIdx].closeTime, endIdx, 'END_OF_DATA', true);
  }

  const endClose = safeCandles[Math.min(endIdx, safeCandles.length - 1)]?.close || benchStartPrice;
  const buyAndHoldReturnPct = ((endClose - benchStartPrice) / benchStartPrice) * 100;
  const candleSpan = Math.max(0, endIdx - startIdx + 1);
  const firstTime = safeCandles[startIdx]?.openTime ?? 0;
  const lastTime = safeCandles[endIdx]?.closeTime ?? 0;

  const metrics = computeScalpFrequencyMetrics({
    startingBalanceUsd,
    endingBalanceUsd: cash,
    buyAndHoldReturnPct,
    trades,
    barReturns,
    candleCount: candleSpan,
    interval,
    idleBars,
    maxDrawdownPct,
    maxDrawdownUsd,
    rejections,
    spanMs: Math.max(INTERVAL_MS[interval], lastTime - firstTime),
  });

  const nonFiniteCount = rejections.nonFiniteRejected ?? 0;
  const exclusiveSum =
    rejections.costGate +
    rejections.liquiditySpread +
    rejections.volatility +
    rejections.cooldown +
    rejections.frequencyCap +
    rejections.dailyProfitLock +
    rejections.dailyLossLimit +
    rejections.drawdownBreaker +
    rejections.noSignal +
    nonFiniteCount +
    ordersSubmitted;

  return {
    id: `scbt_${crypto.randomUUID().slice(0, 10)}`,
    symbol,
    interval,
    source,
    marketType,
    executionModel,
    fundingHistoryStatus,
    fundingHistoryNote,
    candleCount: candleSpan,
    firstTime,
    lastTime,
    config,
    costBreakdown,
    metrics,
    trades,
    equityCurve,
    rejectionDiagnostics: {
      evaluatedBars: idleBars,
      exclusive: {
        ...rejections,
        nonFiniteRejected: nonFiniteCount,
        sizingTooSmall,
        ordersSubmitted,
      },
      exclusiveSum,
      nonFiniteCount,
      rawSignals,
      sideCosts: {
        long: costBreakdown,
        short: computeScalpCostBreakdown(config, interval, 'SHORT', costMultiplier, marketType),
      },
    },
  };
}

/**
 * Evaluates all 7 required quantitative gates honestly.
 * Never approves high-win-rate strategies with negative expectancy or fragile 2x cost survival.
 */
export function evaluateScalpGates(params: {
  full: ScalpFrequencyMetrics;
  test: ScalpFrequencyMetrics;
  stress2x: ScalpFrequencyMetrics;
  maxDrawdownLimitPct: number;
}): {
  gates: ScalpGateCheck[];
  verdict: ValidationVerdict;
  verdictReasons: string[];
  credibilityStatement: string;
} {
  const { full, test, stress2x, maxDrawdownLimitPct } = params;
  const regWithTrades = full.byRegime.filter((r) => r.trades >= 3);
  const profitableRegimes = regWithTrades.filter((r) => r.netProfitUsd > 0).length;
  const severeLossRegimes = regWithTrades.filter((r) => r.netProfitUsd < -150).length;

  const gates: ScalpGateCheck[] = [
    {
      label: 'Positive Net Expectancy',
      passed: full.expectancyUsd > 0 && full.netProfitUsd > 0,
      actual: `$${full.expectancyUsd.toFixed(2)}/trade (${full.netRoiPct >= 0 ? '+' : ''}${full.netRoiPct.toFixed(2)}%)`,
      required: '> $0.00/trade',
    },
    {
      label: 'Profit Factor > 1.15',
      passed: full.profitFactor !== null && full.profitFactor > 1.15,
      actual: full.profitFactor !== null ? full.profitFactor.toFixed(2) : '—',
      required: '> 1.15',
    },
    {
      label: 'Untouched OOS Test Profitable',
      passed: test.totalTrades >= 8 && test.netRoiPct > 0 && (test.profitFactor === null || test.profitFactor > 1.0),
      actual: `${test.netRoiPct >= 0 ? '+' : ''}${test.netRoiPct.toFixed(2)}% (${test.totalTrades}t, PF ${test.profitFactor?.toFixed(2) ?? '—'})`,
      required: '> 0%, PF > 1.00, >= 8t',
    },
    {
      label: 'Survives 2× Transaction Costs',
      passed: stress2x.netRoiPct > 0 && (stress2x.profitFactor === null || stress2x.profitFactor > 1.0),
      actual: `${stress2x.netRoiPct >= 0 ? '+' : ''}${stress2x.netRoiPct.toFixed(2)}% (PF ${stress2x.profitFactor?.toFixed(2) ?? '—'})`,
      required: '> 0% ROI at 2× costs',
    },
    {
      label: 'Controlled Max Drawdown',
      passed: full.maxDrawdownPct <= maxDrawdownLimitPct,
      actual: `${full.maxDrawdownPct.toFixed(2)}%`,
      required: `<= ${maxDrawdownLimitPct.toFixed(1)}%`,
    },
    {
      label: 'Sufficient Closed Trades',
      passed: full.totalTrades >= 30 && test.totalTrades >= 10,
      actual: `${full.totalTrades} full / ${test.totalTrades} OOS`,
      required: '>= 30 full / >= 10 OOS',
    },
    {
      label: 'Multi-Regime Stability',
      passed: regWithTrades.length >= 2 && profitableRegimes >= 2 && severeLossRegimes === 0,
      actual: `${profitableRegimes}/${regWithTrades.length} profitable regimes`,
      required: '>= 2 profitable, 0 severe loss',
    },
  ];

  const failedHard = gates.filter(
    (g) => !g.passed && g.label !== 'Sufficient Closed Trades'
  );
  const sampleLow = full.totalTrades < 30 || test.totalTrades < 10;

  let verdict: ValidationVerdict;
  if (full.totalTrades < 10) {
    verdict = 'INCONCLUSIVE';
  } else if (failedHard.length === 0 && !sampleLow) {
    verdict = 'VALIDATED';
  } else if (full.netProfitUsd > 0 && test.netRoiPct > 0 && sampleLow) {
    verdict = 'INCONCLUSIVE';
  } else {
    verdict = 'REJECTED';
  }

  const verdictReasons = gates.filter((g) => !g.passed).map((g) => `${g.label}: actual ${g.actual} (required ${g.required}).`);
  const credibilityStatement =
    verdict === 'VALIDATED'
      ? 'Passed all 7 historical scalping gates. Continue forward PAPER verification before trusting consistency.'
      : verdict === 'INCONCLUSIVE'
        ? 'Insufficient closed trades to establish statistical credibility. Keep collecting PAPER samples.'
        : 'Not credible net of execution costs: failed strict profitability, 2× cost stress, OOS, or stability gates.';

  return { gates, verdict, verdictReasons, credibilityStatement };
}

/**
 * Head-to-head comparison between Frequent/Scalp Engine and existing Adaptive AI Ensemble
 * on identical candles and execution cost parameters.
 */
export function runScalpComparison(params: {
  symbol: string;
  interval: ScalpInterval;
  source: ExchangeSource;
  marketType?: MarketInstrumentType;
  candles: OhlcvCandle[];
  config: ScalpConfig;
  fundingHistory?: HistoricalFundingRate[];
  fundingHistoryStatus?: ScalpFundingStatus;
  fundingHistoryNote?: string;
  adaptiveBaseConfig?: AdaptiveEnsembleConfig;
  startingBalanceUsd?: number;
}): ScalpComparisonReport {
  const { symbol, interval, source, config, startingBalanceUsd = 10_000 } = params;
  const marketType: MarketInstrumentType = params.marketType ?? 'usd_m_perpetual';
  const closed = params.candles.filter((c) => c.closed);
  const safeCandles = closed.length >= 120 ? closed : params.candles;
  const warmup = Math.max(56, config.filters.vwapWindow + 1);
  const usable = Math.max(0, safeCandles.length - warmup);
  const purge = 8;
  const trainBars = Math.floor((usable - purge * 2) * 0.5);
  const valBars = Math.floor((usable - purge * 2) * 0.25);

  const trainStart = warmup;
  const trainEnd = trainStart + trainBars - 1;
  const valStart = trainEnd + purge + 1;
  const valEnd = valStart + valBars - 1;
  const testStart = valEnd + purge + 1;
  const testEnd = safeCandles.length - 1;

  const ind = buildScalpIndicators(safeCandles, config.filters.vwapWindow);
  const commonBt = {
    symbol,
    interval,
    source,
    marketType,
    candles: safeCandles,
    config,
    fundingHistory: params.fundingHistory,
    fundingHistoryStatus: params.fundingHistoryStatus,
    fundingHistoryNote: params.fundingHistoryNote,
    startingBalanceUsd,
    precomputedIndicators: ind,
  };

  const fullBt = runScalpBacktest({ ...commonBt, startIndex: trainStart, endIndex: testEnd });
  const trainBt = runScalpBacktest({ ...commonBt, startIndex: trainStart, endIndex: trainEnd });
  const valBt = runScalpBacktest({ ...commonBt, startIndex: valStart, endIndex: valEnd });
  const testBt = runScalpBacktest({ ...commonBt, startIndex: testStart, endIndex: testEnd });
  const stress2xBt = runScalpBacktest({ ...commonBt, startIndex: trainStart, endIndex: testEnd, costMultiplier: 2 });

  // Match Adaptive AI Ensemble to the EXACT same execution cost assumptions for apples-to-apples comparison
  const baseAdaptive = params.adaptiveBaseConfig
    ? JSON.parse(JSON.stringify(params.adaptiveBaseConfig)) as AdaptiveEnsembleConfig
    : createDefaultAdaptiveConfig();
  baseAdaptive.allowShort = config.filters.allowShort;
  baseAdaptive.costs = {
    ...baseAdaptive.costs,
    takerBps:
      config.costs.executionMode === 'maker_limit'
        ? config.costs.makerFeeBps
        : config.costs.takerFeeBps,
    makerBps: config.costs.makerFeeBps,
    slippageBps:
      config.costs.executionMode === 'maker_limit'
        ? config.costs.makerSlippageBps
        : config.costs.takerSlippageBps,
    spreadBps: config.costs.spreadBps,
    fundingRate8hBps: config.costs.fundingRate8hBps,
  };

  const adaptiveFull = runAdaptiveBacktest({
    symbol,
    interval: interval as MarketInterval,
    source,
    candles: safeCandles,
    config: baseAdaptive,
    startingBalanceUsd,
    startIndex: trainStart,
    endIndex: testEnd,
    includeBaselines: false,
  });
  const adaptiveTest = runAdaptiveBacktest({
    symbol,
    interval: interval as MarketInterval,
    source,
    candles: safeCandles,
    config: baseAdaptive,
    startingBalanceUsd,
    startIndex: testStart,
    endIndex: testEnd,
    includeBaselines: false,
  });

  const evalVerdict = evaluateScalpGates({
    full: fullBt.metrics,
    test: testBt.metrics,
    stress2x: stress2xBt.metrics,
    maxDrawdownLimitPct: config.risk.maxDrawdownPct,
  });

  return {
    id: `sccmp_${crypto.randomUUID().slice(0, 10)}`,
    ranAt: new Date().toISOString(),
    symbol,
    interval,
    source,
    marketType: fullBt.marketType,
    executionModel: fullBt.executionModel,
    fundingHistoryStatus: fullBt.fundingHistoryStatus,
    fundingHistoryNote: fullBt.fundingHistoryNote,
    candleCount: testEnd - trainStart + 1,
    executionMode: config.costs.executionMode,
    targetNetProfitPct: config.targetNetProfitPct,
    costBreakdown: fullBt.costBreakdown,
    splitInfo: {
      trainBars: Math.max(0, trainEnd - trainStart + 1),
      purgeEmbargoBars: purge,
      validationBars: Math.max(0, valEnd - valStart + 1),
      testBars: Math.max(0, testEnd - testStart + 1),
    },
    full: fullBt.metrics,
    train: trainBt.metrics,
    validation: valBt.metrics,
    test: testBt.metrics,
    stress2x: stress2xBt.metrics,
    adaptiveEnsembleFull: adaptiveFull.metrics,
    adaptiveEnsembleTest: adaptiveTest.metrics,
    gates: evalVerdict.gates,
    verdict: evalVerdict.verdict,
    verdictReasons: evalVerdict.verdictReasons,
    credibilityStatement:
      fullBt.executionModel === 'naive_touch_baseline'
        ? `[Naive touch baseline — NOT simulated maker fills] ${evalVerdict.credibilityStatement}`
        : evalVerdict.credibilityStatement,
    equityCurve: fullBt.equityCurve,
    trades: fullBt.trades.slice(-150),
  };
}

/**
 * Sweeps small net-profit targets (0.10%, 0.15%, 0.20%, 0.30%, 0.40%) across both
 * maker_limit and taker_market modes (plus individual styles on default mode).
 * Ranks strictly by TRAIN + VAL score (never peeks at untouched final TEST).
 */
export function runScalpTargetOptimization(params: {
  symbol: string;
  interval: ScalpInterval;
  source: ExchangeSource;
  candles: OhlcvCandle[];
  baseConfig: ScalpConfig;
  startingBalanceUsd?: number;
}): ScalpOptimizationReport {
  const { symbol, interval, source, baseConfig, startingBalanceUsd = 10_000 } = params;
  const closed = params.candles.filter((c) => c.closed);
  const safeCandles = closed.length >= 120 ? closed : params.candles;
  const ind = buildScalpIndicators(safeCandles, baseConfig.filters.vwapWindow);

  const warmup = Math.max(56, baseConfig.filters.vwapWindow + 1);
  const usable = Math.max(0, safeCandles.length - warmup);
  const purge = 8;
  const trainBars = Math.floor((usable - purge * 2) * 0.5);
  const valBars = Math.floor((usable - purge * 2) * 0.25);
  const trainStart = warmup;
  const trainEnd = trainStart + trainBars - 1;
  const valStart = trainEnd + purge + 1;
  const valEnd = valStart + valBars - 1;
  const testStart = valEnd + purge + 1;
  const testEnd = safeCandles.length - 1;

  const rows: ScalpTargetOptimizationRow[] = [];

  const evalCombo = (
    executionMode: ScalpExecutionMode,
    targetNetProfitPct: number,
    styleGroup: 'ensemble' | ScalpStyle
  ) => {
    const cfg = cloneScalpConfig(baseConfig);
    cfg.costs.executionMode = executionMode;
    cfg.targetNetProfitPct = targetNetProfitPct;

    const styleOnly = styleGroup === 'ensemble' ? undefined : styleGroup;
    const cost = computeScalpCostBreakdown(cfg, interval, 'LONG');

    const full = runScalpBacktest({
      symbol, interval, source, candles: safeCandles, config: cfg, startingBalanceUsd,
      startIndex: trainStart, endIndex: testEnd, styleOnly, precomputedIndicators: ind,
    });
    const train = runScalpBacktest({
      symbol, interval, source, candles: safeCandles, config: cfg, startingBalanceUsd,
      startIndex: trainStart, endIndex: trainEnd, styleOnly, precomputedIndicators: ind,
    });
    const val = runScalpBacktest({
      symbol, interval, source, candles: safeCandles, config: cfg, startingBalanceUsd,
      startIndex: valStart, endIndex: valEnd, styleOnly, precomputedIndicators: ind,
    });
    const test = runScalpBacktest({
      symbol, interval, source, candles: safeCandles, config: cfg, startingBalanceUsd,
      startIndex: testStart, endIndex: testEnd, styleOnly, precomputedIndicators: ind,
    });
    const stress2x = runScalpBacktest({
      symbol, interval, source, candles: safeCandles, config: cfg, startingBalanceUsd,
      startIndex: trainStart, endIndex: testEnd, costMultiplier: 2, styleOnly, precomputedIndicators: ind,
    });

    const v = evaluateScalpGates({
      full: full.metrics,
      test: test.metrics,
      stress2x: stress2x.metrics,
      maxDrawdownLimitPct: cfg.risk.maxDrawdownPct,
    });

    // Strict TRAIN+VAL score (never touches final test metrics for ranking!)
    const trainValRoi = train.metrics.netRoiPct * 0.45 + val.metrics.netRoiPct * 0.55;
    const valPf = val.metrics.profitFactor ?? (val.metrics.netProfitUsd > 0 ? 1.5 : 0.5);
    const ddPenalty = Math.max(0, Math.max(train.metrics.maxDrawdownPct, val.metrics.maxDrawdownPct) - 3) * 0.5;
    const samplePenalty = val.metrics.totalTrades < 5 ? 3 : 0;
    const score = Number((trainValRoi + Math.min(2, valPf - 1) * 1.5 - ddPenalty - samplePenalty).toFixed(3));

    rows.push({
      executionMode,
      targetNetProfitPct,
      styleGroup,
      roundTripCostPct: cost.totalCostPct,
      requiredGrossTpPct: cost.requiredGrossTpPct,
      costToGrossRatio: cost.costToGrossRatio,
      fullRoiPct: Number(full.metrics.netRoiPct.toFixed(2)),
      fullTrades: full.metrics.totalTrades,
      avgTradesPerDay: Number(full.metrics.avgTradesPerDay.toFixed(1)),
      medianHoldMinutes: full.metrics.medianHoldMinutes !== null ? Number(full.metrics.medianHoldMinutes.toFixed(1)) : null,
      winRatePct: Number(full.metrics.winRatePct.toFixed(1)),
      profitFactor: full.metrics.profitFactor !== null ? Number(full.metrics.profitFactor.toFixed(2)) : null,
      expectancyUsd: Number(full.metrics.expectancyUsd.toFixed(2)),
      maxDrawdownPct: Number(full.metrics.maxDrawdownPct.toFixed(2)),
      profitableDaysPct: Number(full.metrics.profitableDaysPct.toFixed(1)),
      costsAsPctOfGrossProfit: full.metrics.costsAsPctOfGrossProfit,
      testRoiPct: Number(test.metrics.netRoiPct.toFixed(2)),
      testTrades: test.metrics.totalTrades,
      testPf: test.metrics.profitFactor !== null ? Number(test.metrics.profitFactor.toFixed(2)) : null,
      stress2xRoiPct: Number(stress2x.metrics.netRoiPct.toFixed(2)),
      stress2xPf: stress2x.metrics.profitFactor !== null ? Number(stress2x.metrics.profitFactor.toFixed(2)) : null,
      verdict: v.verdict,
      score,
    });
  };

  // Sweep all 5 net profit targets on BOTH maker_limit and taker_market
  for (const mode of ['maker_limit', 'taker_market'] as ScalpExecutionMode[]) {
    for (const target of SCALP_TARGET_GRID) {
      evalCombo(mode, target, 'ensemble');
    }
  }

  // Sweep individual styles on maker_limit at 0.20% & 0.30% net target
  const styles: ScalpStyle[] = ['short_momentum', 'micro_trend', 'ema_pullback', 'vwap_reversion', 'range_scalp'];
  for (const st of styles) {
    evalCombo('maker_limit', 0.2, st);
    evalCombo('maker_limit', 0.3, st);
  }

  rows.sort((a, b) => b.score - a.score);
  const bestByTrainVal = rows.find((r) => r.fullTrades >= 10) ?? rows[0] ?? null;
  const validatedCount = rows.filter((r) => r.verdict === 'VALIDATED').length;
  const summary = bestByTrainVal
    ? `Swept ${rows.length} target/mode/style combos on ${symbol} ${interval}. ${validatedCount} passed all 7 gates. Top TRAIN+VAL pick: ${bestByTrainVal.styleGroup} (${bestByTrainVal.executionMode}, +${bestByTrainVal.targetNetProfitPct.toFixed(2)}% net target) — full ${bestByTrainVal.fullRoiPct >= 0 ? '+' : ''}${bestByTrainVal.fullRoiPct}%, OOS ${bestByTrainVal.testRoiPct >= 0 ? '+' : ''}${bestByTrainVal.testRoiPct}%, 2× cost ${bestByTrainVal.stress2xRoiPct >= 0 ? '+' : ''}${bestByTrainVal.stress2xRoiPct}% (${bestByTrainVal.verdict}).`
    : `No combinations evaluated for ${symbol} ${interval}.`;

  return {
    id: `scopt_${crypto.randomUUID().slice(0, 10)}`,
    ranAt: new Date().toISOString(),
    symbol,
    interval,
    source,
    candleCount: safeCandles.length,
    rows,
    bestByTrainVal,
    summary,
  };
}

/**
 * Multi-asset × short-timeframe matrix across 1m, 3m, 5m, 15m.
 * Strictly requires USD-M perpetual futures OHLCV data (no Spot fallback).
 */
export async function runScalpMatrix(params: {
  symbols: string[];
  intervals: ScalpInterval[];
  config: ScalpConfig;
  startingBalanceUsd?: number;
  limit?: number;
  fetchKlinesFn?: (
    symbol: string,
    interval: MarketInterval,
    limit?: number,
    forceRefresh?: boolean
  ) => Promise<FuturesKlinesResponse | MarketKlinesResponse>;
}): Promise<ScalpMatrixReport> {
  const {
    symbols,
    intervals,
    config,
    startingBalanceUsd = 10_000,
    limit = 900,
  } = params;

  const cells: ScalpMatrixCell[] = [];
  for (const rawSym of symbols) {
    const symbol = normalizeSymbol(rawSym);
    for (const interval of intervals) {
      const klines = params.fetchKlinesFn
        ? await params.fetchKlinesFn(symbol, interval, limit)
        : await fetchFuturesKlines(symbol, interval, limit);
      assertPerpetualMarketData(klines.marketType, `runScalpMatrix(${symbol} ${interval})`);
      const futuresPayload = klines as Partial<FuturesKlinesResponse>;
      const cmp = runScalpComparison({
        symbol,
        interval,
        source: klines.source,
        marketType: klines.marketType,
        candles: klines.candles,
        config,
        fundingHistory: futuresPayload.fundingHistory,
        fundingHistoryStatus: futuresPayload.fundingHistoryStatus,
        fundingHistoryNote: futuresPayload.fundingHistoryNote,
        startingBalanceUsd,
      });
      cells.push({
        symbol,
        interval,
        source: klines.source,
        marketType: cmp.marketType,
        executionModel: cmp.executionModel,
        fundingHistoryStatus: cmp.fundingHistoryStatus,
        candleCount: cmp.candleCount,
        executionMode: cmp.executionMode,
        targetNetProfitPct: cmp.targetNetProfitPct,
        fullRoiPct: Number(cmp.full.netRoiPct.toFixed(2)),
        testRoiPct: Number(cmp.test.netRoiPct.toFixed(2)),
        stress2xRoiPct: Number(cmp.stress2x.netRoiPct.toFixed(2)),
        totalTrades: cmp.full.totalTrades,
        avgTradesPerDay: Number(cmp.full.avgTradesPerDay.toFixed(1)),
        medianHoldMinutes:
          cmp.full.medianHoldMinutes !== null ? Number(cmp.full.medianHoldMinutes.toFixed(1)) : null,
        winRatePct: Number(cmp.full.winRatePct.toFixed(1)),
        profitFactor: cmp.full.profitFactor !== null ? Number(cmp.full.profitFactor.toFixed(2)) : null,
        maxDrawdownPct: Number(cmp.full.maxDrawdownPct.toFixed(2)),
        profitableDaysPct: Number(cmp.full.profitableDaysPct.toFixed(1)),
        costsAsPctOfGrossProfit: cmp.full.costsAsPctOfGrossProfit,
        verdict: cmp.verdict,
        verdictReasons: cmp.verdictReasons,
      });
    }
  }

  const validated = cells.filter((c) => c.verdict === 'VALIDATED').length;
  const inconclusive = cells.filter((c) => c.verdict === 'INCONCLUSIVE').length;
  const rejected = cells.filter((c) => c.verdict === 'REJECTED').length;

  return {
    id: `scmat_${crypto.randomUUID().slice(0, 10)}`,
    ranAt: new Date().toISOString(),
    symbols: symbols.map((s) => normalizeSymbol(s)),
    intervals,
    executionMode: config.costs.executionMode,
    targetNetProfitPct: config.targetNetProfitPct,
    cells,
    summary: `Scanned ${cells.length} USD-M perp markets (${config.costs.executionMode} / naive_touch_baseline, +${config.targetNetProfitPct.toFixed(2)}% net target): ${validated} validated, ${inconclusive} inconclusive, ${rejected} rejected.`,
  };
}
