import crypto from 'node:crypto';
import type {
  ExchangeSource,
  MarketInstrumentType,
  MarketInterval,
  MarketKlinesResponse,
  OhlcvCandle,
  StrategyConfig,
} from '../../../src/aiTypes.ts';
import type { AdaptiveEnsembleConfig, ValidationVerdict } from '../../../src/adaptiveTypes.ts';
import type {
  ColdStartExpectancyDiagnostic,
  ExecutionMatrixCell,
  ExecutionMatrixReport,
  ExecutionOptimizationReport,
  ExecutionRejectionStats,
  MakerSimConfig,
  NetExpectancyEstimate,
  PendingMakerOrder,
  RealisticMakerCostModel,
  RealisticScalpMetrics,
  RealisticScalpTradeRecord,
  ScalpBenchmarkRow,
  ScalpBootstrapCi,
  ScalpConfig,
  ScalpCostSensitivityRow,
  ScalpExecutionModelLabel,
  ScalpFundingStatus,
  ScalpGateCheck,
  ScalpInterval,
  ScalpParamStability,
  ScalpParamStabilityRow,
  ScalpRejectionDiagnostics,
  ScalpRejectionReasonDetail,
  ScalpSignalCandidate,
  ScalpStyle,
  SpecialistAuditRow,
  TargetSlOptRow,
  WalkForwardScalpFold,
} from '../../../src/scalpTypes.ts';
import { SCALP_TARGET_GRID } from '../../../src/scalpTypes.ts';
import { runBacktestOnCandles } from '../backtester.ts';
import {
  assertPerpetualMarketData,
  fetchFuturesKlines,
  resolveFundingRate8hAtTime,
  type FuturesKlinesResponse,
  type HistoricalFundingRate,
} from '../futuresMarketData.ts';
import { INTERVAL_MS, normalizeSymbol } from '../marketData.ts';
import { createDefaultAdaptiveConfig } from './defaults.ts';
import { runAdaptiveBacktest } from './ensembleEngine.ts';
import {
  computeMakerLimitPrice,
  createDefaultMakerSimConfig,
  doesMakerTpFill,
  emptyMakerStats,
  finalizeMakerStats,
  simulateMakerOrderBar,
} from './makerExecutionSim.ts';
import {
  buildScalpIndicators,
  cloneScalpConfig,
  computeRealisticMakerCostModel,
  computeScalpCostBreakdown,
  computeScalpFrequencyMetrics,
  computeSignedFundingFraction,
  createDefaultScalpConfig,
  evaluateScalpBar,
  runScalpBacktest,
  type ScalpIndicators,
} from './scalpEngine.ts';

/**
 * Splits ONLY the untouched test window into disjoint chronological OOS subfolds.
 * The selected configuration must be calibrated before testStart; no fold may overlap
 * train/validation data. Folds are sequential test slices, not independently re-trained folds.
 */
export interface SequentialOosSubfoldRange {
  fold: number;
  startIndex: number;
  endIndex: number;
  testBars: number;
}

export function buildSequentialOosSubfoldRanges(
  testStart: number,
  testEnd: number,
  maxFolds = 4,
  minBarsPerFold = 16
): SequentialOosSubfoldRange[] {
  if (
    !Number.isInteger(testStart) || !Number.isInteger(testEnd) ||
    !Number.isInteger(maxFolds) || !Number.isInteger(minBarsPerFold) ||
    testStart < 0 || testEnd < testStart || maxFolds < 2 || minBarsPerFold < 1
  ) return [];

  const totalBars = testEnd - testStart + 1;
  const foldCount = Math.min(maxFolds, Math.floor(totalBars / minBarsPerFold));
  if (foldCount < 2) return [];

  const baseBars = Math.floor(totalBars / foldCount);
  const ranges: SequentialOosSubfoldRange[] = [];
  let cursor = testStart;
  for (let i = 0; i < foldCount; i++) {
    const bars = i === foldCount - 1 ? testEnd - cursor + 1 : baseBars;
    const endIndex = cursor + bars - 1;
    ranges.push({ fold: i + 1, startIndex: cursor, endIndex, testBars: bars });
    cursor = endIndex + 1;
  }
  return ranges;
}

export function emptyExecutionRejections(): ExecutionRejectionStats {
  return {
    negativeExpectancy: 0,
    costGate: 0,
    htfFilter: 0,
    momentumExhaustion: 0,
    falseBreakout: 0,
    liquiditySpread: 0,
    volatility: 0,
    cooldown: 0,
    frequencyCap: 0,
    dailyProfitLock: 0,
    dailyLossLimit: 0,
    drawdownBreaker: 0,
    lowConfidence: 0,
    noSignal: 0,
  };
}

/**
 * Strictly causal higher-timeframe trend bias computed ONLY from closed base bars <= idx.
 * Aggregates recent blocks into synthetic HTF bars (4x on 15m, 6x on 1m/3m/5m) to avoid look-ahead.
 */
export function computeCausalHtfTrend(
  candles: OhlcvCandle[],
  idx: number,
  interval: ScalpInterval
): { bias: 'BULL' | 'BEAR' | 'NEUTRAL'; slopePct: number } {
  const factor = interval === '15m' ? 4 : 6;
  const needed = factor * 24;
  if (idx + 1 < needed) return { bias: 'NEUTRAL', slopePct: 0 };

  // Build synthetic completed HTF closes ending EXACTLY at idx (no future bars!)
  const htfCloses: number[] = [];
  const start = idx - needed + 1;
  for (let b = start + factor - 1; b <= idx; b += factor) {
    htfCloses.push(candles[b].close);
  }
  if (htfCloses.length < 18) return { bias: 'NEUTRAL', slopePct: 0 };

  // Compute EMA(8) and EMA(18) on synthetic HTF closes
  const ema = (arr: number[], period: number): number[] => {
    const out: number[] = [];
    const k = 2 / (period + 1);
    let prev = arr.slice(0, period).reduce((a, x) => a + x, 0) / period;
    for (let i = period - 1; i < arr.length; i++) {
      if (i > period - 1) prev = arr[i] * k + prev * (1 - k);
      out.push(prev);
    }
    return out;
  };
  const eFast = ema(htfCloses, 8);
  const eSlow = ema(htfCloses, 18);
  const fNow = eFast[eFast.length - 1];
  const fPrev = eFast[Math.max(0, eFast.length - 3)];
  const sNow = eSlow[eSlow.length - 1];
  const slopePct = fPrev > 0 ? ((fNow - fPrev) / fPrev) * 100 : 0;

  if (fNow > sNow && slopePct > 0.02) return { bias: 'BULL', slopePct };
  if (fNow < sNow && slopePct < -0.02) return { bias: 'BEAR', slopePct };
  return { bias: 'NEUTRAL', slopePct };
}

/**
 * Momentum exhaustion & false breakout detector (strictly causal on completed bar `idx`).
 */
export function detectEntryQualityHazard(params: {
  candles: OhlcvCandle[];
  ind: ScalpIndicators;
  idx: number;
  side: 'LONG' | 'SHORT';
  style: ScalpStyle;
}): { hazard: 'momentumExhaustion' | 'falseBreakout' | null; reason: string } {
  const { candles, ind, idx, side, style } = params;
  const bar = candles[idx];
  const atr = ind.atr10[idx] ?? bar.close * 0.002;
  const atrPct = bar.close > 0 ? (atr / bar.close) * 100 : 0;
  const rsi7 = ind.rsi7[idx] ?? 50;
  const range = Math.max(1e-9, bar.high - bar.low);
  const upperWick = (bar.high - Math.max(bar.open, bar.close)) / range;
  const lowerWick = (Math.min(bar.open, bar.close) - bar.low) / range;
  const closePos = (bar.close - bar.low) / range;

  // Momentum exhaustion guard: avoid chasing parabolic 3-bar extensions
  if (idx >= 3 && (style === 'short_momentum' || style === 'micro_trend')) {
    const prev3 = candles[idx - 3].close;
    const ret3Pct = prev3 > 0 ? ((bar.close - prev3) / prev3) * 100 : 0;
    if (side === 'LONG' && (ret3Pct > atrPct * 2.6 || rsi7 > 77)) {
      return {
        hazard: 'momentumExhaustion',
        reason: `Momentum exhaustion: 3-bar move +${ret3Pct.toFixed(2)}% or RSI7 ${rsi7.toFixed(0)} overextended.`,
      };
    }
    if (side === 'SHORT' && (ret3Pct < -atrPct * 2.6 || rsi7 < 23)) {
      return {
        hazard: 'momentumExhaustion',
        reason: `Momentum exhaustion: 3-bar move ${ret3Pct.toFixed(2)}% or RSI7 ${rsi7.toFixed(0)} oversold.`,
      };
    }
  }

  // False breakout guard: reject long opposing rejection wicks on impulse/trend entries
  if (style === 'short_momentum' || style === 'micro_trend' || style === 'ema_pullback') {
    if (side === 'LONG' && (upperWick >= 0.48 || closePos < 0.45)) {
      return {
        hazard: 'falseBreakout',
        reason: `False breakout wick: upper wick ${(upperWick * 100).toFixed(0)}%, closePos ${(closePos * 100).toFixed(0)}%.`,
      };
    }
    if (side === 'SHORT' && (lowerWick >= 0.48 || closePos > 0.55)) {
      return {
        hazard: 'falseBreakout',
        reason: `False breakdown wick: lower wick ${(lowerWick * 100).toFixed(0)}%, closePos ${(closePos * 100).toFixed(0)}%.`,
      };
    }
  }

  return { hazard: null, reason: '' };
}

const BAYESIAN_PRIOR_WIN_PROB = 0.52;
const BAYESIAN_PRIOR_PSEUDO_OBS = 10;
const MAX_CANDIDATE_CONFIDENCE = 0.95;

/**
 * Solves exact break-even win probability p* where:
 *   p * (tpGross - tpCost) - (1 - p) * (slGross + slCost) = 0
 * Returns null if TP cannot cover its own maker cost or denominator <= 0.
 */
export function solveBreakEvenWinProb(params: {
  tpGrossPct: number;
  slGrossPct: number;
  tpCostPct: number;
  slCostPct: number;
}): number | null {
  const { tpGrossPct, slGrossPct, tpCostPct, slCostPct } = params;
  const netWin = tpGrossPct - tpCostPct;
  const netLoss = slGrossPct + slCostPct;
  if (!Number.isFinite(netWin) || !Number.isFinite(netLoss)) return null;
  if (netWin <= 0) return null;
  if (netLoss <= 0) return 0;
  const denom = netWin + netLoss;
  if (denom <= 0) return null;
  return netLoss / denom;
}

/**
 * Pure diagnostic explaining whether positive expected net expectancy is mathematically
 * reachable under the Bayesian cold-start prior and current config. Never alters gate decisions.
 */
