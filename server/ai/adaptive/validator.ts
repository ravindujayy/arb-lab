import crypto from 'node:crypto';
import type { ExchangeSource, MarketInterval, OhlcvCandle } from '../../../src/aiTypes.ts';
import type {
  AdaptiveEnsembleConfig,
  AdaptiveTradeRecord,
  AdaptiveValidationReport,
  AdaptiveWalkForwardFold,
  BootstrapUncertainty,
  CostSensitivityPoint,
  MultiAssetCell,
  MultiAssetResearchReport,
  ParameterStabilityReport,
  ValidationVerdict,
} from '../../../src/adaptiveTypes.ts';
import { buildIndicatorSeries } from '../indicators.ts';
import { fetchMarketKlines } from '../marketData.ts';
import { computeRoundTripCostPct } from './costGate.ts';
import { cloneConfig } from './defaults.ts';
import { runAdaptiveBacktest } from './ensembleEngine.ts';
import { buildCausalForecastSeries } from './forecastModel.ts';
import { buildCausalRegimeSeries } from './regimeDetector.ts';

/** Deterministic Mulberry32 PRNG so bootstrap CIs are reproducible across runs. */
function makeSeededRng(seed: number): () => number {
  let t = seed >>> 0;
  return () => {
    t += 0x6d2b79f5;
    let r = Math.imul(t ^ (t >>> 15), 1 | t);
    r ^= r + Math.imul(r ^ (r >>> 7), 61 | r);
    return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
  };
}

export function computeBootstrapUncertainty(
  trades: AdaptiveTradeRecord[],
  iterations = 500
): BootstrapUncertainty | null {
  if (trades.length < 5) return null;
  const rng = makeSeededRng(20261224 + trades.length);
  const returns = trades.map((t) => t.returnPct);
  const n = returns.length;

  const meanSamples: number[] = [];
  const totalSamples: number[] = [];
  let positiveCount = 0;

  for (let iter = 0; iter < iterations; iter++) {
    let sum = 0;
    // Block bootstrap (block length 2) preserves mild trade-clustering serial correlation
    const blockLen = 2;
    let taken = 0;
    while (taken < n) {
      const start = Math.floor(rng() * n);
      for (let b = 0; b < blockLen && taken < n; b++) {
        sum += returns[(start + b) % n];
        taken += 1;
      }
    }
    const mean = sum / n;
    meanSamples.push(mean);
    totalSamples.push(sum);
    if (mean > 0) positiveCount += 1;
  }

  meanSamples.sort((a, b) => a - b);
  totalSamples.sort((a, b) => a - b);
  const pick = (arr: number[], q: number) =>
    arr[Math.max(0, Math.min(arr.length - 1, Math.floor(q * (arr.length - 1))))];

  return {
    iterations,
    meanTradeReturnPct: Number((returns.reduce((a, b) => a + b, 0) / n).toFixed(3)),
    ci95LowPct: Number(pick(meanSamples, 0.025).toFixed(3)),
    ci95HighPct: Number(pick(meanSamples, 0.975).toFixed(3)),
    probPositiveExpectancyPct: Number(((positiveCount / iterations) * 100).toFixed(1)),
    meanTotalRoiPct: Number((totalSamples.reduce((a, b) => a + b, 0) / iterations).toFixed(2)),
    roiCi95LowPct: Number(pick(totalSamples, 0.025).toFixed(2)),
    roiCi95HighPct: Number(pick(totalSamples, 0.975).toFixed(2)),
  };
}

