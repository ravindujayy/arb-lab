import crypto from 'node:crypto';
import type {
  BacktestSummaryMetrics,
  DataValidationReport,
  ExchangeSource,
  OhlcvCandle,
  OptimizationCandidateResult,
  OptimizationReport,
  StrategyConfig,
  WalkForwardFold,
} from '../../src/aiTypes.ts';
import { computeStrategyRiskScore, runBacktestOnCandles } from './backtester.ts';

function cloneConfig(cfg: StrategyConfig): StrategyConfig {
  return JSON.parse(JSON.stringify(cfg)) as StrategyConfig;
}

/**
 * Measures how consistently a strategy performs across distinct market regimes (0–100).
 * Penalizes strategies whose profit depends on a single lucky regime while bleeding in others.
 */
export function computeRegimeStabilityScore(m: BacktestSummaryMetrics): number {
  const breakdown = m.regimeBreakdown ?? [];
  const meaningful = breakdown.filter((r) => r.trades >= 2);
  if (meaningful.length === 0) return m.totalTrades >= 3 && m.netProfitUsd > 0 ? 40 : 0;

  const positiveRegimes = meaningful.filter((r) => r.netProfitUsd > 0).length;
  const consistencyRatio = positiveRegimes / meaningful.length;
  const maxAbs = Math.max(1, ...meaningful.map((r) => Math.abs(r.netProfitUsd)));
  const worstLossRatio = Math.max(
    0,
    ...meaningful.filter((r) => r.netProfitUsd < 0).map((r) => Math.abs(r.netProfitUsd) / maxAbs)
  );
  const coverageBonus = Math.min(20, meaningful.length * 7);
  const raw = consistencyRatio * 75 + coverageBonus - worstLossRatio * 20;
  return Math.max(0, Math.min(100, Math.round(raw)));
}

/**
 * Multi-objective risk-adjusted score for a single split.
 * Rewards net expectancy, profit factor, recovery factor, and sample size; penalizes drawdown.
 */
export function computeSplitRiskAdjustedScore(m: BacktestSummaryMetrics): number {
  if (m.totalTrades === 0) return -1000;
  const expectancyPct =
    m.expectancyUsd !== null && m.startingBalanceUsd > 0
      ? (m.expectancyUsd / m.startingBalanceUsd) * 100
      : 0;
  const pf = m.profitFactor !== null ? Math.min(4, m.profitFactor) : m.netProfitUsd > 0 ? 2.2 : 0.3;
  const rf =
    m.recoveryFactor !== null && m.recoveryFactor !== undefined
      ? Math.max(-4, Math.min(6, m.recoveryFactor))
      : m.netProfitUsd > 0
        ? 1.5
        : -1;
  const ddPenalty = m.maxDrawdownPct * 1.15 + Math.max(0, m.maxDrawdownPct - 10) * 1.25;
  const sampleScore = Math.min(12, Math.sqrt(m.totalTrades) * 2.2);
  const sortinoBonus =
    m.sortinoRatio !== null ? Math.max(-4, Math.min(6, m.sortinoRatio * 1.2)) : 0;

  return (
    m.returnPct * 1.1 +
    expectancyPct * 12 +
    (pf - 1) * 7 +
    rf * 2.2 +
    sortinoBonus +
    sampleScore * 0.45 -
    ddPenalty
  );
}

/**
 * Combines train/val/test, regime stability, walk-forward consistency, and overfitting penalty.
 * Strictly avoids selecting strategies from training performance alone.
 */
export function computeMultiObjectiveScore(params: {
  train: BacktestSummaryMetrics;
  val: BacktestSummaryMetrics;
  test: BacktestSummaryMetrics;
  regimeStabilityScore: number;
  walkForwardConsistency?: number;
  overfittingScore: number;
}): number {
  const wf = params.walkForwardConsistency ?? 50;
  return (
    computeSplitRiskAdjustedScore(params.val) * 0.45 +
    computeSplitRiskAdjustedScore(params.test) * 0.4 +
    computeSplitRiskAdjustedScore(params.train) * 0.05 +
    (params.regimeStabilityScore - 50) * 0.14 +
    (wf - 50) * 0.12 -
    params.overfittingScore * 0.18
  );
}