export function computeColdStartExpectancyDiagnostic(params: {
  candidate: ScalpSignalCandidate;
  interval: ScalpInterval;
  cfg: ScalpConfig;
  makerCfg: MakerSimConfig;
  sampleSizeForPrior: number;
  confAdjust: number;
  winProbUsed: number;
  expectedGrossProfitPct: number;
  expectedCostPct: number;
  costModel: RealisticMakerCostModel;
  expectedNetPnlPct: number;
  costToGrossRatio: number;
  rewardToRiskNet: number;
  minConfidence: number;
  costMultiplier: number;
  marketType: MarketInstrumentType;
  tpCostPct: number;
  slCostPct: number;
}): ColdStartExpectancyDiagnostic {
  const {
    candidate,
    interval,
    cfg,
    makerCfg,
    sampleSizeForPrior,
    confAdjust,
    winProbUsed,
    expectedGrossProfitPct,
    expectedCostPct,
    costModel,
    expectedNetPnlPct,
    costToGrossRatio,
    rewardToRiskNet,
    minConfidence,
    costMultiplier,
    marketType,
    tpCostPct,
    slCostPct,
  } = params;

  const maxConfAdjust = Math.max(-0.04, Math.min(0.05, (MAX_CANDIDATE_CONFIDENCE - 0.58) * 0.16));
  const maxReachableColdStartWinProb = Math.max(0.25, Math.min(0.75, BAYESIAN_PRIOR_WIN_PROB + maxConfAdjust));

  const minRequiredWinProb = solveBreakEvenWinProb({
    tpGrossPct: candidate.targetGrossPct,
    slGrossPct: candidate.stopGrossPct,
    tpCostPct,
    slCostPct,
  });

  // Evaluate best-case TP reachable under current config (adaptive 1.45x max TP cap, stopLossRatio floor 0.55)
  const baseSideCost = computeScalpCostBreakdown(cfg, interval, candidate.side, costMultiplier, marketType);
  const maxAdaptiveTpPct = cfg.useAdaptiveTargets
    ? baseSideCost.requiredGrossTpPct * 1.45
    : baseSideCost.requiredGrossTpPct;
  const minPossibleSlPct = maxAdaptiveTpPct * Math.max(0.55, cfg.stopLossRatio);
  const minRequiredWinProbAtMaxAdaptiveTp = solveBreakEvenWinProb({
    tpGrossPct: maxAdaptiveTpPct,
    slGrossPct: minPossibleSlPct,
    tpCostPct,
    slCostPct,
  });

  const nonFinite =
    !Number.isFinite(candidate.confidence) ||
    !Number.isFinite(candidate.targetGrossPct) ||
    !Number.isFinite(candidate.stopGrossPct) ||
    !Number.isFinite(expectedNetPnlPct) ||
    !Number.isFinite(expectedCostPct) ||
    !Number.isFinite(winProbUsed);

  const reachableUnderCurrentCandidate =
    !nonFinite &&
    minRequiredWinProb !== null &&
    maxReachableColdStartWinProb > minRequiredWinProb;

  const reachableUnderCurrentConfig =
    !nonFinite &&
    minRequiredWinProbAtMaxAdaptiveTp !== null &&
    maxReachableColdStartWinProb > minRequiredWinProbAtMaxAdaptiveTp &&
    tpCostPct < maxAdaptiveTpPct;

  let blockingConstraint: ColdStartExpectancyDiagnostic['blockingConstraint'] = 'none';
  let explanation = '';

  if (nonFinite) {
    blockingConstraint = 'non_finite';
    explanation = 'Candidate or cost calculation produced NaN/Infinity; rejected defensively.';
  } else if (candidate.confidence < minConfidence) {
    blockingConstraint = 'low_confidence';
    explanation = `Confidence ${(candidate.confidence * 100).toFixed(1)}% is below floor ${(minConfidence * 100).toFixed(1)}%.`;
  } else if (costToGrossRatio > cfg.filters.maxCostToGrossRatio) {
    blockingConstraint = 'cost_to_gross_ratio_cap';
    explanation = `Blended expected cost ratio ${(costToGrossRatio * 100).toFixed(1)}% exceeds cap ${(cfg.filters.maxCostToGrossRatio * 100).toFixed(0)}%.`;
  } else if (rewardToRiskNet < cfg.filters.minRewardToRisk) {
    blockingConstraint = 'reward_to_risk_floor';
    explanation = `Blended net R:R ${rewardToRiskNet.toFixed(2)} is below floor ${cfg.filters.minRewardToRisk.toFixed(2)}.`;
  } else if (minRequiredWinProb === null) {
    blockingConstraint = 'tp_cannot_cover_costs';
    explanation = `TP gross (${candidate.targetGrossPct.toFixed(4)}%) does not exceed maker TP cost (${tpCostPct.toFixed(4)}%).`;
  } else if (expectedNetPnlPct <= 0) {
    blockingConstraint = 'cold_start_prior_cap_below_breakeven';
    const maxCfgStr =
      minRequiredWinProbAtMaxAdaptiveTp !== null
        ? `${(minRequiredWinProbAtMaxAdaptiveTp * 100).toFixed(2)}%`
        : 'unreachable';
    explanation =
      `Break-even p*=${(minRequiredWinProb * 100).toFixed(2)}% exceeds used pWin=${(winProbUsed * 100).toFixed(2)}% ` +
      `(n=${sampleSizeForPrior}, prior=${(BAYESIAN_PRIOR_WIN_PROB * 100).toFixed(1)}%, confAdj=${(confAdjust * 100).toFixed(2)}%, ` +
      `max cold-start pWin=${(maxReachableColdStartWinProb * 100).toFixed(2)}%, best-config p*=${maxCfgStr}, ` +
      `reachableUnderCurrentConfig=${reachableUnderCurrentConfig}). ` +
      `TP=${candidate.targetGrossPct.toFixed(4)}%, SL=${candidate.stopGrossPct.toFixed(4)}%, ` +
      `E[Gross]=${expectedGrossProfitPct.toFixed(4)}%, E[Cost]=${expectedCostPct.toFixed(4)}%, E[Net]=${expectedNetPnlPct.toFixed(4)}%.`;
  } else {
    explanation =
      `Reachable and approved: E[Net]=+${expectedNetPnlPct.toFixed(4)}% ` +
      `(pWin=${(winProbUsed * 100).toFixed(2)}% > p*=${(minRequiredWinProb * 100).toFixed(2)}%).`;
  }

  void makerCfg;
  return {
    confidence: candidate.confidence,
    priorWinProb: BAYESIAN_PRIOR_WIN_PROB,
    priorPseudoObservations: BAYESIAN_PRIOR_PSEUDO_OBS,
    sampleSizeForPrior,
    confAdjust,
    winProbUsed,
    maxReachableColdStartWinProb,
    targetGrossPct: candidate.targetGrossPct,
    stopGrossPct: candidate.stopGrossPct,
    expectedGrossProfitPct,
    expectedCostPct,
    costModel,
    expectedNetPnlPct,
    minRequiredWinProb,
    minRequiredWinProbAtMaxAdaptiveTp,
    reachableUnderCurrentCandidate,
    reachableUnderCurrentConfig,
    blockingConstraint,
    explanation,
  };
}

/**
 * Pre-trade Net Expectancy Engine (single source of truth via computeRealisticMakerCostModel):
 *   Expected Net P&L = p * (targetGross - makerTpCost) - (1-p) * (stopGross + emergencyTakerCost)
 *                    = E[Gross] - E[BlendedCost]
 * Uses Bayesian-shrunk empirical win rate strictly from prior closed trades (never future data).
 * Rejects NaN/Infinity defensively. Diagnostic never modifies the gate decision.
 */
export function evaluateNetExpectancy(params: {
  candidate: ScalpSignalCandidate;
  interval: ScalpInterval;
  cfg: ScalpConfig;
  makerCfg: MakerSimConfig;
  pastTrades: RealisticScalpTradeRecord[];
  /** Signal-bar open time; only trades closed strictly before this timestamp may inform the prior. */
  asOfTimeMs?: number;
  costMultiplier?: number;
  minConfidence?: number;
  marketType?: MarketInstrumentType;
}): NetExpectancyEstimate {
  const {
    candidate,
    interval,
    cfg,
    makerCfg,
    pastTrades,
    asOfTimeMs = Number.POSITIVE_INFINITY,
    costMultiplier = 1,
    minConfidence = 0.48,
    marketType = 'usd_m_perpetual',
  } = params;

  const mult = Math.max(0.5, costMultiplier);
  // Store history is newest-first; backtest history may be chronological. Normalize both
  // by exit time, exclude trades not closed before this signal bar, then take the latest 30.
  const stylePast = pastTrades
    .filter((t) => t.style === candidate.style && Number.isFinite(t.exitTime) && t.exitTime < asOfTimeMs)
    .sort((a, b) => b.exitTime - a.exitTime)
    .slice(0, 30);
  const n = stylePast.length;
  const empiricalWins = stylePast.filter((t) => t.netPnlUsd > 0).length;
  const confAdjust = Math.max(-0.04, Math.min(0.05, (candidate.confidence - 0.58) * 0.16));
  const winProbUsed = Math.max(
    0.25,
    Math.min(0.75, (empiricalWins + BAYESIAN_PRIOR_PSEUDO_OBS * BAYESIAN_PRIOR_WIN_PROB) / (n + BAYESIAN_PRIOR_PSEUDO_OBS) + confAdjust)
  );
  const lossProb = 1 - winProbUsed;

  const costModel = computeRealisticMakerCostModel({
    cfg,
    makerCfg,
    interval,
    side: candidate.side,
    winProb: winProbUsed,
    costMultiplier: mult,
    marketType,
  });

  const {
    entryFeePct,
    exitFeeBlendedPct,
    spreadBlendedPct: spreadPct,
    slippageBlendedPct,
    fundingPct,
    expectedAdverseSelectionPct,
    totalExpectedCostPct,
  } = costModel.blendedRoundTrip;

  const tpCostPct = costModel.makerTpExit.totalCostPct;
  const slCostPct = costModel.emergencyTakerExit.totalCostPct;

  const expectedGrossProfitPct = winProbUsed * candidate.targetGrossPct - lossProb * candidate.stopGrossPct;
  const expectedNetPnlPct = expectedGrossProfitPct - totalExpectedCostPct;
  const costToGrossRatio =
    candidate.targetGrossPct > 0 ? totalExpectedCostPct / candidate.targetGrossPct : 1;

  // Conditional outcomes use UNBLENDED exit costs (no accidental lossProb damping on SL spread/slippage!)
  const netWinIfTp = candidate.targetGrossPct - tpCostPct;
  const netLossIfStop = candidate.stopGrossPct + slCostPct;
  const rewardToRiskNet = netLossIfStop > 0 ? Math.max(0, netWinIfTp / netLossIfStop) : 0;

  const hasNonFinite =
    !Number.isFinite(candidate.confidence) ||
    !Number.isFinite(candidate.targetGrossPct) ||
    !Number.isFinite(candidate.stopGrossPct) ||
    !Number.isFinite(winProbUsed) ||
    !Number.isFinite(totalExpectedCostPct) ||
    !Number.isFinite(expectedGrossProfitPct) ||
    !Number.isFinite(expectedNetPnlPct) ||
    !Number.isFinite(costToGrossRatio) ||
    !Number.isFinite(rewardToRiskNet);

  const diagnostic = computeColdStartExpectancyDiagnostic({
    candidate,
    interval,
    cfg,
    makerCfg,
    sampleSizeForPrior: n,
    confAdjust,
    winProbUsed,
    expectedGrossProfitPct,
    expectedCostPct: totalExpectedCostPct,
    costModel,
    expectedNetPnlPct,
    costToGrossRatio,
    rewardToRiskNet,
    minConfidence,
    costMultiplier: mult,
    marketType,
    tpCostPct,
    slCostPct,
  });

  const base = {
    winProbUsed: Number.isFinite(winProbUsed) ? Number(winProbUsed.toFixed(3)) : 0,
    sampleSizeForPrior: n,
    expectedGrossProfitPct: Number.isFinite(expectedGrossProfitPct) ? Number(expectedGrossProfitPct.toFixed(4)) : 0,
    entryFeePct: Number.isFinite(entryFeePct) ? Number(entryFeePct.toFixed(4)) : 0,
    exitFeeBlendedPct: Number.isFinite(exitFeeBlendedPct) ? Number(exitFeeBlendedPct.toFixed(4)) : 0,
    spreadPct: Number.isFinite(spreadPct) ? Number(spreadPct.toFixed(4)) : 0,
    slippageBlendedPct: Number.isFinite(slippageBlendedPct) ? Number(slippageBlendedPct.toFixed(4)) : 0,
    fundingPct: Number.isFinite(fundingPct) ? Number(fundingPct.toFixed(4)) : 0,
    expectedAdverseSelectionPct: Number.isFinite(expectedAdverseSelectionPct)
      ? Number(expectedAdverseSelectionPct.toFixed(4))
      : 0,
    totalExpectedCostPct: Number.isFinite(totalExpectedCostPct) ? Number(totalExpectedCostPct.toFixed(4)) : 0,
    expectedNetPnlPct: Number.isFinite(expectedNetPnlPct) ? Number(expectedNetPnlPct.toFixed(4)) : 0,
    costToGrossRatio: Number.isFinite(costToGrossRatio) ? Number(costToGrossRatio.toFixed(4)) : 1,
    rewardToRiskNet: Number.isFinite(rewardToRiskNet) ? Number(rewardToRiskNet.toFixed(3)) : 0,
    costModel,
    diagnostic,
  };

  if (hasNonFinite) {
    return {
      ...base,
      allowed: false,
      reason: 'Non-finite input or expectancy calculation (NaN/Infinity).',
    };
  }
  if (candidate.confidence < minConfidence) {
    return {
      ...base,
      allowed: false,
      reason: `Low confidence ${(candidate.confidence * 100).toFixed(0)}% < ${(minConfidence * 100).toFixed(0)}%.`,
    };
  }
  if (costToGrossRatio > cfg.filters.maxCostToGrossRatio) {
    return {
      ...base,
      allowed: false,
      reason: `Expected cost ratio ${(costToGrossRatio * 100).toFixed(1)}% > cap ${(cfg.filters.maxCostToGrossRatio * 100).toFixed(0)}%.`,
    };
  }
  if (rewardToRiskNet < cfg.filters.minRewardToRisk) {
    return {
      ...base,
      allowed: false,
      reason: `Blended net R:R ${rewardToRiskNet.toFixed(2)} < floor ${cfg.filters.minRewardToRisk.toFixed(2)}.`,
    };
  }
  if (expectedNetPnlPct <= 0) {
    return {
      ...base,
      allowed: false,
      reason: `Negative expected net expectancy (${expectedNetPnlPct.toFixed(3)}%/trade at pWin ${(winProbUsed * 100).toFixed(1)}%).`,
    };
  }

  return {
    ...base,
    allowed: true,
    reason: `Positive expected net edge +${expectedNetPnlPct.toFixed(3)}% (pWin ${(winProbUsed * 100).toFixed(1)}%, cost ${(costToGrossRatio * 100).toFixed(0)}% of TP).`,
  };
}