export function runAdaptiveValidation(params: {
  symbol: string;
  interval: MarketInterval;
  source: ExchangeSource;
  candles: OhlcvCandle[];
  config: AdaptiveEnsembleConfig;
  startingBalanceUsd: number;
  configsTested?: number;
  minValTrades?: number;
  minTestTrades?: number;
}): AdaptiveValidationReport {
  const {
    symbol,
    interval,
    source,
    config,
    startingBalanceUsd,
    configsTested = 1,
  } = params;

  const candles = params.candles.filter((c) => c.closed);
  const safeCandles = candles.length >= 60 ? candles : params.candles;
  const totalBars = safeCandles.length;

  // Purge & embargo window >= max(forecastHorizonBars, 6) prevents label overlap across splits
  const purgeEmbargoBars = Math.max(6, config.forecastHorizonBars + 2);
  const usableStart = 35;
  const usableBars = Math.max(60, totalBars - usableStart);

  // Chronological 50% Train / 25% Validation / 25% Test with purge/embargo between splits
  const trainEnd = Math.min(totalBars - 1, usableStart + Math.floor(usableBars * 0.50));
  const valStart = Math.min(totalBars - 1, trainEnd + purgeEmbargoBars);
  const valEnd = Math.min(totalBars - 1, usableStart + Math.floor(usableBars * 0.75));
  const testStart = Math.min(totalBars - 1, valEnd + purgeEmbargoBars);
  const testEnd = totalBars - 1;

  // Precompute causal series, regimes, and walk-forward embargoed forecasts once
  const series = buildIndicatorSeries(safeCandles);
  const regimes = buildCausalRegimeSeries(safeCandles, series);
  const rtCost = computeRoundTripCostPct(config.costs, interval, 'LONG');
  const forecastBundle = buildCausalForecastSeries(safeCandles, series, {
    horizonBars: config.forecastHorizonBars,
    retrainEveryBars: config.forecastRetrainEveryBars,
    roundTripCostPct: rtCost.totalEstimatedCostPct,
  });

  const shared = {
    symbol,
    interval,
    source,
    candles: safeCandles,
    config,
    startingBalanceUsd,
    precomputedSeries: series,
    precomputedRegimes: regimes,
    precomputedForecast: forecastBundle,
  };

  const fullRes = runAdaptiveBacktest({ ...shared, startIndex: usableStart, endIndex: testEnd, includeBaselines: true });
  const trainRes = runAdaptiveBacktest({ ...shared, startIndex: usableStart, endIndex: trainEnd, includeBaselines: false });
  const valRes = runAdaptiveBacktest({ ...shared, startIndex: valStart, endIndex: valEnd, includeBaselines: false });
  const testRes = runAdaptiveBacktest({ ...shared, startIndex: testStart, endIndex: testEnd, includeBaselines: true });

  // Expanding Walk-Forward folds with embargo gaps
  const foldCount = usableBars >= 450 ? 4 : 3;
  const foldStep = Math.floor(usableBars / (foldCount + 1));
  const walkForwardFolds: AdaptiveWalkForwardFold[] = [];
  for (let f = 0; f < foldCount; f++) {
    const fTrainEnd = usableStart + foldStep * (f + 1);
    const fTestStart = fTrainEnd + purgeEmbargoBars;
    const fTestEnd = Math.min(testEnd, fTestStart + foldStep);
    if (fTestEnd - fTestStart < 25) continue;
    const wf = runAdaptiveBacktest({
      ...shared,
      startIndex: fTestStart,
      endIndex: fTestEnd,
      includeBaselines: false,
    });
    walkForwardFolds.push({
      fold: f + 1,
      trainBars: fTrainEnd - usableStart,
      embargoBars: purgeEmbargoBars,
      testBars: fTestEnd - fTestStart + 1,
      testRange: [safeCandles[fTestStart].openTime, safeCandles[fTestEnd].closeTime],
      netRoiPct: Number(wf.metrics.netRoiPct.toFixed(2)),
      buyAndHoldPct: Number(wf.metrics.buyAndHoldReturnPct.toFixed(2)),
      trades: wf.metrics.totalTrades,
      winRatePct: Number(wf.metrics.winRatePct.toFixed(1)),
      profitFactor: wf.metrics.profitFactor !== null ? Number(wf.metrics.profitFactor.toFixed(2)) : null,
      maxDrawdownPct: Number(wf.metrics.maxDrawdownPct.toFixed(2)),
    });
  }
  const activeFolds = walkForwardFolds.filter((f) => f.trades > 0);
  const posFolds = activeFolds.filter((f) => f.netRoiPct > 0).length;
  const walkForwardConsistencyPct =
    activeFolds.length > 0 ? Math.round((posFolds / activeFolds.length) * 100) : 0;

  // Transaction cost sensitivity sweep (1.0x, 1.5x, 2.0x, 2.5x)
  const costSensitivity: CostSensitivityPoint[] = [1.0, 1.5, 2.0, 2.5].map((mult) => {
    const c = cloneConfig(config);
    c.costs.takerBps *= mult;
    c.costs.slippageBps *= mult;
    c.costs.spreadBps *= mult;
    const r = runAdaptiveBacktest({
      ...shared,
      config: c,
      startIndex: usableStart,
      endIndex: testEnd,
      includeBaselines: false,
    });
    return {
      multiplier: mult,
      label: `${mult.toFixed(1)}×`,
      netRoiPct: Number(r.metrics.netRoiPct.toFixed(2)),
      profitFactor: r.metrics.profitFactor !== null ? Number(r.metrics.profitFactor.toFixed(2)) : null,
      maxDrawdownPct: Number(r.metrics.maxDrawdownPct.toFixed(2)),
      totalCostsUsd: Number(r.metrics.totalCostsUsd.toFixed(2)),
      totalTrades: r.metrics.totalTrades,
      blockedByCostGate: r.metrics.blockedByCostGate,
    };
  });

  // Parameter stability perturbations (±15% around ADX threshold, SL/TP ATR, edge multiple)
  const perturbations: Array<{ label: string; mutate: (c: AdaptiveEnsembleConfig) => void }> = [
    { label: 'ADX -15%', mutate: (c) => { c.adxTrendThreshold = Math.max(14, Math.round(c.adxTrendThreshold * 0.85)); } },
    { label: 'ADX +15%', mutate: (c) => { c.adxTrendThreshold = Math.min(35, Math.round(c.adxTrendThreshold * 1.15)); } },
    { label: 'SL ATR -15%', mutate: (c) => { c.trendSlAtr = Number((c.trendSlAtr * 0.85).toFixed(2)); c.breakoutSlAtr = Number((c.breakoutSlAtr * 0.85).toFixed(2)); } },
    { label: 'SL ATR +15%', mutate: (c) => { c.trendSlAtr = Number((c.trendSlAtr * 1.15).toFixed(2)); c.breakoutSlAtr = Number((c.breakoutSlAtr * 1.15).toFixed(2)); } },
    { label: 'TP ATR -15%', mutate: (c) => { c.trendTpAtr = Number((c.trendTpAtr * 0.85).toFixed(2)); c.breakoutTpAtr = Number((c.breakoutTpAtr * 0.85).toFixed(2)); } },
    { label: 'TP ATR +15%', mutate: (c) => { c.trendTpAtr = Number((c.trendTpAtr * 1.15).toFixed(2)); c.breakoutTpAtr = Number((c.breakoutTpAtr * 1.15).toFixed(2)); } },
  ];
  const stabilitySamples = perturbations.map((p) => {
    const c = cloneConfig(config);
    p.mutate(c);
    const r = runAdaptiveBacktest({
      ...shared,
      config: c,
      startIndex: usableStart,
      endIndex: testEnd,
      includeBaselines: false,
    });
    return {
      label: p.label,
      roiPct: Number(r.metrics.netRoiPct.toFixed(2)),
      maxDdPct: Number(r.metrics.maxDrawdownPct.toFixed(2)),
      trades: r.metrics.totalTrades,
    };
  });
  const sortedRois = stabilitySamples.map((s) => s.roiPct).sort((a, b) => a - b);
  const profitableCount = stabilitySamples.filter((s) => s.roiPct > 0).length;
  const parameterStability: ParameterStabilityReport = {
    perturbationsTested: stabilitySamples.length,
    profitableCount,
    stabilityPct: Math.round((profitableCount / stabilitySamples.length) * 100),
    minRoiPct: sortedRois[0] ?? 0,
    maxRoiPct: sortedRois[sortedRois.length - 1] ?? 0,
    medianRoiPct: sortedRois[Math.floor(sortedRois.length / 2)] ?? 0,
    samples: stabilitySamples,
  };

  // Bootstrap uncertainty over full trade sample (plus OOS trades noted clearly)
  const bootstrap = computeBootstrapUncertainty(fullRes.trades, 500);

  // Strict Verdict Gate (NEVER bends rules to force a PASS!)
  const minValTrades = params.minValTrades ?? (interval === '1d' ? 4 : 5);
  const minTestTrades = params.minTestTrades ?? (interval === '1d' ? 4 : 5);
  const verdictReasons: string[] = [];

  const insufficientSample =
    valRes.metrics.totalTrades < minValTrades || testRes.metrics.totalTrades < minTestTrades;

  if (valRes.metrics.totalTrades < minValTrades) {
    verdictReasons.push(`Insufficient validation sample (${valRes.metrics.totalTrades} < ${minValTrades} trades).`);
  }
  if (testRes.metrics.totalTrades < minTestTrades) {
    verdictReasons.push(`Insufficient final test sample (${testRes.metrics.totalTrades} < ${minTestTrades} trades).`);
  }

  let hasHardFailure = false;
  if (valRes.metrics.totalTrades >= 2 && valRes.metrics.netProfitUsd <= 0) {
    verdictReasons.push(`Validation net return is non-positive (${valRes.metrics.netRoiPct.toFixed(2)}%).`);
    hasHardFailure = true;
  }
  if (testRes.metrics.totalTrades >= 2 && testRes.metrics.netProfitUsd <= 0) {
    verdictReasons.push(`Final test net return is non-positive (${testRes.metrics.netRoiPct.toFixed(2)}%).`);
    hasHardFailure = true;
  }
  if (
    testRes.metrics.totalTrades >= minTestTrades &&
    testRes.metrics.profitFactor !== null &&
    testRes.metrics.profitFactor <= 1.0
  ) {
    verdictReasons.push(`Final test profit factor (${testRes.metrics.profitFactor.toFixed(2)}) <= 1.00.`);
    hasHardFailure = true;
  }
  if (fullRes.metrics.maxDrawdownPct > config.risk.maxDrawdownPct) {
    verdictReasons.push(
      `Max drawdown (${fullRes.metrics.maxDrawdownPct.toFixed(2)}%) exceeded limit (${config.risk.maxDrawdownPct}%).`
    );
    hasHardFailure = true;
  }
  if (fullRes.metrics.totalTrades >= 8 && fullRes.metrics.netProfitUsd <= 0) {
    verdictReasons.push(
      `Full-sample net return is non-positive (${fullRes.metrics.netRoiPct.toFixed(2)}% over ${fullRes.metrics.totalTrades}t).`
    );
    hasHardFailure = true;
  }
  if (bootstrap && bootstrap.ci95HighPct <= 0) {
    verdictReasons.push(
      `Bootstrap 95% CI upper bound is non-positive (${bootstrap.ci95HighPct.toFixed(2)}%/trade).`
    );
    hasHardFailure = true;
  }

  let verdict: ValidationVerdict;
  if (hasHardFailure) {
    verdict = 'REJECTED';
  } else if (insufficientSample) {
    verdict = 'INCONCLUSIVE';
  } else {
    verdict = 'VALIDATED';
    verdictReasons.push(
      `Passed VAL (${valRes.metrics.netRoiPct >= 0 ? '+' : ''}${valRes.metrics.netRoiPct.toFixed(2)}%, ${valRes.metrics.totalTrades}t), TEST (${testRes.metrics.netRoiPct >= 0 ? '+' : ''}${testRes.metrics.netRoiPct.toFixed(2)}%, ${testRes.metrics.totalTrades}t, PF ${testRes.metrics.profitFactor?.toFixed(2) ?? 'n/a'}), and DD ${fullRes.metrics.maxDrawdownPct.toFixed(2)}% <= ${config.risk.maxDrawdownPct}%.`
    );
  }

  const multipleTestingWarning =
    configsTested > 1
      ? `Multiple-testing exposure: ${configsTested} configuration(s) evaluated. Deflated confidence required before treating any candidate as durable.`
      : 'Single baseline evaluation (1 configuration tested). Final test set untouched by optimization.';

  const credibilityStatement =
    verdict === 'VALIDATED'
      ? bootstrap && bootstrap.ci95LowPct > 0
        ? 'Statistically encouraging: passed strict purged OOS gates with 95% bootstrap CI above zero, though ongoing paper forward-testing is still required.'
        : 'Conditionally validated: passed strict purged OOS gates, but bootstrap 95% CI spans zero — treat profitability as promising, not statistically proven.'
      : verdict === 'INCONCLUSIVE'
        ? 'Inconclusive: insufficient validation/test trades to confirm statistical credibility. Accumulate longer history or live paper forward tests.'
        : 'Not credible out-of-sample: failed strict profitability, profit factor, or drawdown gates. Do not treat as a winning edge.';

  return {
    id: `aval_${crypto.randomUUID().slice(0, 10)}`,
    symbol,
    interval,
    source,
    ranAt: new Date().toISOString(),
    candleCount: totalBars,
    configsTested,
    multipleTestingWarning,
    splitInfo: {
      trainBars: Math.max(0, trainEnd - usableStart + 1),
      purgeEmbargoBars,
      validationBars: Math.max(0, valEnd - valStart + 1),
      testBars: Math.max(0, testEnd - testStart + 1),
    },
    train: trainRes.metrics,
    validation: valRes.metrics,
    test: testRes.metrics,
    full: fullRes.metrics,
    baselinesTest: testRes.baselines,
    baselinesFull: fullRes.baselines,
    walkForwardFolds,
    walkForwardConsistencyPct,
    bootstrap,
    costSensitivity,
    parameterStability,
    forecastReport: forecastBundle.report,
    verdict,
    verdictReasons,
    credibilityStatement,
  };
}