export function computeOverfitting(
  train: BacktestSummaryMetrics,
  val: BacktestSummaryMetrics,
  test: BacktestSummaryMetrics
): { score: number; flag: 'LOW' | 'MODERATE' | 'HIGH' } {
  const trainRet = train.returnPct;
  const oosRet = (val.returnPct + test.returnPct) / 2;
  let score = 0;

  if (trainRet > 0 && oosRet <= 0) score += 55;
  if (trainRet > oosRet) {
    score += Math.min(40, (trainRet - oosRet) * 4);
  }
  if (val.totalTrades < 3 || test.totalTrades < 3) score += 25;
  if (train.winRatePct - test.winRatePct > 25) score += 20;
  if (val.returnPct > 0 && test.returnPct < 0 && Math.abs(test.returnPct) > val.returnPct) {
    score += 15;
  }

  score = Math.max(0, Math.min(100, Math.round(score)));
  const flag = score >= 60 ? 'HIGH' : score >= 35 ? 'MODERATE' : 'LOW';
  return { score, flag };
}

function applyParamVariant(
  base: StrategyConfig,
  slMult: number,
  tpMult: number,
  rsiShift: number,
  periodScale: number,
  adxShift = 0
): { config: StrategyConfig; label: string; params: Record<string, number> } {
  const cfg = cloneConfig(base);
  cfg.risk.stopLossValue = Number(Math.max(0.4, Math.min(15, base.risk.stopLossValue * slMult)).toFixed(2));
  cfg.risk.takeProfitValue = Number(Math.max(0.6, Math.min(30, base.risk.takeProfitValue * tpMult)).toFixed(2));

  const groups = [cfg.entryLong, cfg.exitLong, cfg.entryShort, cfg.exitShort];
  for (const g of groups) {
    if (!g) continue;
    for (const c of g.conditions) {
      if (c.left.kind === 'indicator' && c.left.indicator === 'rsi' && c.right.kind === 'constant') {
        c.right.value = Math.max(15, Math.min(85, Math.round(c.right.value + rsiShift)));
      }
      if (c.left.kind === 'indicator' && c.left.indicator === 'adx' && c.right.kind === 'constant') {
        c.right.value = Math.max(12, Math.min(40, Math.round(c.right.value + adxShift)));
      }
      if (c.left.kind === 'indicator' && (c.left.indicator === 'ema' || c.left.indicator === 'sma')) {
        if (c.left.period) {
          c.left.period = Math.max(5, Math.min(200, Math.round(c.left.period * periodScale)));
        }
      }
      if (c.right.kind === 'indicator' && (c.right.indicator === 'ema' || c.right.indicator === 'sma')) {
        if (c.right.period) {
          c.right.period = Math.max(8, Math.min(250, Math.round(c.right.period * periodScale)));
        }
      }
    }
  }

  const parts = [`SL×${slMult.toFixed(2)}`, `TP×${tpMult.toFixed(2)}`];
  if (rsiShift !== 0) parts.push(`RSI${rsiShift > 0 ? '+' : ''}${rsiShift}`);
  if (periodScale !== 1) parts.push(`P×${periodScale.toFixed(2)}`);
  if (adxShift !== 0) parts.push(`ADX${adxShift > 0 ? '+' : ''}${adxShift}`);

  return {
    config: cfg,
    label: parts.join(' '),
    params: {
      stopLossValue: cfg.risk.stopLossValue,
      takeProfitValue: cfg.risk.takeProfitValue,
      rsiShift,
      periodScale,
      adxShift,
    },
  };
}

export interface RunOptimizationParams {
  strategyId?: string;
  strategyName?: string;
  config: StrategyConfig;
  candles: OhlcvCandle[];
  htfCandles?: OhlcvCandle[] | null;
  source: ExchangeSource;
  validation: DataValidationReport;
  startingBalanceUsd: number;
}