/**
 * Deterministic PRNG for reproducible block bootstrap confidence intervals.
 */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function computeScalpBootstrap(
  trades: RealisticScalpTradeRecord[],
  iterations = 500
): ScalpBootstrapCi | null {
  if (trades.length < 8) return null;
  const rets = trades.map((t) => t.returnPct);
  const n = rets.length;
  const blockSize = Math.max(2, Math.min(5, Math.floor(Math.sqrt(n))));
  const rng = mulberry32(42_026);
  const means: number[] = [];

  for (let it = 0; it < iterations; it++) {
    let sum = 0;
    let count = 0;
    while (count < n) {
      const start = Math.floor(rng() * Math.max(1, n - blockSize + 1));
      for (let k = 0; k < blockSize && count < n; k++) {
        sum += rets[start + k];
        count += 1;
      }
    }
    means.push(sum / n);
  }
  means.sort((a, b) => a - b);
  const lo = means[Math.floor(iterations * 0.025)];
  const hi = means[Math.min(iterations - 1, Math.floor(iterations * 0.975))];
  const pos = means.filter((m) => m > 0).length;
  const meanTrade = rets.reduce((a, b) => a + b, 0) / n;
  return {
    iterations,
    meanTradeReturnPct: Number(meanTrade.toFixed(4)),
    ci95LowPct: Number(lo.toFixed(4)),
    ci95HighPct: Number(hi.toFixed(4)),
    probPositiveExpectancyPct: Number(((pos / iterations) * 100).toFixed(1)),
  };
}

export interface RealisticBacktestOutput {
  marketType: MarketInstrumentType;
  executionModel: ScalpExecutionModelLabel;
  fundingHistoryStatus: ScalpFundingStatus;
  fundingHistoryNote: string;
  metrics: RealisticScalpMetrics;
  trades: RealisticScalpTradeRecord[];
  equityCurve: Array<{ time: number; equityUsd: number; drawdownPct: number }>;
}

/**
 * Strictly causal realistic maker-limit execution backtester.
 * - Evaluates bar `i-1` signal, posts resting limit order at bar `i`.
 * - NEVER assumes fill on mere touch; requires penetration + volume ratio.
 * - Never closes and re-enters/submits on the same bar index `i`.
 * - Checks TIME_STOP at bar.open strictly before intrabar SL/TP.
 * - Supports partial fills with explicit remainder cancellation/tracking, TTL expiration,
 *   runaway drift cancel / 1 replace, and adverse selection included in totalCostsUsd.
 * - TP exits rest as maker; SL / TIME_STOP / END_OF_DATA exits cross book as taker with slippage.
 */
/**
 * Funding accounting for realistic maker backtests.
 * AVAILABLE history charges only actual settlements crossed by the position;
 * incomplete/unavailable history retains the configured duration-based estimate.
 */
export function computeRealisticMakerFundingUsd(params: {
  fundingHistory: HistoricalFundingRate[];
  fundingHistoryStatus: ScalpFundingStatus;
  entryTime: number;
  exitTime: number;
  notionalUsd: number;
  side: 'LONG' | 'SHORT';
  marketType: MarketInstrumentType;
  fallbackRate8h: number;
  costMultiplier?: number;
}): { fundingUsd: number; source: RealisticScalpTradeRecord['fundingSource'] } {
  const {
    fundingHistory, fundingHistoryStatus, entryTime, exitTime, notionalUsd,
    side, marketType, fallbackRate8h, costMultiplier = 1,
  } = params;
  if (marketType === 'spot') return { fundingUsd: 0, source: 'none' };
  const sign = side === 'LONG' ? 1 : -1;
  const mult = Math.max(0.5, costMultiplier);
  if (fundingHistoryStatus === 'AVAILABLE') {
    const settledRate = fundingHistory
      .filter((item) => item.fundingTime > entryTime && item.fundingTime <= exitTime)
      .reduce((sum, item) => sum + item.fundingRate, 0);
    return {
      fundingUsd: notionalUsd * settledRate * sign * mult,
      source: 'historical',
    };
  }
  const holdHours = Math.max(0, exitTime - entryTime) / (60 * 60 * 1000);
  return {
    fundingUsd: notionalUsd * fallbackRate8h * (holdHours / 8) * sign,
    source: 'estimated_fallback',
  };
}