function pearsonCorrelation(a: number[], b: number[]): number {
  const n = Math.min(a.length, b.length);
  if (n < 10) return 0;
  const xa = a.slice(-n);
  const xb = b.slice(-n);
  const ma = xa.reduce((s, v) => s + v, 0) / n;
  const mb = xb.reduce((s, v) => s + v, 0) / n;
  let num = 0;
  let da = 0;
  let db = 0;
  for (let i = 0; i < n; i++) {
    const va = xa[i] - ma;
    const vb = xb[i] - mb;
    num += va * vb;
    da += va * va;
    db += vb * vb;
  }
  const denom = Math.sqrt(da * db);
  return denom > 1e-12 ? Number((num / denom).toFixed(3)) : 0;
}

export async function runMultiAssetResearch(params: {
  symbols: string[];
  intervals: MarketInterval[];
  config: AdaptiveEnsembleConfig;
  startingBalanceUsd: number;
  limit?: number;
  fetchKlinesFn?: typeof fetchMarketKlines;
}): Promise<MultiAssetResearchReport> {
  const {
    symbols,
    intervals,
    config,
    startingBalanceUsd,
    limit = 650,
    fetchKlinesFn = fetchMarketKlines,
  } = params;

  const cells: MultiAssetCell[] = [];
  const returnsBySymbol = new Map<string, number[]>();

  for (const symbol of symbols) {
    for (const interval of intervals) {
      try {
        const klines = await fetchKlinesFn(symbol, interval, limit);
        const val = runAdaptiveValidation({
          symbol,
          interval,
          source: klines.source,
          candles: klines.candles,
          config,
          startingBalanceUsd,
          configsTested: symbols.length * intervals.length,
        });

        const topSpec = [...val.full.bySpecialist]
          .filter((s) => s.trades > 0)
          .sort((a, b) => b.netProfitUsd - a.netProfitUsd)[0]?.specialistId ?? null;

        const currentRegime = buildCausalRegimeSeries(klines.candles.filter((c) => c.closed)).slice(-1)[0]?.regime ?? 'UNKNOWN';

        cells.push({
          symbol,
          interval,
          source: klines.source,
          candleCount: klines.candles.length,
          fullRoiPct: Number(val.full.netRoiPct.toFixed(2)),
          buyAndHoldPct: Number(val.full.buyAndHoldReturnPct.toFixed(2)),
          valRoiPct: Number(val.validation.netRoiPct.toFixed(2)),
          testRoiPct: Number(val.test.netRoiPct.toFixed(2)),
          testTrades: val.test.totalTrades,
          testProfitFactor: val.test.profitFactor !== null ? Number(val.test.profitFactor.toFixed(2)) : null,
          fullTrades: val.full.totalTrades,
          winRatePct: Number(val.full.winRatePct.toFixed(1)),
          maxDrawdownPct: Number(val.full.maxDrawdownPct.toFixed(2)),
          sharpeRatio: val.full.sharpeRatio !== null ? Number(val.full.sharpeRatio.toFixed(2)) : null,
          walkForwardConsistencyPct: val.walkForwardConsistencyPct,
          verdict: val.verdict,
          topSpecialist: topSpec,
          currentRegime,
          verdictReasons: val.verdictReasons,
        });

        // Capture 4h (or first available) log returns for cross-asset correlation matrix
        if (interval === '4h' || !returnsBySymbol.has(symbol)) {
          const closed = klines.candles.filter((c) => c.closed);
          const rets: number[] = [];
          for (let i = 1; i < closed.length; i++) {
            rets.push(Math.log(closed[i].close / closed[i - 1].close));
          }
          returnsBySymbol.set(symbol, rets);
        }
      } catch (err) {
        cells.push({
          symbol,
          interval,
          source: 'binance',
          candleCount: 0,
          fullRoiPct: 0,
          buyAndHoldPct: 0,
          valRoiPct: 0,
          testRoiPct: 0,
          testTrades: 0,
          testProfitFactor: null,
          fullTrades: 0,
          winRatePct: 0,
          maxDrawdownPct: 0,
          sharpeRatio: null,
          walkForwardConsistencyPct: 0,
          verdict: 'INCONCLUSIVE',
          topSpecialist: null,
          currentRegime: 'UNKNOWN',
          verdictReasons: [`Market data unavailable: ${err instanceof Error ? err.message : String(err)}`],
        });
      }
    }
  }

  // Pairwise Pearson return correlation matrix
  const correlationMatrix: Record<string, Record<string, number>> = {};
  const highCorrelationWarnings: string[] = [];
  for (let i = 0; i < symbols.length; i++) {
    const si = symbols[i];
    correlationMatrix[si] = {};
    for (let j = 0; j < symbols.length; j++) {
      const sj = symbols[j];
      const corr =
        i === j
          ? 1
          : pearsonCorrelation(returnsBySymbol.get(si) ?? [], returnsBySymbol.get(sj) ?? []);
      correlationMatrix[si][sj] = corr;
      if (i < j && corr >= 0.72) {
        highCorrelationWarnings.push(
          `${si} / ${sj} return correlation is ${corr.toFixed(2)} — treat combined exposure as correlated risk.`
        );
      }
    }
  }

  const fourHourCells = cells.filter((c) => c.interval === '4h' && c.candleCount > 0);
  const portfolioCells = fourHourCells.length > 0 ? fourHourCells : cells.filter((c) => c.candleCount > 0);
  const equalWeightPortfolioRoiPct =
    portfolioCells.length > 0
      ? Number((portfolioCells.reduce((s, c) => s + c.fullRoiPct, 0) / portfolioCells.length).toFixed(2))
      : null;
  const equalWeightBuyAndHoldPct =
    portfolioCells.length > 0
      ? Number((portfolioCells.reduce((s, c) => s + c.buyAndHoldPct, 0) / portfolioCells.length).toFixed(2))
      : null;

  const validated = cells.filter((c) => c.verdict === 'VALIDATED').sort((a, b) => b.testRoiPct - a.testRoiPct);
  const winningCell = validated[0] ?? null;

  const summary = winningCell
    ? `Winning validated candidate: ${winningCell.symbol} ${winningCell.interval} (Full ${winningCell.fullRoiPct >= 0 ? '+' : ''}${winningCell.fullRoiPct}%, VAL ${winningCell.valRoiPct >= 0 ? '+' : ''}${winningCell.valRoiPct}%, TEST ${winningCell.testRoiPct >= 0 ? '+' : ''}${winningCell.testRoiPct}%). Equal-weight portfolio: ${equalWeightPortfolioRoiPct ?? 0}% vs B&H ${equalWeightBuyAndHoldPct ?? 0}%.`
    : `No asset/timeframe passed all strict out-of-sample gates (${cells.filter((c) => c.verdict === 'INCONCLUSIVE').length} inconclusive, ${cells.filter((c) => c.verdict === 'REJECTED').length} rejected). Equal-weight portfolio: ${equalWeightPortfolioRoiPct ?? 0}% vs B&H ${equalWeightBuyAndHoldPct ?? 0}%.`;

  return {
    id: `mres_${crypto.randomUUID().slice(0, 10)}`,
    ranAt: new Date().toISOString(),
    symbols,
    intervals,
    cells,
    equalWeightPortfolioRoiPct,
    equalWeightBuyAndHoldPct,
    correlationMatrix,
    highCorrelationWarnings,
    winningCell,
    summary,
  };
}