export function runStrategyOptimization(params: RunOptimizationParams): OptimizationReport {
  const {
    strategyId,
    config,
    candles: rawCandles,
    htfCandles = null,
    source,
    validation,
    startingBalanceUsd,
  } = params;
  const closedCandles = rawCandles.filter((c) => c.closed);
  const candles = closedCandles.length >= 90 ? closedCandles : rawCandles;
  const warnings: string[] = [...validation.warnings];

  const minBars = 90;
  if (candles.length < minBars) {
    const dummy = runBacktestOnCandles({
      strategyId,
      config,
      candles,
      htfCandles,
      source,
      validation,
      startingBalanceUsd,
    }).metrics;
    return {
      id: `opt_${crypto.randomUUID().slice(0, 10)}`,
      strategyId,
      strategyName: params.strategyName ?? config.name,
      symbol: config.symbol,
      interval: config.timeframe,
      source,
      ranAt: new Date().toISOString(),
      candleCount: candles.length,
      splitInfo: {
        trainBars: candles.length,
        validationBars: 0,
        testBars: 0,
        trainPct: 100,
        validationPct: 0,
        testPct: 0,
      },
      baseline: { train: dummy, validation: dummy, test: dummy },
      losingTradeAnalysis: {
        totalLosses: dummy.losingTrades,
        stopLossExits: 0,
        signalExits: 0,
        avgLossUsd: dummy.avgLossUsd ?? 0,
        avgBarsHeldLoss: 0,
        dominantLossMode: 'Insufficient data',
      },
      candidatesTested: 0,
      candidatesPassed: 0,
      bestCandidate: null,
      topCandidates: [],
      walkForwardFolds: [],
      walkForwardStability: 0,
      riskScore: dummy.riskScore ?? 75,
      status: 'INSUFFICIENT_DATA',
      overfittingWarning: 'Need at least 90 closed candles to perform train/validation/test optimization.',
      warnings: [...warnings, 'Insufficient candles for out-of-sample split.'],
    };
  }

  // Chronological 50% Train / 25% Validation / 25% Out-of-Sample Test split
  const trainEnd = Math.floor(candles.length * 0.5);
  const valEnd = Math.floor(candles.length * 0.75);
  const trainCandles = candles.slice(0, trainEnd);
  const valCandles = candles.slice(trainEnd, valEnd);
  const testCandles = candles.slice(valEnd);

  const evalSplit = (cfg: StrategyConfig) => ({
    full: runBacktestOnCandles({ config: cfg, candles, htfCandles, source, validation, startingBalanceUsd }),
    train: runBacktestOnCandles({ config: cfg, candles: trainCandles, htfCandles, source, validation, startingBalanceUsd }),
    val: runBacktestOnCandles({ config: cfg, candles: valCandles, htfCandles, source, validation, startingBalanceUsd }),
    test: runBacktestOnCandles({ config: cfg, candles: testCandles, htfCandles, source, validation, startingBalanceUsd }),
  });

  const baseEval = evalSplit(config);
  const baselineTrain = baseEval.train.metrics;
  const baselineVal = baseEval.val.metrics;
  const baselineTest = baseEval.test.metrics;
  const fullBase = baseEval.full;

  const losses = fullBase.trades.filter((t) => t.netPnlUsd <= 0);
  const stopLossExits = losses.filter((t) => t.exitReason === 'STOP_LOSS').length;
  const signalExits = losses.filter((t) => t.exitReason === 'SIGNAL').length;
  const avgLossUsd = losses.length > 0 ? losses.reduce((a, t) => a + t.netPnlUsd, 0) / losses.length : 0;
  const avgBarsHeldLoss =
    losses.length > 0 ? losses.reduce((a, t) => a + t.barsHeld, 0) / losses.length : 0;

  let dominantLossMode = 'No losing trades in baseline';
  if (losses.length > 0) {
    if (stopLossExits > signalExits) {
      dominantLossMode = `Stop-loss hits (${stopLossExits}/${losses.length} losses) — stops may be tight relative to bar volatility`;
    } else {
      dominantLossMode = `Signal reversals (${signalExits}/${losses.length} losses) — entries may be occurring in choppy regimes`;
    }
  }

  // Bounded search grid (20 disciplined candidates across SL/TP, RSI, EMA/SMA periods, and ADX threshold)
  const variants = [
    applyParamVariant(config, 1.0, 1.0, 0, 1.0, 0),
    applyParamVariant(config, 0.85, 1.0, 0, 1.0, 0),
    applyParamVariant(config, 1.2, 1.0, 0, 1.0, 0),
    applyParamVariant(config, 1.0, 1.25, 0, 1.0, 0),
    applyParamVariant(config, 1.0, 0.85, 0, 1.0, 0),
    applyParamVariant(config, 1.2, 1.35, 0, 1.0, 0),
    applyParamVariant(config, 1.35, 1.5, 0, 1.0, 0),
    applyParamVariant(config, 0.8, 1.2, 0, 1.0, 0),
    applyParamVariant(config, 1.0, 1.0, -4, 1.0, 0),
    applyParamVariant(config, 1.0, 1.0, 4, 1.0, 0),
    applyParamVariant(config, 1.15, 1.25, -4, 1.0, 0),
    applyParamVariant(config, 1.15, 1.25, 4, 1.0, 0),
    applyParamVariant(config, 1.0, 1.0, 0, 0.85, 0),
    applyParamVariant(config, 1.0, 1.0, 0, 1.2, 0),
    applyParamVariant(config, 1.2, 1.3, 0, 0.85, 0),
    applyParamVariant(config, 1.2, 1.3, 0, 1.2, 0),
    applyParamVariant(config, 1.0, 1.0, 0, 1.0, 3),
    applyParamVariant(config, 1.0, 1.0, 0, 1.0, -3),
    applyParamVariant(config, 1.2, 1.4, 0, 1.0, 3),
    applyParamVariant(config, 1.25, 1.6, 0, 1.1, 0),
  ];

  // Adaptive minimum trade samples so small histories still fail honestly when zero/tiny trades exist
  const minTrainTrades = candles.length >= 400 ? 6 : candles.length >= 250 ? 4 : 2;
  const minOosTrades = candles.length >= 400 ? 5 : candles.length >= 250 ? 3 : 2;

  const baseRegimeStability = computeRegimeStabilityScore(fullBase.metrics);
  const baseOverfit = computeOverfitting(baselineTrain, baselineVal, baselineTest);
  const baselineOosScore = computeMultiObjectiveScore({
    train: baselineTrain,
    val: baselineVal,
    test: baselineTest,
    regimeStabilityScore: baseRegimeStability,
    overfittingScore: baseOverfit.score,
  });

  const seen = new Set<string>();
  const results: OptimizationCandidateResult[] = [];

  for (const v of variants) {
    const key = JSON.stringify(v.params);
    if (seen.has(key)) continue;
    seen.add(key);

    const ev = evalSplit(v.config);
    const { score: overfittingScore, flag: overfittingFlag } = computeOverfitting(
      ev.train.metrics,
      ev.val.metrics,
      ev.test.metrics
    );
    const regimeStabilityScore = computeRegimeStabilityScore(ev.full.metrics);
    const riskScore = computeStrategyRiskScore({
      maxDrawdownPct: Math.max(ev.full.metrics.maxDrawdownPct, ev.test.metrics.maxDrawdownPct),
      totalTrades: ev.full.metrics.totalTrades,
      netProfitUsd: ev.val.metrics.netProfitUsd + ev.test.metrics.netProfitUsd,
      profitFactor: ev.full.metrics.profitFactor,
      totalCostsUsd: ev.full.metrics.totalCostsUsd,
      startingBalanceUsd,
    });

    const combinedOosTrades = ev.val.metrics.totalTrades + ev.test.metrics.totalTrades;
    const combinedOosNet = ev.val.metrics.netProfitUsd + ev.test.metrics.netProfitUsd;
    const rejectionReasons: string[] = [];

    if (ev.train.metrics.totalTrades < minTrainTrades) {
      rejectionReasons.push(`Insufficient train sample (${ev.train.metrics.totalTrades} < ${minTrainTrades})`);
    }
    if (combinedOosTrades < minOosTrades) {
      rejectionReasons.push(`Insufficient OOS sample (${combinedOosTrades} < ${minOosTrades})`);
    }
    if (overfittingFlag === 'HIGH') {
      rejectionReasons.push('High overfitting score');
    }
    if (ev.test.metrics.maxDrawdownPct > Math.max(15, baselineTest.maxDrawdownPct + 5)) {
      rejectionReasons.push('Excessive OOS drawdown');
    }
    if (combinedOosNet <= 0) {
      rejectionReasons.push('Non-positive combined out-of-sample net profit after costs');
    }
    if (ev.full.metrics.totalTrades >= 8 && regimeStabilityScore < 25) {
      rejectionReasons.push('Unstable across market regimes');
    }

    const score = computeMultiObjectiveScore({
      train: ev.train.metrics,
      val: ev.val.metrics,
      test: ev.test.metrics,
      regimeStabilityScore,
      overfittingScore,
    });

    results.push({
      label: v.label,
      params: v.params,
      trainMetrics: ev.train.metrics,
      validationMetrics: ev.val.metrics,
      testMetrics: ev.test.metrics,
      overfittingScore,
      overfittingFlag,
      regimeStabilityScore,
      recoveryFactor: ev.full.metrics.recoveryFactor ?? null,
      riskScore,
      passed: rejectionReasons.length === 0,
      rejectionReasons,
      score: Number(score.toFixed(2)),
      config: v.config,
    });
  }

  results.sort((a, b) => {
    if (a.passed !== b.passed) return a.passed ? -1 : 1;
    return b.score - a.score;
  });

  const passedCandidates = results.filter((r) => r.passed);
  const topCandidate = passedCandidates[0] ?? null;

  // Expanding-window walk-forward verification across up to 4 folds
  const wfConfig = topCandidate ? topCandidate.config : config;
  const foldCount = candles.length >= 400 ? 4 : 3;
  const foldSize = Math.floor(candles.length / (foldCount + 1));
  const walkForwardFolds: WalkForwardFold[] = [];

  for (let f = 0; f < foldCount; f++) {
    const trStart = 0;
    const trEnd = foldSize * (f + 1);
    const teStart = trEnd;
    const teEnd = Math.min(candles.length, trEnd + foldSize);
    if (teEnd - teStart < 20) continue;

    const tr = runBacktestOnCandles({
      config: wfConfig,
      candles: candles.slice(trStart, trEnd),
      htfCandles,
      source,
      validation,
      startingBalanceUsd,
    });
    const te = runBacktestOnCandles({
      config: wfConfig,
      candles: candles.slice(teStart, teEnd),
      htfCandles,
      source,
      validation,
      startingBalanceUsd,
    });

    walkForwardFolds.push({
      fold: f + 1,
      trainRange: [candles[trStart].openTime, candles[trEnd - 1].closeTime],
      testRange: [candles[teStart].openTime, candles[teEnd - 1].closeTime],
      trainReturnPct: tr.metrics.returnPct,
      testReturnPct: te.metrics.returnPct,
      testTrades: te.metrics.totalTrades,
      testWinRatePct: te.metrics.winRatePct,
      testDrawdownPct: te.metrics.maxDrawdownPct,
    });
  }

  const activeFolds = walkForwardFolds.filter((f) => f.testTrades > 0);
  const profitableFolds = activeFolds.filter((f) => f.testReturnPct > 0).length;
  const walkForwardStability =
    activeFolds.length > 0 ? Math.round((profitableFolds / activeFolds.length) * 100) : 0;

  let status: OptimizationReport['status'] = 'NO_IMPROVEMENT';
  let overfittingWarning: string | null = null;

  if (!topCandidate) {
    const anyHighOverfit = results.some((r) => r.overfittingFlag === 'HIGH');
    status = anyHighOverfit ? 'REJECTED_OVERFIT' : 'NO_IMPROVEMENT';
    overfittingWarning =
      'No parameter variation passed out-of-sample profitability, drawdown, and sample-size stability checks.';
  } else if (topCandidate.score > baselineOosScore + 0.5) {
    status = 'IMPROVED';
    if (topCandidate.overfittingFlag === 'MODERATE' || walkForwardStability < 60) {
      overfittingWarning =
        `Moderate OOS variance (walk-forward consistency ${walkForwardStability}%). Forward paper-trade before trusting edge.`;
    }
  } else {
    status = 'NO_IMPROVEMENT';
    overfittingWarning =
      'Best passing candidate did not materially outperform the baseline on unseen data.';
  }

  if (candles.length < 250) {
    warnings.push(
      `Optimization used ${candles.length} candles. Larger history (400–1000 bars) improves out-of-sample reliability.`
    );
  }

  return {
    id: `opt_${crypto.randomUUID().slice(0, 10)}`,
    strategyId,
    strategyName: params.strategyName ?? config.name,
    symbol: config.symbol,
    interval: config.timeframe,
    source,
    ranAt: new Date().toISOString(),
    candleCount: candles.length,
    splitInfo: {
      trainBars: trainCandles.length,
      validationBars: valCandles.length,
      testBars: testCandles.length,
      trainPct: Math.round((trainCandles.length / candles.length) * 100),
      validationPct: Math.round((valCandles.length / candles.length) * 100),
      testPct: Math.round((testCandles.length / candles.length) * 100),
    },
    baseline: {
      train: baselineTrain,
      validation: baselineVal,
      test: baselineTest,
    },
    losingTradeAnalysis: {
      totalLosses: losses.length,
      stopLossExits,
      signalExits,
      avgLossUsd,
      avgBarsHeldLoss,
      dominantLossMode,
    },
    candidatesTested: results.length,
    candidatesPassed: passedCandidates.length,
    bestCandidate: topCandidate,
    topCandidates: results.slice(0, 6),
    walkForwardFolds,
    walkForwardStability,
    riskScore: topCandidate?.riskScore ?? fullBase.metrics.riskScore ?? 50,
    status,
    overfittingWarning,
    warnings,
  };
}