export function runRealisticScalpBacktest(params: {
  symbol: string;
  interval: ScalpInterval;
  source: ExchangeSource;
  marketType?: MarketInstrumentType;
  candles: OhlcvCandle[];
  config: ScalpConfig;
  makerConfig: MakerSimConfig;
  fundingHistory?: HistoricalFundingRate[];
  fundingHistoryStatus?: ScalpFundingStatus;
  fundingHistoryNote?: string;
  startingBalanceUsd?: number;
  startIndex?: number;
  endIndex?: number;
  costMultiplier?: number;
  requireHtfConfirm?: boolean;
  styleOnly?: ScalpStyle;
  precomputedIndicators?: ScalpIndicators;
}): RealisticBacktestOutput {
  const {
    symbol,
    interval,
    candles,
    config,
    makerConfig,
    startingBalanceUsd = 10_000,
    costMultiplier = 1,
    requireHtfConfirm = true,
    styleOnly,
  } = params;

  const marketType: MarketInstrumentType = params.marketType ?? 'usd_m_perpetual';
  if (marketType === 'spot' && (config.filters.allowShort || config.costs.fundingRate8hBps !== 0)) {
    throw new Error(
      'Market-type integrity violation in runRealisticScalpBacktest: Spot OHLCV data cannot be used with short selling or perpetual funding rates.'
    );
  }

  const fundingHistory = params.fundingHistory ?? [];
  const fundingHistoryStatus: ScalpFundingStatus =
    params.fundingHistoryStatus ?? (fundingHistory.length > 0 ? 'AVAILABLE' : 'UNAVAILABLE');
  const fundingHistoryNote =
    params.fundingHistoryNote ??
    (fundingHistory.length > 0
      ? `Using ${fundingHistory.length} historical USD-M perpetual funding rate records.`
      : `Historical funding rates unavailable; using configured fallback (${config.costs.fundingRate8hBps} bps / 8h).`);

  const closed = candles.filter((c) => c.closed);
  const safeCandles = closed.length >= 60 ? closed : candles;
  const warmup = Math.max(56, config.filters.vwapWindow + 1);
  const startIdx = Math.max(warmup, params.startIndex ?? warmup);
  const endIdx = Math.min(safeCandles.length - 1, params.endIndex ?? safeCandles.length - 1);
  const ind = params.precomputedIndicators ?? buildScalpIndicators(safeCandles, config.filters.vwapWindow);

  const mult = Math.max(0.5, costMultiplier);
  const makerFeeRate = (config.costs.makerFeeBps * mult) / 10_000;
  const emergencyFeeRate = (makerConfig.emergencyExitFeeBps * mult) / 10_000;
  const emergencySlipRate = (makerConfig.emergencyExitSlippageBps * mult) / 10_000;
  const halfSpreadRate = (config.costs.spreadBps * mult) / 10_000 / 2;
  const emergencyImpact = emergencySlipRate + halfSpreadRate;
  const fallbackFundingRate8h =
    marketType === 'spot' ? 0 : (config.costs.fundingRate8hBps * mult) / 10_000;
  const intervalMins = INTERVAL_MS[interval] / 60_000;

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

  const execStats = emptyMakerStats();
  const fillRatios: number[] = [];
  const barsToFillList: number[] = [];
  const execRej = emptyExecutionRejections();
  let nonFiniteRejected = 0;
  let sizingTooSmall = 0;
  const overlapping = {
    liquiditySpread: 0,
    volatility: 0,
    costGateLong: 0,
    costGateShort: 0,
    costGateBothSides: 0,
    noSignalRaw: 0,
    htfFilter: 0,
    momentumExhaustion: 0,
    falseBreakout: 0,
    lowConfidence: 0,
    costGateExpectancy: 0,
    negativeExpectancy: 0,
    nonFiniteRejected: 0,
  };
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
  const candidatesByStage = {
    afterPreFilters: 0,
    afterPreFiltersLong: 0,
    afterPreFiltersShort: 0,
    afterHtfFilter: 0,
    afterHazardFilter: 0,
    afterExpectancyGate: 0,
    ordersSubmitted: 0,
  };
  const detailCounts = new Map<string, number>();
  const bumpDetail = (reason: string) => {
    detailCounts.set(reason, (detailCounts.get(reason) ?? 0) + 1);
  };
  const coldStartDiagnostics: ScalpRejectionDiagnostics['coldStartDiagnostics'] = {
    evaluatedCount: 0,
    unreachableCount: 0,
    sampleDiagnostic: null,
  };

  const trades: RealisticScalpTradeRecord[] = [];
  const equityCurve: RealisticBacktestOutput['equityCurve'] = [];
  const barReturns: number[] = [];
  const benchStartPrice = safeCandles[Math.min(startIdx, safeCandles.length - 1)]?.close || 1;

  let pending: (PendingMakerOrder & { submittedBarIdx: number }) | null = null;
  let open: {
    style: ScalpStyle;
    entryRegime: RealisticScalpTradeRecord['entryRegime'];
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
    adverseSelectionUsd: number;
    fillRatio: number;
    barsToFill: number;
    expectedNetAtEntryPct: number;
    requestedNotionalUsd: number;
    remainingNotionalUsd: number;
    remainderCancelledReason?: string;
  } | null = null;

  const closeOpen = (
    rawExitPrice: number,
    exitTime: number,
    exitIdx: number,
    reason: RealisticScalpTradeRecord['exitReason'],
    isMakerExit: boolean
  ) => {
    if (!open) return;
    const isEmergency = !isMakerExit;
    const exitPrice = isEmergency
      ? open.side === 'LONG'
        ? rawExitPrice * (1 - emergencyImpact)
        : rawExitPrice * (1 + emergencyImpact)
      : rawExitPrice;
    const exitFeeUsd = open.quantity * exitPrice * (isEmergency ? emergencyFeeRate : makerFeeRate);
    const exitSlipUsd = isEmergency ? rawExitPrice * emergencySlipRate * open.quantity : 0;
    const exitSpreadUsd = isEmergency ? rawExitPrice * halfSpreadRate * open.quantity : 0;
    const isCloseOfBarExit = reason !== 'TIME_STOP';
    const barsHeld = isCloseOfBarExit
      ? Math.max(1, exitIdx - open.entryBarIdx + 1)
      : Math.max(1, exitIdx - open.entryBarIdx);
    const holdMinutes = barsHeld * intervalMins;
    const fundingPeriods = holdMinutes / (8 * 60);

    const funding = computeRealisticMakerFundingUsd({
      fundingHistory,
      fundingHistoryStatus,
      entryTime: open.entryTime,
      exitTime,
      notionalUsd: open.notionalUsd,
      side: open.side,
      marketType,
      fallbackRate8h: fallbackFundingRate8h,
      costMultiplier: mult,
    });
    const fundingUsd = funding.fundingUsd;
    const fundingSource = funding.source;

    const grossPnlUsd =
      open.side === 'LONG'
        ? (rawExitPrice - open.entryRawPrice) * open.quantity
        : (open.entryRawPrice - rawExitPrice) * open.quantity;
    const feesUsd = open.entryFeeUsd + exitFeeUsd;
    const pnlAfterAdverseAndExit =
      (open.side === 'LONG'
        ? (exitPrice - open.entryPrice) * open.quantity
        : (open.entryPrice - exitPrice) * open.quantity) -
      feesUsd -
      fundingUsd -
      open.adverseSelectionUsd;

    cash += open.notionalUsd + pnlAfterAdverseAndExit;
    dailyRealizedUsd += pnlAfterAdverseAndExit;
    if (isMakerExit) execStats.makerTpExits += 1;
    else execStats.emergencyTakerExits += 1;
    execStats.totalAdverseSelectionUsd += open.adverseSelectionUsd;

    if (pnlAfterAdverseAndExit <= 0) {
      consecutiveLosses += 1;
      if (consecutiveLosses >= config.risk.consecutiveLossesForCooldown) {
        cooldownRemaining = config.risk.cooldownBarsAfterLosses;
        consecutiveLosses = 0;
      }
    } else {
      consecutiveLosses = 0;
    }
    if (
      config.risk.dailyProfitProtectionPct > 0 &&
      dailyRealizedUsd >= cash * (config.risk.dailyProfitProtectionPct / 100)
    ) {
      dailyProfitLocked = true;
    }
    if (dailyRealizedUsd <= -(cash * (config.risk.dailyLossLimitPct / 100))) {
      dailyLossHalted = true;
    }

    trades.push({
      id: `rbt_${trades.length + 1}`,
      symbol,
      interval,
      style: open.style,
      entryRegime: open.entryRegime,
      side: open.side,
      executionMode: 'maker_limit',
      executionModel: 'realistic_maker_limit_sim',
      marketType,
      entryTime: open.entryTime,
      exitTime,
      utcDay: new Date(exitTime).toISOString().slice(0, 10),
      entryRawPrice: open.entryRawPrice,
      exitRawPrice: rawExitPrice,
      entryPrice: open.entryPrice,
      exitPrice,
      quantity: open.quantity,
      notionalUsd: open.notionalUsd,
      grossPnlUsd,
      entryFeeUsd: open.entryFeeUsd,
      exitFeeUsd,
      feesUsd,
      spreadUsd: exitSpreadUsd,
      slippageUsd: exitSlipUsd,
      fundingUsd,
      fundingSource,
      netPnlUsd: pnlAfterAdverseAndExit,
      returnPct: open.notionalUsd > 0 ? (pnlAfterAdverseAndExit / open.notionalUsd) * 100 : 0,
      targetNetProfitPct: config.targetNetProfitPct,
      barsHeld,
      holdMinutes,
      exitReason: reason,
      fillRatio: open.fillRatio,
      barsToFill: open.barsToFill,
      entryWasMaker: true,
      exitWasMaker: isMakerExit,
      adverseSelectionUsd: open.adverseSelectionUsd,
      expectedNetAtEntryPct: open.expectedNetAtEntryPct,
      requestedNotionalUsd: open.requestedNotionalUsd,
      remainingNotionalUsd: open.remainingNotionalUsd,
      remainderCancelledReason: open.remainderCancelledReason,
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
    if (cooldownRemaining > 0 && !open && !pending) cooldownRemaining -= 1;

    const volSma = ind.volSma20[i] ?? bar.volume;
    const barVolRatio = volSma > 0 ? bar.volume / volSma : 1;
    let closedThisBar = false;

    // 1. Manage existing open position (TIME_STOP at bar.open FIRST, then SL conservatively, then TP trade-through)
    if (open) {
      const barsElapsed = i - open.entryBarIdx;
      if (barsElapsed >= config.maxHoldBars) {
        closeOpen(bar.open, bar.openTime, i, 'TIME_STOP', false);
        closedThisBar = true;
      } else {
        const hitSl =
          (open.side === 'LONG' && bar.low <= open.stopLossPrice) ||
          (open.side === 'SHORT' && bar.high >= open.stopLossPrice);
        const hitTp = doesMakerTpFill({
          side: open.side,
          tpPrice: open.takeProfitPrice,
          bar,
          volumeRatio: barVolRatio,
          cfg: makerConfig,
          costMultiplier: mult,
        });

        if (hitSl) {
          closeOpen(open.stopLossPrice, bar.closeTime, i, 'STOP_LOSS', false);
          closedThisBar = true;
        } else if (hitTp) {
          closeOpen(open.takeProfitPrice, bar.closeTime, i, 'TAKE_PROFIT', true);
          closedThisBar = true;
        }
      }
    }

    // 2. Advance resting maker limit order on bar `i` (never fill on same bar another position closed)
    if (pending && !open && !closedThisBar) {
      pending.ageBars += 1;
      const sim = simulateMakerOrderBar({
        order: pending,
        bar,
        volumeRatio: barVolRatio,
        cfg: makerConfig,
        costMultiplier: mult,
      });

      if (sim.outcome === 'FULL' || sim.outcome === 'PARTIAL') {
        const requestedNotional = pending.requestedNotionalUsd ?? pending.targetNotionalUsd;
        const incNotional = Math.min(cash * 0.96, pending.targetNotionalUsd * sim.fillFraction);
        const remainingNotionalUsd = Math.max(0, requestedNotional - incNotional);
        let remainderCancelledReason: string | undefined;

        if (incNotional >= 15) {
          const fillPrice = sim.fillPrice;
          const qty = incNotional / fillPrice;
          const entryFeeUsd = incNotional * makerFeeRate;
          const adverseSelectionUsd = incNotional * (sim.adverseSelectionBps / 10_000);
          cash -= incNotional;
          dailyTradesCount += 1;

          const fillRatio = requestedNotional > 0 ? incNotional / requestedNotional : 1;
          const barsToFill = Math.max(1, i - pending.submittedBarIdx);
          fillRatios.push(fillRatio);
          barsToFillList.push(barsToFill);
          if (sim.outcome === 'FULL') {
            execStats.fullFills += 1;
            if (remainingNotionalUsd > 0.01) {
              remainderCancelledReason = 'Cash cap reduced fill below requested notional';
              execStats.partialRemaindersCancelled = (execStats.partialRemaindersCancelled ?? 0) + 1;
              execStats.totalRemainderCancelledUsd =
                (execStats.totalRemainderCancelledUsd ?? 0) + remainingNotionalUsd;
            }
          } else {
            execStats.partialFills += 1;
            if (remainingNotionalUsd > 0.01) {
              remainderCancelledReason =
                'Unfilled remainder cancelled on partial fill (single-position risk rule)';
              execStats.partialRemaindersCancelled = (execStats.partialRemaindersCancelled ?? 0) + 1;
              execStats.totalRemainderCancelledUsd =
                (execStats.totalRemainderCancelledUsd ?? 0) + remainingNotionalUsd;
            }
          }

          const tpFrac = pending.targetGrossPct / 100;
          const slFrac = pending.stopGrossPct / 100;
          open = {
            style: pending.style,
            entryRegime: pending.entryRegime,
            side: pending.side,
            entryBarIdx: i,
            entryTime: bar.openTime,
            entryRawPrice: fillPrice,
            entryPrice: fillPrice,
            quantity: qty,
            notionalUsd: incNotional,
            stopLossPrice:
              pending.side === 'LONG'
                ? Math.max(fillPrice * 0.05, fillPrice * (1 - slFrac))
                : fillPrice * (1 + slFrac),
            takeProfitPrice:
              pending.side === 'LONG'
                ? fillPrice * (1 + tpFrac)
                : Math.max(fillPrice * 0.05, fillPrice * (1 - tpFrac)),
            entryFeeUsd,
            adverseSelectionUsd,
            fillRatio,
            barsToFill,
            expectedNetAtEntryPct: pending.expectedNetEdgePct,
            requestedNotionalUsd: requestedNotional,
            remainingNotionalUsd,
            remainderCancelledReason,
          };
        } else {
          execStats.cancelledOrders += 1;
          execStats.missedFills += 1;
          if (sim.outcome === 'PARTIAL') {
            execStats.partialRemaindersCancelled = (execStats.partialRemaindersCancelled ?? 0) + 1;
            execStats.totalRemainderCancelledUsd =
              (execStats.totalRemainderCancelledUsd ?? 0) + requestedNotional;
          }
        }
        pending = null;
      } else if (sim.outcome === 'EXPIRED') {
        execStats.expiredOrders += 1;
        execStats.missedFills += 1;
        pending = null;
      } else if (sim.outcome === 'CANCELLED') {
        execStats.cancelledOrders += 1;
        execStats.missedFills += 1;
        pending = null;
      } else if (sim.outcome === 'REPLACED' && sim.newLimitPrice) {
        pending.limitPrice = sim.newLimitPrice;
        pending.replacements += 1;
        execStats.replacedOrders += 1;
      }
    }

    // 3. Submit new resting limit order only when flat, no pending order, AND did not close on this bar
    if (!open && !pending && !closedThisBar) {
      idleBars += 1;
      if (ddBreakerTripped) {
        execRej.drawdownBreaker += 1;
        bumpDetail('risk:drawdownBreaker');
      } else if (dailyLossHalted) {
        execRej.dailyLossLimit += 1;
        bumpDetail('risk:dailyLossLimit');
      } else if (dailyProfitLocked) {
        execRej.dailyProfitLock += 1;
        bumpDetail('risk:dailyProfitLock');
      } else if (cooldownRemaining > 0) {
        execRej.cooldown += 1;
        bumpDetail('risk:cooldown');
      } else if (dailyTradesCount >= config.risk.maxTradesPerDay) {
        execRej.frequencyCap += 1;
        bumpDetail('risk:frequencyCap');
      } else {
        const evalRes = evaluateScalpBar({
          candles: safeCandles,
          ind,
          idx: sigIdx,
          interval,
          cfg: config,
          costMultiplier: mult,
          styleOnly,
          marketType,
        });

        // Record independent overlapping diagnostics (NOT mutually exclusive!)
        const pf = evalRes.diagnostics.preFilterFlags;
        if (pf.nonFinite) overlapping.nonFiniteRejected += 1;
        if (pf.liquiditySpread) overlapping.liquiditySpread += 1;
        if (pf.volatility) overlapping.volatility += 1;
        if (pf.costGateLong) overlapping.costGateLong += 1;
        if (pf.costGateShort) overlapping.costGateShort += 1;
        if (pf.costGateBothSides) overlapping.costGateBothSides += 1;
        if (evalRes.diagnostics.rawSignals.length === 0) {
          overlapping.noSignalRaw += 1;
        } else {
          for (const rs of evalRes.diagnostics.rawSignals) {
            rawSignals.total += 1;
            if (rs.side === 'LONG') rawSignals.long += 1;
            else rawSignals.short += 1;
            rawSignals.byStyle[rs.style] += 1;
          }
        }

        if (!evalRes.candidate) {
          if (evalRes.rejectType === 'nonFiniteRejected') {
            nonFiniteRejected += 1;
            bumpDetail('nonFinite:barInput');
          } else if (evalRes.rejectType === 'costGate') {
            execRej.costGate += 1;
            bumpDetail(evalRes.reason.includes('3×ATR') ? 'costGate:3xATR' : evalRes.reason.includes('Net R:R') ? 'costGate:netRR' : 'costGate:costRatio');
          } else if (evalRes.rejectType === 'liquiditySpread') {
            execRej.liquiditySpread += 1;
            bumpDetail(evalRes.reason.includes('volume ratio') ? 'liquidity:volRatio' : 'liquidity:rangePct');
          } else if (evalRes.rejectType === 'volatility') {
            execRej.volatility += 1;
            bumpDetail(evalRes.reason.includes('Low volatility') ? 'volatility:lowAtr' : 'volatility:highAtr');
          } else {
            execRej.noSignal += 1;
            bumpDetail('noSignal:noSetup');
          }
        } else {
          const cand = evalRes.candidate;
          candidatesByStage.afterPreFilters += 1;
          if (cand.side === 'LONG') candidatesByStage.afterPreFiltersLong += 1;
          else candidatesByStage.afterPreFiltersShort += 1;

          // Independent overlapping evaluations of HTF, hazard, and expectancy on every post-prefilter candidate
          const htf = computeCausalHtfTrend(safeCandles, sigIdx, interval);
          const htfConflicts =
            requireHtfConfirm &&
            (cand.style === 'short_momentum' || cand.style === 'micro_trend' || cand.style === 'ema_pullback') &&
            ((cand.side === 'LONG' && htf.bias === 'BEAR') ||
              (cand.side === 'SHORT' && htf.bias === 'BULL'));
          if (htfConflicts) overlapping.htfFilter += 1;

          const hz = detectEntryQualityHazard({
            candles: safeCandles,
            ind,
            idx: sigIdx,
            side: cand.side,
            style: cand.style,
          });
          if (hz.hazard === 'momentumExhaustion') overlapping.momentumExhaustion += 1;
          if (hz.hazard === 'falseBreakout') overlapping.falseBreakout += 1;

          const exp = evaluateNetExpectancy({
            candidate: cand,
            interval,
            cfg: config,
            makerCfg: makerConfig,
            pastTrades: trades,
            asOfTimeMs: safeCandles[sigIdx].openTime,
            costMultiplier: mult,
            minConfidence: 0.48,
            marketType,
          });
          if (!exp.allowed) {
            if (exp.reason.includes('Non-finite')) overlapping.nonFiniteRejected += 1;
            else if (exp.reason.includes('Low confidence')) overlapping.lowConfidence += 1;
            else if (exp.reason.includes('cost ratio') || exp.reason.includes('R:R')) overlapping.costGateExpectancy += 1;
            else overlapping.negativeExpectancy += 1;
          }
          if (exp.sampleSizeForPrior === 0 && exp.diagnostic) {
            coldStartDiagnostics.evaluatedCount += 1;
            if (!exp.diagnostic.reachableUnderCurrentConfig) {
              coldStartDiagnostics.unreachableCount += 1;
            }
            if (!coldStartDiagnostics.sampleDiagnostic) {
              coldStartDiagnostics.sampleDiagnostic = exp.diagnostic;
            }
          }

          // Exclusive short-circuit decisions (100% preserved trading behavior!)
          if (htfConflicts) {
            execRej.htfFilter += 1;
            bumpDetail(`htfFilter:${cand.style}`);
          } else {
            candidatesByStage.afterHtfFilter += 1;
            if (hz.hazard === 'momentumExhaustion') {
              execRej.momentumExhaustion += 1;
              bumpDetail(`hazard:momentumExhaustion:${cand.style}`);
            } else if (hz.hazard === 'falseBreakout') {
              execRej.falseBreakout += 1;
              bumpDetail(`hazard:falseBreakout:${cand.style}`);
            } else {
              candidatesByStage.afterHazardFilter += 1;
              if (!exp.allowed) {
                if (exp.reason.includes('Non-finite')) {
                  nonFiniteRejected += 1;
                  bumpDetail('nonFinite:expectancy');
                } else if (exp.reason.includes('Low confidence')) {
                  execRej.lowConfidence += 1;
                  bumpDetail(`expectancy:lowConfidence:${cand.style}`);
                } else if (exp.reason.includes('cost ratio') || exp.reason.includes('R:R')) {
                  execRej.costGate += 1;
                  bumpDetail(exp.reason.includes('cost ratio') ? 'expectancy:costRatio' : 'expectancy:netRR');
                } else {
                  execRej.negativeExpectancy += 1;
                  bumpDetail(`expectancy:negativeEnet:${cand.style}`);
                }
              } else {
                candidatesByStage.afterExpectancyGate += 1;
                const slFrac = Math.max(0.001, cand.stopGrossPct / 100);
                const volScale = evalRes.atrPct > 0.6 ? Math.max(0.5, 0.6 / evalRes.atrPct) : 1.0;
                const maxPosUsd =
                  cash * (Math.min(config.risk.maxPositionPct, config.risk.maxTotalExposurePct) / 100);
                const riskSizedUsd = (cash * ((config.risk.riskPerTradePct * volScale) / 100)) / slFrac;
                const targetNotionalUsd = Math.min(cash * 0.95, maxPosUsd, riskSizedUsd);
                if (targetNotionalUsd >= 20) {
                  const sigBar = safeCandles[sigIdx];
                  const atrVal = ind.atr10[sigIdx] ?? sigBar.close * 0.002;
                  const limitPrice = computeMakerLimitPrice(sigBar.close, cand.side, makerConfig);
                  pending = {
                    id: `pmo_${execStats.ordersSubmitted + 1}`,
                    idempotencyKey: `${symbol}:${interval}:${sigBar.closeTime}:${cand.side}`,
                    symbol,
                    interval,
                    style: cand.style,
                    entryRegime: evalRes.regime,
                    side: cand.side,
                    limitPrice,
                    targetNotionalUsd,
                    requestedNotionalUsd: targetNotionalUsd,
                    remainingNotionalUsd: targetNotionalUsd,
                    partialFillCount: 0,
                    filledNotionalUsd: 0,
                    filledQty: 0,
                    targetGrossPct: cand.targetGrossPct,
                    stopGrossPct: cand.stopGrossPct,
                    targetNetProfitPct: config.targetNetProfitPct,
                    createdAtBarTime: sigBar.closeTime,
                    createdAtMs: bar.openTime,
                    ageBars: 0,
                    replacements: 0,
                    signalAtr: atrVal,
                    confidence: cand.confidence,
                    expectedNetEdgePct: exp.expectedNetPnlPct,
                    submittedBarIdx: i,
                  };
                  execStats.ordersSubmitted += 1;
                  candidatesByStage.ordersSubmitted += 1;
                } else {
                  sizingTooSmall += 1;
                  bumpDetail('sizing:belowMinNotional');
                }
              }
            }
          }
        }
      }
    }

    // 4. Mark-to-market equity
    const unrealized = open
      ? (open.side === 'LONG'
          ? (bar.close - open.entryPrice) * open.quantity
          : (open.entryPrice - bar.close) * open.quantity) - open.entryFeeUsd - open.adverseSelectionUsd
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
    closeOpen(safeCandles[endIdx].close, safeCandles[endIdx].closeTime, endIdx, 'END_OF_DATA', false);
  }

  const endClose = safeCandles[Math.min(endIdx, safeCandles.length - 1)]?.close || benchStartPrice;
  const buyAndHoldReturnPct = ((endClose - benchStartPrice) / benchStartPrice) * 100;
  const candleSpan = Math.max(0, endIdx - startIdx + 1);
  const firstTime = safeCandles[startIdx]?.openTime ?? 0;
  const lastTime = safeCandles[endIdx]?.closeTime ?? 0;

  const baseMetrics = computeScalpFrequencyMetrics({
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
    rejections: {
      costGate: execRej.costGate + execRej.negativeExpectancy,
      liquiditySpread: execRej.liquiditySpread,
      volatility: execRej.volatility,
      cooldown: execRej.cooldown,
      frequencyCap: execRej.frequencyCap,
      dailyProfitLock: execRej.dailyProfitLock,
      dailyLossLimit: execRej.dailyLossLimit,
      drawdownBreaker: execRej.drawdownBreaker,
      noSignal: execRej.noSignal + execRej.htfFilter + execRej.momentumExhaustion + execRej.falseBreakout + execRej.lowConfidence,
    },
    spanMs: Math.max(INTERVAL_MS[interval], lastTime - firstTime),
  });

  const finalExecStats = finalizeMakerStats(execStats, fillRatios, barsToFillList);
  const totalExits = finalExecStats.makerTpExits + finalExecStats.emergencyTakerExits;

  const exclusive = {
    ...execRej,
    nonFiniteRejected,
    sizingTooSmall,
    ordersSubmitted: execStats.ordersSubmitted,
  };
  const exclusiveSum =
    exclusive.negativeExpectancy +
    exclusive.costGate +
    exclusive.htfFilter +
    exclusive.momentumExhaustion +
    exclusive.falseBreakout +
    exclusive.liquiditySpread +
    exclusive.volatility +
    exclusive.cooldown +
    exclusive.frequencyCap +
    exclusive.dailyProfitLock +
    exclusive.dailyLossLimit +
    exclusive.drawdownBreaker +
    exclusive.lowConfidence +
    exclusive.noSignal +
    exclusive.nonFiniteRejected +
    exclusive.sizingTooSmall +
    exclusive.ordersSubmitted;

  const rejectionDetails: ScalpRejectionReasonDetail[] = [...detailCounts.entries()]
    .map(([reason, count]) => ({ reason, count }))
    .sort((a, b) => b.count - a.count);

  const rejectionDiagnostics: ScalpRejectionDiagnostics = {
    evaluatedBars: idleBars,
    exclusive,
    exclusiveSum,
    overlappingIsMutuallyExclusive: false,
    overlapping,
    rawSignals,
    candidatesByStage,
    nonFiniteCount: nonFiniteRejected,
    rejectionDetails,
    coldStartDiagnostics,
  };

  return {
    marketType,
    executionModel: 'realistic_maker_limit_sim',
    fundingHistoryStatus,
    fundingHistoryNote,
    metrics: {
      ...baseMetrics,
      executionStats: finalExecStats,
      executionRejections: execRej,
      totalAdverseSelectionUsd: baseMetrics.totalAdverseSelectionUsd ?? execStats.totalAdverseSelectionUsd,
      emergencyExitSharePct:
        totalExits > 0 ? Number(((finalExecStats.emergencyTakerExits / totalExits) * 100).toFixed(1)) : 0,
      rejectionDiagnostics,
    },
    trades,
    equityCurve,
  };
}

/**
 * Evaluates all 10 strict acceptance criteria from Section 9 honestly.
 */
export function evaluateExecutionAcceptance(params: {
  full: RealisticScalpMetrics;
  test: RealisticScalpMetrics;
  stress2x: RealisticScalpMetrics;
  walkForwardConsistencyPct: number;
  walkForwardPositiveCount: number;
  stability: ScalpParamStability;
}): {
  gates: ScalpGateCheck[];
  verdict: ValidationVerdict;
  verdictReasons: string[];
  credibilityStatement: string;
} {
  const { full, test, stress2x, walkForwardConsistencyPct, walkForwardPositiveCount, stability } = params;
  // Regime breadth is an OOS claim, so measure it on the untouched test window.
  const regWithTrades = test.byRegime.filter((r) => r.trades >= 5);
  const profRegimes = regWithTrades.filter((r) => r.netProfitUsd > 0).length;

  const gates: ScalpGateCheck[] = [
    {
      label: 'Positive Full Net Expectancy',
      passed: full.expectancyUsd > 0 && full.netProfitUsd > 0,
      actual: `$${full.expectancyUsd.toFixed(2)}/t (${full.netRoiPct >= 0 ? '+' : ''}${full.netRoiPct.toFixed(2)}%)`,
      required: '> $0.00/trade',
    },
    {
      label: 'Positive Untouched OOS Return',
      passed: test.totalTrades >= 15 && test.netRoiPct > 0,
      actual: `${test.netRoiPct >= 0 ? '+' : ''}${test.netRoiPct.toFixed(2)}% (${test.totalTrades}t)`,
      required: '> 0%, >= 15 OOS trades',
    },
    {
      label: 'Profit Factor > 1.15',
      passed: full.profitFactor !== null && full.profitFactor > 1.15,
      actual: full.profitFactor !== null ? full.profitFactor.toFixed(2) : '—',
      required: '> 1.15',
    },
    {
      label: 'Max Drawdown <= 5%',
      passed: full.maxDrawdownPct <= 5.0,
      actual: `${full.maxDrawdownPct.toFixed(2)}%`,
      required: '<= 5.0%',
    },
    {
      label: 'At Least 100 Closed Trades',
      passed: full.totalTrades >= 100,
      actual: `${full.totalTrades} trades`,
      required: '>= 100 trades',
    },
    {
      label: 'Sequential OOS Subfold Consistency',
      passed: walkForwardPositiveCount >= 2 && walkForwardConsistencyPct >= 50,
      actual: `${walkForwardPositiveCount} folds (${walkForwardConsistencyPct}%)`,
      required: '>= 2 folds (>= 50%)',
    },
    {
      label: 'Positive at 2× Costs',
      passed: stress2x.expectancyUsd > 0 && stress2x.netRoiPct > 0,
      actual: `${stress2x.netRoiPct >= 0 ? '+' : ''}${stress2x.netRoiPct.toFixed(2)}% ($${stress2x.expectancyUsd.toFixed(2)}/t)`,
      required: '> 0% at 2× costs',
    },
    {
      label: '±15% Parameter Stability',
      passed: stability.stabilityPct >= 50,
      actual: `${stability.profitableCount}/${stability.perturbationsTested} (${stability.stabilityPct}%)`,
      required: '>= 50% profitable',
    },
    {
      label: 'Realistic Maker Fills Modeled',
      passed: full.executionStats.ordersSubmitted > 0 && full.executionStats.fillRatePct > 0 && full.executionStats.fillRatePct < 100,
      actual: `${full.executionStats.fillRatePct}% fill (${full.executionStats.missedFills} missed, ${full.executionStats.partialFills} partial)`,
      required: 'Non-trivial realistic fill sim',
    },
    {
      label: 'Multi-Regime Independence',
      passed: regWithTrades.length >= 2 && profRegimes >= 2,
      actual: `${profRegimes}/${regWithTrades.length} profitable regimes`,
      required: '>= 2 profitable regimes',
    },
  ];

  const hardFails = gates.filter((g) => !g.passed && g.label !== 'At Least 100 Closed Trades');
  const verdict: ValidationVerdict =
    full.totalTrades < 15
      ? 'INCONCLUSIVE'
      : hardFails.length === 0 && full.totalTrades >= 100
        ? 'VALIDATED'
        : hardFails.length === 0
          ? 'INCONCLUSIVE'
          : 'REJECTED';

  const verdictReasons = gates
    .filter((g) => !g.passed)
    .map((g) => `${g.label}: ${g.actual} (req ${g.required})`);
  const credibilityStatement =
    verdict === 'VALIDATED'
      ? 'Passed all 10 realistic execution acceptance criteria. Eligible for extended forward PAPER verification.'
      : verdict === 'INCONCLUSIVE'
        ? 'Sample below statistical threshold or mixed signals. Continue PAPER data collection.'
        : 'REJECTED under realistic maker/taker execution: failed positive expectancy, OOS, PF, 2× cost, stability, or sample criteria.';

  return { gates, verdict, verdictReasons, credibilityStatement };
}

function buildBaselineRows(params: {
  candles: OhlcvCandle[];
  symbol: string;
  interval: ScalpInterval;
  source: ExchangeSource;
  marketType: MarketInstrumentType;
  fundingHistory?: HistoricalFundingRate[];
  fundingHistoryStatus?: ScalpFundingStatus;
  fundingHistoryNote?: string;
  startingBalanceUsd: number;
  scalpConfig: ScalpConfig;
  adaptiveConfig: AdaptiveEnsembleConfig;
  startIndex: number;
  endIndex: number;
}): ScalpBenchmarkRow[] {
  const {
    candles,
    symbol,
    interval,
    source,
    marketType,
    fundingHistory,
    fundingHistoryStatus,
    fundingHistoryNote,
    startingBalanceUsd,
    scalpConfig,
    adaptiveConfig,
    startIndex,
    endIndex,
  } = params;
  const spanMs = Math.max(INTERVAL_MS[interval], (candles[endIndex]?.closeTime ?? 0) - (candles[startIndex]?.openTime ?? 0));
  const days = Math.max(1 / 24, spanMs / (24 * 60 * 60 * 1000));

  // 1. Existing Frequent / Scalp engine (naive touch baseline)
  const prevScalp = runScalpBacktest({
    symbol,
    interval,
    source,
    marketType,
    candles,
    config: scalpConfig,
    fundingHistory,
    fundingHistoryStatus,
    fundingHistoryNote,
    startingBalanceUsd,
    startIndex,
    endIndex,
  });
  // 2. Adaptive AI Ensemble (same cost parameters)
  const adCfg = JSON.parse(JSON.stringify(adaptiveConfig)) as AdaptiveEnsembleConfig;
  adCfg.costs = {
    ...adCfg.costs,
    takerBps: scalpConfig.costs.makerFeeBps,
    makerBps: scalpConfig.costs.makerFeeBps,
    slippageBps: scalpConfig.costs.makerSlippageBps,
    spreadBps: scalpConfig.costs.spreadBps,
    fundingRate8hBps: scalpConfig.costs.fundingRate8hBps,
  };
  const adaptive = runAdaptiveBacktest({
    symbol, interval: interval as MarketInterval, source, candles, config: adCfg, startingBalanceUsd, startIndex, endIndex, includeBaselines: false,
  });

  const sliceCandles = candles.slice(Math.max(0, startIndex - 35), endIndex + 1);
  const valStub = {
    totalCandles: sliceCandles.length, closedCandles: sliceCandles.length, gapCount: 0, missingIntervals: 0,
    duplicateCount: 0, invalidCandleCount: 0, firstTimestamp: sliceCandles[0]?.openTime ?? null,
    lastTimestamp: sliceCandles[sliceCandles.length - 1]?.closeTime ?? null, ageMs: 0, isStale: false,
    expectedIntervalMs: INTERVAL_MS[interval], warnings: [],
  };
  const fees = {
    makerBps: scalpConfig.costs.makerFeeBps, takerBps: scalpConfig.costs.takerFeeBps,
    slippageBps: scalpConfig.costs.makerSlippageBps, spreadBps: scalpConfig.costs.spreadBps,
    fundingRate8hBps: scalpConfig.costs.fundingRate8hBps,
  };

  const emaCfg: StrategyConfig = {
    name: 'EMA 20/50 Baseline', description: 'EMA crossover', symbol, timeframe: interval,
    direction: scalpConfig.filters.allowShort ? 'BOTH' : 'LONG', marketType: 'perp',
    entryLong: { logic: 'AND', conditions: [{ left: { kind: 'indicator', indicator: 'ema', period: 20 }, operator: 'crosses_above', right: { kind: 'indicator', indicator: 'ema', period: 50 } }] },
    exitLong: { logic: 'OR', conditions: [{ left: { kind: 'indicator', indicator: 'ema', period: 20 }, operator: 'crosses_below', right: { kind: 'indicator', indicator: 'ema', period: 50 } }] },
    entryShort: { logic: 'AND', conditions: [{ left: { kind: 'indicator', indicator: 'ema', period: 20 }, operator: 'crosses_below', right: { kind: 'indicator', indicator: 'ema', period: 50 } }] },
    exitShort: { logic: 'OR', conditions: [{ left: { kind: 'indicator', indicator: 'ema', period: 20 }, operator: 'crosses_above', right: { kind: 'indicator', indicator: 'ema', period: 50 } }] },
    risk: { stopLossType: 'atr', stopLossValue: 2.0, takeProfitType: 'atr', takeProfitValue: 3.0, riskPerTradePct: scalpConfig.risk.riskPerTradePct, maxPositionPct: scalpConfig.risk.maxPositionPct, maxHoldBars: scalpConfig.maxHoldBars },
    fees,
  };
  const macdCfg: StrategyConfig = {
    name: 'MACD/Volume Baseline', description: 'MACD histogram with volume', symbol, timeframe: interval,
    direction: scalpConfig.filters.allowShort ? 'BOTH' : 'LONG', marketType: 'perp',
    entryLong: { logic: 'AND', conditions: [{ left: { kind: 'indicator', indicator: 'macd_hist', fastPeriod: 12, slowPeriod: 26, signalPeriod: 9 }, operator: 'crosses_above', right: { kind: 'constant', value: 0 } }, { left: { kind: 'indicator', indicator: 'volume_ratio' }, operator: 'gt', right: { kind: 'constant', value: 1.0 } }] },
    exitLong: { logic: 'OR', conditions: [{ left: { kind: 'indicator', indicator: 'macd_hist', fastPeriod: 12, slowPeriod: 26, signalPeriod: 9 }, operator: 'crosses_below', right: { kind: 'constant', value: 0 } }] },
    entryShort: { logic: 'AND', conditions: [{ left: { kind: 'indicator', indicator: 'macd_hist', fastPeriod: 12, slowPeriod: 26, signalPeriod: 9 }, operator: 'crosses_below', right: { kind: 'constant', value: 0 } }, { left: { kind: 'indicator', indicator: 'volume_ratio' }, operator: 'gt', right: { kind: 'constant', value: 1.0 } }] },
    exitShort: { logic: 'OR', conditions: [{ left: { kind: 'indicator', indicator: 'macd_hist', fastPeriod: 12, slowPeriod: 26, signalPeriod: 9 }, operator: 'crosses_above', right: { kind: 'constant', value: 0 } }] },
    risk: { stopLossType: 'atr', stopLossValue: 2.0, takeProfitType: 'atr', takeProfitValue: 3.0, riskPerTradePct: scalpConfig.risk.riskPerTradePct, maxPositionPct: scalpConfig.risk.maxPositionPct, maxHoldBars: scalpConfig.maxHoldBars },
    fees,
  };
  const emaBt = runBacktestOnCandles({ config: emaCfg, candles: sliceCandles, source, validation: valStub, startingBalanceUsd });
  const macdBt = runBacktestOnCandles({ config: macdCfg, candles: sliceCandles, source, validation: valStub, startingBalanceUsd });

  const bStart = candles[startIndex]?.close || 1;
  const bEnd = candles[endIndex]?.close || bStart;
  const bhRoi = ((bEnd - bStart) / bStart) * 100;

  return [
    {
      name: 'Existing Frequent / Scalp (naive_touch_baseline)',
      netRoiPct: Number(prevScalp.metrics.netRoiPct.toFixed(2)),
      trades: prevScalp.metrics.totalTrades,
      avgTradesPerDay: Number(prevScalp.metrics.avgTradesPerDay.toFixed(1)),
      winRatePct: Number(prevScalp.metrics.winRatePct.toFixed(1)),
      profitFactor: prevScalp.metrics.profitFactor !== null ? Number(prevScalp.metrics.profitFactor.toFixed(2)) : null,
      expectancyUsd: Number(prevScalp.metrics.expectancyUsd.toFixed(2)),
      maxDrawdownPct: Number(prevScalp.metrics.maxDrawdownPct.toFixed(2)),
      totalCostsUsd: Number(prevScalp.metrics.totalCostsUsd.toFixed(2)),
    },
    {
      name: 'Adaptive AI Ensemble',
      netRoiPct: Number(adaptive.metrics.netRoiPct.toFixed(2)),
      trades: adaptive.metrics.totalTrades,
      avgTradesPerDay: Number((adaptive.metrics.totalTrades / days).toFixed(1)),
      winRatePct: Number(adaptive.metrics.winRatePct.toFixed(1)),
      profitFactor: adaptive.metrics.profitFactor !== null ? Number(adaptive.metrics.profitFactor.toFixed(2)) : null,
      expectancyUsd: Number(adaptive.metrics.expectancyUsd.toFixed(2)),
      maxDrawdownPct: Number(adaptive.metrics.maxDrawdownPct.toFixed(2)),
      totalCostsUsd: Number(adaptive.metrics.totalCostsUsd.toFixed(2)),
    },
    {
      name: 'EMA 20/50 Baseline',
      netRoiPct: Number(emaBt.metrics.returnPct.toFixed(2)),
      trades: emaBt.metrics.totalTrades,
      avgTradesPerDay: Number((emaBt.metrics.totalTrades / days).toFixed(1)),
      winRatePct: Number(emaBt.metrics.winRatePct.toFixed(1)),
      profitFactor: emaBt.metrics.profitFactor !== null ? Number(emaBt.metrics.profitFactor.toFixed(2)) : null,
      expectancyUsd: Number((emaBt.metrics.expectancyUsd ?? 0).toFixed(2)),
      maxDrawdownPct: Number(emaBt.metrics.maxDrawdownPct.toFixed(2)),
      totalCostsUsd: Number(emaBt.metrics.totalCostsUsd.toFixed(2)),
    },
    {
      name: 'MACD/Volume Baseline',
      netRoiPct: Number(macdBt.metrics.returnPct.toFixed(2)),
      trades: macdBt.metrics.totalTrades,
      avgTradesPerDay: Number((macdBt.metrics.totalTrades / days).toFixed(1)),
      winRatePct: Number(macdBt.metrics.winRatePct.toFixed(1)),
      profitFactor: macdBt.metrics.profitFactor !== null ? Number(macdBt.metrics.profitFactor.toFixed(2)) : null,
      expectancyUsd: Number((macdBt.metrics.expectancyUsd ?? 0).toFixed(2)),
      maxDrawdownPct: Number(macdBt.metrics.maxDrawdownPct.toFixed(2)),
      totalCostsUsd: Number(macdBt.metrics.totalCostsUsd.toFixed(2)),
    },
    {
      name: 'Buy & Hold',
      netRoiPct: Number(bhRoi.toFixed(2)),
      trades: 1,
      avgTradesPerDay: 0,
      winRatePct: bhRoi > 0 ? 100 : 0,
      profitFactor: null,
      expectancyUsd: 0,
      maxDrawdownPct: 0,
      totalCostsUsd: 0,
    },
    {
      name: 'Cash / No-Trade Baseline',
      netRoiPct: 0,
      trades: 0,
      avgTradesPerDay: 0,
      winRatePct: 0,
      profitFactor: null,
      expectancyUsd: 0,
      maxDrawdownPct: 0,
      totalCostsUsd: 0,
    },
  ];
}

/**
 * Full Realistic Execution Optimization & Validation Suite:
 * - Optimizes target [0.15..0.75%] x SL ratio [0.65, 0.85, 1.05] STRICTLY ON TRAIN data only.
 * - Audits all 5 specialists individually and disables only those rejected by TRAIN+VAL evidence.
 * - Evaluates purged TRAIN / VAL / untouched TEST, 4 disjoint sequential OOS subfolds,
 *   500-iter bootstrap CI, 1x/1.5x/2x cost sensitivity, ±15% stability, 6 benchmarks, and 10 gates.
 */
export function runExecutionOptimizationSuite(params: {
  symbol: string;
  interval: ScalpInterval;
  source: ExchangeSource;
  marketType?: MarketInstrumentType;
  candles: OhlcvCandle[];
  fundingHistory?: HistoricalFundingRate[];
  fundingHistoryStatus?: ScalpFundingStatus;
  fundingHistoryNote?: string;
  baseConfig?: ScalpConfig;
  makerConfig?: MakerSimConfig;
  adaptiveConfig?: AdaptiveEnsembleConfig;
  startingBalanceUsd?: number;
}): ExecutionOptimizationReport {
  const { symbol, interval, source, startingBalanceUsd = 10_000 } = params;
  const marketType: MarketInstrumentType = params.marketType ?? 'usd_m_perpetual';
  const baseCfg = cloneScalpConfig(params.baseConfig ?? createDefaultScalpConfig());
  if (marketType === 'spot' && (baseCfg.filters.allowShort || baseCfg.costs.fundingRate8hBps !== 0)) {
    throw new Error(
      'Market-type integrity violation in runExecutionOptimizationSuite: Spot OHLCV data cannot be used with short selling or perpetual funding rates.'
    );
  }
  const fundingHistory = params.fundingHistory ?? [];
  const fundingHistoryStatus: ScalpFundingStatus =
    params.fundingHistoryStatus ?? (fundingHistory.length > 0 ? 'AVAILABLE' : 'UNAVAILABLE');
  const fundingHistoryNote =
    params.fundingHistoryNote ??
    (fundingHistory.length > 0
      ? `Using ${fundingHistory.length} historical USD-M perpetual funding rate records.`
      : `Historical funding rates unavailable; using configured fallback (${baseCfg.costs.fundingRate8hBps} bps / 8h).`);
  baseCfg.costs.executionMode = 'maker_limit';
  const makerCfg = createDefaultMakerSimConfig(params.makerConfig);
  const adaptiveCfg = params.adaptiveConfig ?? createDefaultAdaptiveConfig();

  const closed = params.candles.filter((c) => c.closed);
  const safeCandles = closed.length >= 160 ? closed : params.candles;
  const ind = buildScalpIndicators(safeCandles, baseCfg.filters.vwapWindow);

  const warmup = Math.max(56, baseCfg.filters.vwapWindow + 1);
  const purge = 8;
  const usable = Math.max(60, safeCandles.length - warmup - purge * 2);
  const trainBars = Math.floor(usable * 0.5);
  const valBars = Math.floor(usable * 0.25);

  const trainStart = warmup;
  const trainEnd = trainStart + trainBars - 1;
  const valStart = trainEnd + purge + 1;
  const valEnd = valStart + valBars - 1;
  const testStart = valEnd + purge + 1;
  const testEnd = safeCandles.length - 1;

  // 1. Optimize target [0.15..0.75%] x SL ratio strictly on TRAIN ONLY
  const slRatios = [0.65, 0.85, 1.05];
  const targetSlGrid: TargetSlOptRow[] = [];

  for (const tgt of SCALP_TARGET_GRID) {
    for (const slr of slRatios) {
      const c = cloneScalpConfig(baseCfg);
      c.targetNetProfitPct = tgt;
      c.stopLossRatio = slr;

      const tr = runRealisticScalpBacktest({
        symbol, interval, source, marketType, candles: safeCandles, config: c, makerConfig: makerCfg,
        fundingHistory, fundingHistoryStatus, fundingHistoryNote,
        startingBalanceUsd, startIndex: trainStart, endIndex: trainEnd, precomputedIndicators: ind,
      });
      const va = runRealisticScalpBacktest({
        symbol, interval, source, marketType, candles: safeCandles, config: c, makerConfig: makerCfg,
        fundingHistory, fundingHistoryStatus, fundingHistoryNote,
        startingBalanceUsd, startIndex: valStart, endIndex: valEnd, precomputedIndicators: ind,
      });

      const pfBonus = tr.metrics.profitFactor !== null ? Math.min(2, tr.metrics.profitFactor - 1) * 1.8 : -0.5;
      const samplePenalty = tr.metrics.totalTrades < 12 ? 2.5 : 0;
      const ddPenalty = Math.max(0, tr.metrics.maxDrawdownPct - 3.5) * 0.7;
      // STRICTLY TRAIN-ONLY selection score! (val metrics are displayed for transparency only)
      const score = Number((tr.metrics.netRoiPct + pfBonus - samplePenalty - ddPenalty).toFixed(3));

      targetSlGrid.push({
        targetNetProfitPct: tgt,
        stopLossRatio: slr,
        trainRoiPct: Number(tr.metrics.netRoiPct.toFixed(2)),
        trainTrades: tr.metrics.totalTrades,
        trainPf: tr.metrics.profitFactor !== null ? Number(tr.metrics.profitFactor.toFixed(2)) : null,
        trainExpectancyUsd: Number(tr.metrics.expectancyUsd.toFixed(2)),
        trainDdPct: Number(tr.metrics.maxDrawdownPct.toFixed(2)),
        trainFillRatePct: tr.metrics.executionStats.fillRatePct,
        valRoiPct: Number(va.metrics.netRoiPct.toFixed(2)),
        valTrades: va.metrics.totalTrades,
        valPf: va.metrics.profitFactor !== null ? Number(va.metrics.profitFactor.toFixed(2)) : null,
        score,
      });
    }
  }
  targetSlGrid.sort((a, b) => b.score - a.score);
  const bestTrainCombo = targetSlGrid[0];

  const optCfg = cloneScalpConfig(baseCfg);
  optCfg.targetNetProfitPct = bestTrainCombo?.targetNetProfitPct ?? 0.3;
  optCfg.stopLossRatio = bestTrainCombo?.stopLossRatio ?? 0.85;

  // 2. Evidence-based specialist audit (TRAIN + VAL only — never TEST!)
  const styles: ScalpStyle[] = ['ema_pullback', 'range_scalp', 'short_momentum', 'micro_trend', 'vwap_reversion'];
  const specialistAudit: SpecialistAuditRow[] = [];
  const disabledSpecialists: Array<{ style: ScalpStyle; reason: string }> = [];

  for (const st of styles) {
    const tr = runRealisticScalpBacktest({
      symbol, interval, source, marketType, candles: safeCandles, config: optCfg, makerConfig: makerCfg,
      fundingHistory, fundingHistoryStatus, fundingHistoryNote,
      startingBalanceUsd, startIndex: trainStart, endIndex: trainEnd, styleOnly: st, precomputedIndicators: ind,
    });
    const va = runRealisticScalpBacktest({
      symbol, interval, source, marketType, candles: safeCandles, config: optCfg, makerConfig: makerCfg,
      fundingHistory, fundingHistoryStatus, fundingHistoryNote,
      startingBalanceUsd, startIndex: valStart, endIndex: valEnd, styleOnly: st, precomputedIndicators: ind,
    });

    const enoughEvidence = tr.metrics.totalTrades + va.metrics.totalTrades >= 8;
    const clearlyNegative = enoughEvidence && tr.metrics.netRoiPct < -0.15 && va.metrics.netRoiPct <= 0;
    const enabled = !clearlyNegative;
    const reason = clearlyNegative
      ? `Disabled by TRAIN+VAL evidence: TRAIN ${tr.metrics.netRoiPct.toFixed(2)}% (${tr.metrics.totalTrades}t), VAL ${va.metrics.netRoiPct.toFixed(2)}% (${va.metrics.totalTrades}t).`
      : enoughEvidence
        ? `Retained: TRAIN ${tr.metrics.netRoiPct >= 0 ? '+' : ''}${tr.metrics.netRoiPct.toFixed(2)}%, VAL ${va.metrics.netRoiPct >= 0 ? '+' : ''}${va.metrics.netRoiPct.toFixed(2)}%.`
        : `Retained (low sample: ${tr.metrics.totalTrades + va.metrics.totalTrades}t; insufficient evidence to disable).`;

    optCfg.enabledStyles[st] = enabled;
    if (!enabled) disabledSpecialists.push({ style: st, reason });
    specialistAudit.push({
      style: st,
      trainTrades: tr.metrics.totalTrades,
      trainRoiPct: Number(tr.metrics.netRoiPct.toFixed(2)),
      trainPf: tr.metrics.profitFactor !== null ? Number(tr.metrics.profitFactor.toFixed(2)) : null,
      valTrades: va.metrics.totalTrades,
      valRoiPct: Number(va.metrics.netRoiPct.toFixed(2)),
      valPf: va.metrics.profitFactor !== null ? Number(va.metrics.profitFactor.toFixed(2)) : null,
      enabled,
      decisionReason: reason,
    });
  }

  // Fallback safeguard: never disable ALL 5 specialists blindly
  if (Object.values(optCfg.enabledStyles).every((v) => !v)) {
    const bestSt = [...specialistAudit].sort((a, b) => (b.trainRoiPct + b.valRoiPct) - (a.trainRoiPct + a.valRoiPct))[0];
    if (bestSt) {
      optCfg.enabledStyles[bestSt.style] = true;
      bestSt.enabled = true;
      bestSt.decisionReason += ' (Kept as least-negative active specialist.)';
    }
  }

  // 3. Evaluate optimized config on FULL / TRAIN / VAL / untouched TEST
  const fullRun = runRealisticScalpBacktest({
    symbol, interval, source, marketType, candles: safeCandles, config: optCfg, makerConfig: makerCfg,
    fundingHistory, fundingHistoryStatus, fundingHistoryNote,
    startingBalanceUsd, startIndex: trainStart, endIndex: testEnd, precomputedIndicators: ind,
  });
  const trainRun = runRealisticScalpBacktest({
    symbol, interval, source, marketType, candles: safeCandles, config: optCfg, makerConfig: makerCfg,
    fundingHistory, fundingHistoryStatus, fundingHistoryNote,
    startingBalanceUsd, startIndex: trainStart, endIndex: trainEnd, precomputedIndicators: ind,
  });
  const valRun = runRealisticScalpBacktest({
    symbol, interval, source, marketType, candles: safeCandles, config: optCfg, makerConfig: makerCfg,
    fundingHistory, fundingHistoryStatus, fundingHistoryNote,
    startingBalanceUsd, startIndex: valStart, endIndex: valEnd, precomputedIndicators: ind,
  });
  const testRun = runRealisticScalpBacktest({
    symbol, interval, source, marketType, candles: safeCandles, config: optCfg, makerConfig: makerCfg,
    fundingHistory, fundingHistoryStatus, fundingHistoryNote,
    startingBalanceUsd, startIndex: testStart, endIndex: testEnd, precomputedIndicators: ind,
  });

  // 4. Sequential OOS subfold consistency.
  // The old implementation evaluated fold windows inside train/validation with a config
  // selected using those same future bars. Restrict every fold to the untouched test window.
  const wfFolds: WalkForwardScalpFold[] = [];
  const oosRanges = buildSequentialOosSubfoldRanges(testStart, testEnd, 4, 16);
  for (const range of oosRanges) {
    const fr = runRealisticScalpBacktest({
      symbol, interval, source, marketType, candles: safeCandles, config: optCfg, makerConfig: makerCfg,
      fundingHistory, fundingHistoryStatus, fundingHistoryNote,
      startingBalanceUsd, startIndex: range.startIndex, endIndex: range.endIndex, precomputedIndicators: ind,
    });
    wfFolds.push({
      fold: range.fold,
      trainBars: testStart - trainStart,
      embargoBars: 0,
      testBars: range.testBars,
      netRoiPct: Number(fr.metrics.netRoiPct.toFixed(2)),
      trades: fr.metrics.totalTrades,
      avgTradesPerDay: Number(fr.metrics.avgTradesPerDay.toFixed(1)),
      winRatePct: Number(fr.metrics.winRatePct.toFixed(1)),
      profitFactor: fr.metrics.profitFactor !== null ? Number(fr.metrics.profitFactor.toFixed(2)) : null,
      maxDrawdownPct: Number(fr.metrics.maxDrawdownPct.toFixed(2)),
      fillRatePct: fr.metrics.executionStats.fillRatePct,
    });
  }
  const wfPos = wfFolds.filter((f) => f.netRoiPct > 0).length;
  const wfConsistencyPct = wfFolds.length > 0 ? Math.round((wfPos / wfFolds.length) * 100) : 0;

  // 5. Bootstrap CI (500 deterministic resamples)
  const bootstrap = computeScalpBootstrap(testRun.trades, 500);

  // 6. Cost sensitivity (1.0x, 1.5x, 2.0x)
  const costSensitivity: ScalpCostSensitivityRow[] = [];
  let stress2xMetrics: RealisticScalpMetrics = testRun.metrics;
  for (const cm of [1.0, 1.5, 2.0]) {
    const cr = runRealisticScalpBacktest({
      symbol, interval, source, marketType, candles: safeCandles, config: optCfg, makerConfig: makerCfg,
      fundingHistory, fundingHistoryStatus, fundingHistoryNote,
      startingBalanceUsd, startIndex: trainStart, endIndex: testEnd, costMultiplier: cm, precomputedIndicators: ind,
    });
    // Cost-sensitivity table is full-period research; acceptance uses a separate OOS run below.
    costSensitivity.push({
      multiplier: cm,
      label: `${cm.toFixed(1)}×`,
      netRoiPct: Number(cr.metrics.netRoiPct.toFixed(2)),
      netProfitUsd: Number(cr.metrics.netProfitUsd.toFixed(2)),
      expectancyUsd: Number(cr.metrics.expectancyUsd.toFixed(2)),
      profitFactor: cr.metrics.profitFactor !== null ? Number(cr.metrics.profitFactor.toFixed(2)) : null,
      maxDrawdownPct: Number(cr.metrics.maxDrawdownPct.toFixed(2)),
      trades: cr.metrics.totalTrades,
      totalCostsUsd: Number(cr.metrics.totalCostsUsd.toFixed(2)),
      costsPctGross: cr.metrics.costsAsPctOfGrossProfit,
    });
  }

  const stress2xTestRun = runRealisticScalpBacktest({
    symbol, interval, source, marketType, candles: safeCandles, config: optCfg, makerConfig: makerCfg,
    fundingHistory, fundingHistoryStatus, fundingHistoryNote,
    startingBalanceUsd, startIndex: testStart, endIndex: testEnd, costMultiplier: 2.0, precomputedIndicators: ind,
  });
  stress2xMetrics = stress2xTestRun.metrics;

  // 7. ±15% Parameter Stability Sweep (6 perturbations)
  const samples: ScalpParamStabilityRow[] = [];
  const perturbations: Array<{ label: string; cfg: ScalpConfig; mCfg: MakerSimConfig }> = [
    { label: 'Target TP -15%', cfg: { ...cloneScalpConfig(optCfg), targetNetProfitPct: Number((optCfg.targetNetProfitPct * 0.85).toFixed(3)) }, mCfg: makerCfg },
    { label: 'Target TP +15%', cfg: { ...cloneScalpConfig(optCfg), targetNetProfitPct: Number((optCfg.targetNetProfitPct * 1.15).toFixed(3)) }, mCfg: makerCfg },
    { label: 'SL Ratio -15%', cfg: { ...cloneScalpConfig(optCfg), stopLossRatio: Number((optCfg.stopLossRatio * 0.85).toFixed(3)) }, mCfg: makerCfg },
    { label: 'SL Ratio +15%', cfg: { ...cloneScalpConfig(optCfg), stopLossRatio: Number((optCfg.stopLossRatio * 1.15).toFixed(3)) }, mCfg: makerCfg },
    { label: 'Queue Pen -15%', cfg: optCfg, mCfg: { ...makerCfg, queuePenetrationBps: Number((makerCfg.queuePenetrationBps * 0.85).toFixed(2)) } },
    { label: 'Queue Pen +15%', cfg: optCfg, mCfg: { ...makerCfg, queuePenetrationBps: Number((makerCfg.queuePenetrationBps * 1.15).toFixed(2)) } },
  ];
  for (const p of perturbations) {
    const pr = runRealisticScalpBacktest({
      symbol, interval, source, marketType, candles: safeCandles, config: p.cfg, makerConfig: p.mCfg,
      fundingHistory, fundingHistoryStatus, fundingHistoryNote,
      startingBalanceUsd, startIndex: testStart, endIndex: testEnd, precomputedIndicators: ind,
    });
    samples.push({
      label: p.label,
      roiPct: Number(pr.metrics.netRoiPct.toFixed(2)),
      profitFactor: pr.metrics.profitFactor !== null ? Number(pr.metrics.profitFactor.toFixed(2)) : null,
      maxDdPct: Number(pr.metrics.maxDrawdownPct.toFixed(2)),
      trades: pr.metrics.totalTrades,
    });
  }
  const rois = samples.map((s) => s.roiPct).sort((a, b) => a - b);
  const profCount = samples.filter((s) => s.roiPct > 0).length;
  const stability: ScalpParamStability = {
    perturbationsTested: samples.length,
    profitableCount: profCount,
    stabilityPct: Math.round((profCount / samples.length) * 100),
    minRoiPct: rois[0] ?? 0,
    maxRoiPct: rois[rois.length - 1] ?? 0,
    medianRoiPct: rois[Math.floor(rois.length / 2)] ?? 0,
    samples,
  };

  // 8. 6 Benchmarks on identical slices & cost assumptions
  const benchmarksFull = buildBaselineRows({
    candles: safeCandles, symbol, interval, source, marketType,
    fundingHistory, fundingHistoryStatus, fundingHistoryNote,
    startingBalanceUsd, scalpConfig: baseCfg, adaptiveConfig: adaptiveCfg, startIndex: trainStart, endIndex: testEnd,
  });
  const benchmarksTest = buildBaselineRows({
    candles: safeCandles, symbol, interval, source, marketType,
    fundingHistory, fundingHistoryStatus, fundingHistoryNote,
    startingBalanceUsd, scalpConfig: baseCfg, adaptiveConfig: adaptiveCfg, startIndex: testStart, endIndex: testEnd,
  });

  // 9. 10-gate acceptance check
  const acc = evaluateExecutionAcceptance({
    full: fullRun.metrics,
    test: testRun.metrics,
    stress2x: stress2xMetrics,
    walkForwardConsistencyPct: wfConsistencyPct,
    walkForwardPositiveCount: wfPos,
    stability,
  });

  return {
    id: `exopt_${crypto.randomUUID().slice(0, 10)}`,
    ranAt: new Date().toISOString(),
    symbol,
    interval,
    source,
    marketType,
    executionModel: 'realistic_maker_limit_sim',
    fundingHistoryStatus,
    fundingHistoryNote,
    candleCount: testEnd - trainStart + 1,
    selectedTargetNetPct: optCfg.targetNetProfitPct,
    selectedStopLossRatio: optCfg.stopLossRatio,
    makerConfig: makerCfg,
    disabledSpecialists,
    specialistAudit,
    targetSlGrid: targetSlGrid.slice(0, 12),
    splitInfo: {
      trainBars,
      purgeEmbargoBars: purge,
      validationBars: valBars,
      testBars: Math.max(0, testEnd - testStart + 1),
    },
    full: fullRun.metrics,
    train: trainRun.metrics,
    validation: valRun.metrics,
    test: testRun.metrics,
    walkForwardFolds: wfFolds,
    walkForwardConsistencyPct: wfConsistencyPct,
    bootstrap,
    costSensitivity,
    parameterStability: stability,
    benchmarksFull,
    benchmarksTest,
    gates: acc.gates,
    verdict: acc.verdict,
    verdictReasons: acc.verdictReasons,
    credibilityStatement: acc.credibilityStatement,
  };
}

/**
 * Multi-asset realistic execution matrix across BTC/ETH/SOL/BNB x 1m/3m/5m/15m.
 * Explicitly evaluates ETHUSDT 5m and BNBUSDT 5m honestly.
 */
export async function runExecutionMatrix(params: {
  symbols?: string[];
  intervals?: ScalpInterval[];
  limit?: number;
  baseConfig?: ScalpConfig;
  makerConfig?: MakerSimConfig;
  adaptiveConfig?: AdaptiveEnsembleConfig;
  fetchKlinesFn?: (
    symbol: string,
    interval: MarketInterval,
    limit?: number,
    forceRefresh?: boolean
  ) => Promise<FuturesKlinesResponse | MarketKlinesResponse>;
}): Promise<ExecutionMatrixReport> {
  const symbols = (params.symbols ?? ['BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'BNBUSDT']).map(normalizeSymbol);
  const intervals = params.intervals ?? (['1m', '3m', '5m', '15m'] as ScalpInterval[]);
  const limit = Math.max(280, Math.min(1000, params.limit ?? 900));
  const fetchKlinesFn = params.fetchKlinesFn ?? fetchFuturesKlines;

  const cells: ExecutionMatrixCell[] = [];
  for (const symbol of symbols) {
    for (const interval of intervals) {
      const klines = await fetchKlinesFn(symbol, interval, limit);
      assertPerpetualMarketData(klines.marketType, `runExecutionMatrix(${symbol} ${interval})`);
      const fut = klines as Partial<FuturesKlinesResponse>;
      const rep = runExecutionOptimizationSuite({
        symbol,
        interval,
        source: klines.source,
        marketType: klines.marketType,
        candles: klines.candles,
        fundingHistory: fut.fundingHistory,
        fundingHistoryStatus: fut.fundingHistoryStatus,
        fundingHistoryNote: fut.fundingHistoryNote,
        baseConfig: params.baseConfig,
        makerConfig: params.makerConfig,
        adaptiveConfig: params.adaptiveConfig,
      });
      const stress2x = rep.costSensitivity.find((r) => r.multiplier === 2.0);
      cells.push({
        symbol,
        interval,
        source: rep.source,
        marketType: rep.marketType,
        executionModel: rep.executionModel,
        fundingHistoryStatus: rep.fundingHistoryStatus,
        fundingHistoryNote: rep.fundingHistoryNote,
        candleCount: rep.candleCount,
        selectedTargetNetPct: rep.selectedTargetNetPct,
        selectedStopLossRatio: rep.selectedStopLossRatio,
        fullRoiPct: Number(rep.full.netRoiPct.toFixed(2)),
        testRoiPct: Number(rep.test.netRoiPct.toFixed(2)),
        stress2xRoiPct: stress2x?.netRoiPct ?? 0,
        trades: rep.full.totalTrades,
        testTrades: rep.test.totalTrades,
        avgTradesPerDay: Number(rep.full.avgTradesPerDay.toFixed(1)),
        medianHoldMinutes:
          rep.full.medianHoldMinutes !== null ? Number(rep.full.medianHoldMinutes.toFixed(1)) : null,
        winRatePct: Number(rep.full.winRatePct.toFixed(1)),
        profitFactor: rep.full.profitFactor !== null ? Number(rep.full.profitFactor.toFixed(2)) : null,
        expectancyUsd: Number(rep.full.expectancyUsd.toFixed(2)),
        maxDrawdownPct: Number(rep.full.maxDrawdownPct.toFixed(2)),
        fillRatePct: rep.full.executionStats.fillRatePct,
        costsPctGross: rep.full.costsAsPctOfGrossProfit,
        wfConsistencyPct: rep.walkForwardConsistencyPct,
        stabilityPct: rep.parameterStability.stabilityPct,
        verdict: rep.verdict,
        verdictReasons: rep.verdictReasons,
      });
    }
  }

  const assess = (sym: string, iv: ScalpInterval) => {
    const c = cells.find((x) => x.symbol === sym && x.interval === iv);
    if (!c) return `${sym} ${iv} not evaluated.`;
    return `${sym} ${iv}: ${c.verdict} — full ${c.fullRoiPct >= 0 ? '+' : ''}${c.fullRoiPct}% (${c.trades}t, exp $${c.expectancyUsd.toFixed(2)}/t, PF ${c.profitFactor ?? '—'}), OOS ${c.testRoiPct >= 0 ? '+' : ''}${c.testRoiPct}% (${c.testTrades}t), 2× cost ${c.stress2xRoiPct >= 0 ? '+' : ''}${c.stress2xRoiPct}%, fill ${c.fillRatePct}%, OOS subfolds ${c.wfConsistencyPct}%, stability ${c.stabilityPct}%.`;
  };

  const validated = cells.filter((c) => c.verdict === 'VALIDATED');
  const inconclusive = cells.filter((c) => c.verdict === 'INCONCLUSIVE');
  const rejected = cells.filter((c) => c.verdict === 'REJECTED');
  const winningCell = validated.sort((a, b) => b.fullRoiPct - a.fullRoiPct)[0] ?? null;

  return {
    id: `exmat_${crypto.randomUUID().slice(0, 10)}`,
    ranAt: new Date().toISOString(),
    symbols,
    intervals,
    cells,
    eth5mAssessment: assess('ETHUSDT', '5m'),
    bnb5mAssessment: assess('BNBUSDT', '5m'),
    winningCell,
    summary: `Realistic execution audit across ${cells.length} markets: ${validated.length} validated, ${inconclusive.length} inconclusive, ${rejected.length} rejected.`,
  };
}
