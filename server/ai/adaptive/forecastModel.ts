import type { IndicatorPoint, OhlcvCandle } from '../../../src/aiTypes.ts';
import type {
  ForecastEvaluationReport,
  ForecastModelMetrics,
  ForecastPrediction,
} from '../../../src/adaptiveTypes.ts';
import { computePercentileRank } from './regimeDetector.ts';

export const FORECAST_FEATURE_NAMES = [
  'ret_1',
  'ret_3',
  'ret_6',
  'ret_12',
  'ema_spread',
  'ema_slope',
  'rsi_norm',
  'adx_norm',
  'di_spread',
  'bb_pct_b',
  'atr_pct',
  'atr_percentile',
  'vol_ratio',
  'donchian_pos',
] as const;

const NUM_FEATURES = FORECAST_FEATURE_NAMES.length;

function sigmoid(z: number): number {
  const c = Math.max(-25, Math.min(25, z));
  return 1 / (1 + Math.exp(-c));
}

function clampProb(p: number): number {
  return Math.max(1e-5, Math.min(1 - 1e-5, p));
}

/**
 * Builds a strictly causal feature vector using ONLY information available at bar `i`.
 */
export function extractCausalFeatures(
  candles: OhlcvCandle[],
  series: IndicatorPoint[],
  i: number
): number[] | null {
  if (i < 30 || i >= candles.length || i >= series.length) return null;
  const pt = series[i];
  const close = candles[i].close;
  if (
    close <= 0 ||
    pt.ema20 === null ||
    pt.ema50 === null ||
    pt.rsi14 === null ||
    pt.atr14 === null ||
    pt.bbPctB === null
  ) {
    return null;
  }

  const ret = (k: number) => {
    const prev = candles[Math.max(0, i - k)].close;
    return prev > 0 ? Math.max(-0.25, Math.min(0.25, (close - prev) / prev)) : 0;
  };

  const emaSpread = pt.ema50 > 0 ? Math.max(-0.2, Math.min(0.2, (pt.ema20 - pt.ema50) / pt.ema50)) : 0;
  const emaPrev = series[Math.max(0, i - 5)].ema20 ?? pt.ema20;
  const emaSlope = emaPrev > 0 ? Math.max(-0.15, Math.min(0.15, (pt.ema20 - emaPrev) / emaPrev)) : 0;
  const rsiNorm = (pt.rsi14 - 50) / 50;
  const adxNorm = ((pt.adx14 ?? 20) - 20) / 25;
  const diSpread = ((pt.plusDi14 ?? 20) - (pt.minusDi14 ?? 20)) / 30;
  const bbPctB = Math.max(-0.5, Math.min(1.5, pt.bbPctB)) - 0.5;
  const atrPct = Math.max(0, Math.min(0.15, pt.atr14 / close));

  // Strictly causal rolling ATR percentile
  const atrWin: number[] = [];
  const atrStart = Math.max(0, i - 99);
  for (let j = atrStart; j <= i; j++) {
    const p = series[j];
    if (p.atr14 !== null && p.close > 0) atrWin.push(p.atr14 / p.close);
  }
  const atrPercentile = (atrWin.length >= 10 ? computePercentileRank(atrWin, atrPct) : 50) / 100 - 0.5;

  const volRatio = Math.max(-1, Math.min(3, (pt.volumeRatio ?? 1) - 1));

  let hi = -Infinity;
  let lo = Infinity;
  const dStart = Math.max(0, i - 19);
  for (let j = dStart; j <= i; j++) {
    if (candles[j].high > hi) hi = candles[j].high;
    if (candles[j].low < lo) lo = candles[j].low;
  }
  const donchianPos = hi > lo ? (close - lo) / (hi - lo) - 0.5 : 0;

  return [
    ret(1),
    ret(3),
    ret(6),
    ret(12),
    emaSpread,
    emaSlope,
    rsiNorm,
    adxNorm,
    diSpread,
    bbPctB,
    atrPct,
    atrPercentile,
    volRatio,
    donchianPos,
  ];
}

interface StandardizedScaler {
  means: number[];
  stds: number[];
}

function fitScaler(X: number[][]): StandardizedScaler {
  const n = X.length;
  const means = new Array(NUM_FEATURES).fill(0);
  const stds = new Array(NUM_FEATURES).fill(1);
  if (n === 0) return { means, stds };

  for (let j = 0; j < NUM_FEATURES; j++) {
    let sum = 0;
    for (let i = 0; i < n; i++) sum += X[i][j];
    means[j] = sum / n;
  }
  for (let j = 0; j < NUM_FEATURES; j++) {
    let sq = 0;
    for (let i = 0; i < n; i++) {
      const d = X[i][j] - means[j];
      sq += d * d;
    }
    const s = Math.sqrt(sq / Math.max(1, n - 1));
    stds[j] = s > 1e-6 ? s : 1;
  }
  return { means, stds };
}

function transformScaler(x: number[], scaler: StandardizedScaler): number[] {
  const out = new Array(NUM_FEATURES);
  for (let j = 0; j < NUM_FEATURES; j++) {
    out[j] = Math.max(-5, Math.min(5, (x[j] - scaler.means[j]) / scaler.stds[j]));
  }
  return out;
}

export interface LogisticModel {
  weights: number[];
  bias: number;
  scaler: StandardizedScaler;
}

export function fitLogisticRegression(
  X: number[][],
  y: number[],
  options: { l2?: number; lr?: number; epochs?: number } = {}
): LogisticModel {
  const scaler = fitScaler(X);
  const Xs = X.map((row) => transformScaler(row, scaler));
  const weights = new Array(NUM_FEATURES).fill(0);
  const l2 = options.l2 ?? 3.5; // Strong L2 to resist crypto noise overfitting
  const lr = options.lr ?? 0.08;
  const epochs = options.epochs ?? 80;
  const n = Math.max(1, Xs.length);

  let posCount = 0;
  for (let i = 0; i < y.length; i++) if (y[i] > 0.5) posCount += 1;
  const baseRate = clampProb(posCount / n);
  let bias = Math.log(baseRate / (1 - baseRate));

  for (let ep = 0; ep < epochs; ep++) {
    const gradW = new Array(NUM_FEATURES).fill(0);
    let gradB = 0;
    for (let i = 0; i < Xs.length; i++) {
      let z = bias;
      const row = Xs[i];
      for (let j = 0; j < NUM_FEATURES; j++) z += weights[j] * row[j];
      const err = sigmoid(z) - y[i];
      gradB += err;
      for (let j = 0; j < NUM_FEATURES; j++) gradW[j] += err * row[j];
    }
    const step = lr / Math.sqrt(1 + ep * 0.05);
    bias -= step * (gradB / n);
    for (let j = 0; j < NUM_FEATURES; j++) {
      weights[j] -= step * (gradW[j] / n + (l2 / n) * weights[j]);
    }
  }

  return { weights, bias, scaler };
}

export function predictLogistic(model: LogisticModel, x: number[]): number {
  const xs = transformScaler(x, model.scaler);
  let z = model.bias;
  for (let j = 0; j < NUM_FEATURES; j++) z += model.weights[j] * xs[j];
  return sigmoid(z);
}

interface BoostedStump {
  featureIndex: number;
  threshold: number;
  leftLeaf: number;
  rightLeaf: number;
  gain: number;
}

export interface GbdtModel {
  initLogOdds: number;
  learningRate: number;
  stumps: BoostedStump[];
  featureImportances: number[];
}

/**
 * Genuine L2-regularized Gradient-Boosted Decision Stump Ensemble for binary log-loss.
 * Deterministic, fast in-process training, zero external dependencies.
 */
export function fitGbdtStumps(
  X: number[][],
  y: number[],
  options: { nEstimators?: number; learningRate?: number; lambda?: number; minLeaf?: number } = {}
): GbdtModel {
  const n = X.length;
  const nEstimators = options.nEstimators ?? 24;
  const learningRate = options.learningRate ?? 0.08;
  const lambda = options.lambda ?? 10.0; // Strong leaf regularization prevents noise memorization
  const minLeaf = options.minLeaf ?? Math.max(8, Math.floor(n * 0.08));

  let pos = 0;
  for (let i = 0; i < n; i++) pos += y[i];
  const p0 = clampProb(pos / Math.max(1, n));
  const initLogOdds = Math.log(p0 / (1 - p0));

  const rawScores = new Array<number>(n).fill(initLogOdds);
  const stumps: BoostedStump[] = [];
  const featureImportances = new Array<number>(NUM_FEATURES).fill(0);

  if (n < minLeaf * 2 + 2) {
    return { initLogOdds, learningRate, stumps, featureImportances };
  }

  // Precompute candidate quantile thresholds per feature (deterministic 5 quantiles)
  const thresholds: number[][] = [];
  for (let j = 0; j < NUM_FEATURES; j++) {
    const vals = X.map((row) => row[j]).sort((a, b) => a - b);
    const qs: number[] = [];
    for (const q of [0.2, 0.35, 0.5, 0.65, 0.8]) {
      const idx = Math.min(vals.length - 1, Math.max(0, Math.floor(q * (vals.length - 1))));
      if (qs.length === 0 || vals[idx] > qs[qs.length - 1] + 1e-8) qs.push(vals[idx]);
    }
    thresholds.push(qs);
  }

  for (let m = 0; m < nEstimators; m++) {
    const grad = new Array<number>(n);
    const hess = new Array<number>(n);
    let totalG = 0;
    let totalH = 0;
    for (let i = 0; i < n; i++) {
      const p = sigmoid(rawScores[i]);
      const g = p - y[i];
      const h = Math.max(1e-4, p * (1 - p));
      grad[i] = g;
      hess[i] = h;
      totalG += g;
      totalH += h;
    }
    const baseObj = (totalG * totalG) / (totalH + lambda);

    let bestGain = 1e-4;
    let bestStump: BoostedStump | null = null;

    for (let j = 0; j < NUM_FEATURES; j++) {
      const qs = thresholds[j];
      for (let tIdx = 0; tIdx < qs.length; tIdx++) {
        const thr = qs[tIdx];
        let gL = 0;
        let hL = 0;
        let cL = 0;
        for (let i = 0; i < n; i++) {
          if (X[i][j] <= thr) {
            gL += grad[i];
            hL += hess[i];
            cL += 1;
          }
        }
        const cR = n - cL;
        if (cL < minLeaf || cR < minLeaf) continue;
        const gR = totalG - gL;
        const hR = totalH - hL;
        const gain = (gL * gL) / (hL + lambda) + (gR * gR) / (hR + lambda) - baseObj;
        if (gain > bestGain) {
          bestGain = gain;
          bestStump = {
            featureIndex: j,
            threshold: thr,
            leftLeaf: -gL / (hL + lambda),
            rightLeaf: -gR / (hR + lambda),
            gain,
          };
        }
      }
    }

    if (!bestStump) break;
    stumps.push(bestStump);
    featureImportances[bestStump.featureIndex] += bestStump.gain;

    for (let i = 0; i < n; i++) {
      const leaf = X[i][bestStump.featureIndex] <= bestStump.threshold
        ? bestStump.leftLeaf
        : bestStump.rightLeaf;
      rawScores[i] += learningRate * leaf;
    }
  }

  const totalImp = featureImportances.reduce((a, b) => a + b, 0);
  if (totalImp > 0) {
    for (let j = 0; j < NUM_FEATURES; j++) featureImportances[j] /= totalImp;
  }

  return { initLogOdds, learningRate, stumps, featureImportances };
}

export function predictGbdt(model: GbdtModel, x: number[]): number {
  let score = model.initLogOdds;
  for (let i = 0; i < model.stumps.length; i++) {
    const s = model.stumps[i];
    score += model.learningRate * (x[s.featureIndex] <= s.threshold ? s.leftLeaf : s.rightLeaf);
  }
  return sigmoid(score);
}

function evaluateProbMetrics(
  model: ForecastModelMetrics['model'],
  probs: number[],
  labels: number[],
  trainSamples: number
): ForecastModelMetrics {
  const n = probs.length;
  if (n === 0) {
    return {
      model,
      trainSamples,
      evalSamples: 0,
      accuracyPct: 0,
      baselineUpRatePct: 0,
      brierScore: 0.25,
      logLoss: Math.log(2),
      precisionUpPct: 0,
      edgeVsNaivePct: 0,
    };
  }
  let correct = 0;
  let upTrue = 0;
  let predUp = 0;
  let tp = 0;
  let brier = 0;
  let ll = 0;
  for (let i = 0; i < n; i++) {
    const p = clampProb(probs[i]);
    const y = labels[i];
    const yhat = p >= 0.5 ? 1 : 0;
    if (yhat === y) correct += 1;
    if (y === 1) upTrue += 1;
    if (yhat === 1) {
      predUp += 1;
      if (y === 1) tp += 1;
    }
    brier += (p - y) ** 2;
    ll += -(y * Math.log(p) + (1 - y) * Math.log(1 - p));
  }
  const accuracyPct = (correct / n) * 100;
  const baselineUpRatePct = (upTrue / n) * 100;
  const naiveAccPct = Math.max(baselineUpRatePct, 100 - baselineUpRatePct);
  return {
    model,
    trainSamples,
    evalSamples: n,
    accuracyPct: Number(accuracyPct.toFixed(2)),
    baselineUpRatePct: Number(baselineUpRatePct.toFixed(2)),
    brierScore: Number((brier / n).toFixed(4)),
    logLoss: Number((ll / n).toFixed(4)),
    precisionUpPct: predUp > 0 ? Number(((tp / predUp) * 100).toFixed(2)) : 0,
    edgeVsNaivePct: Number((accuracyPct - naiveAccPct).toFixed(2)),
  };
}

export interface CausalForecastBundle {
  predictions: Array<ForecastPrediction | null>;
  report: ForecastEvaluationReport;
}

/**
 * Generates strictly causal walk-forward ML predictions using an embargo gap
 * equal to `horizonBars` so NO future label ever leaks into training!
 */
export function buildCausalForecastSeries(
  candles: OhlcvCandle[],
  series: IndicatorPoint[],
  options: {
    horizonBars?: number;
    retrainEveryBars?: number;
    minTrainSamples?: number;
    roundTripCostPct?: number;
  } = {}
): CausalForecastBundle {
  const horizonBars = Math.max(2, Math.min(24, options.horizonBars ?? 6));
  const embargoBars = horizonBars; // Strict embargo prevents overlapping forward return leakage
  const retrainEveryBars = Math.max(12, Math.min(120, options.retrainEveryBars ?? 40));
  const minTrainSamples = Math.max(40, options.minTrainSamples ?? 70);
  const costFrac = Math.max(0, (options.roundTripCostPct ?? 0.25) / 100);

  const n = candles.length;
  const featuresByBar: Array<number[] | null> = new Array(n).fill(null);
  for (let i = 0; i < n; i++) {
    featuresByBar[i] = extractCausalFeatures(candles, series, i);
  }

  const predictions: Array<ForecastPrediction | null> = new Array(n).fill(null);
  const lrEvalProbs: number[] = [];
  const gbdtEvalProbs: number[] = [];
  const evalLabels: number[] = [];

  let lrModel: LogisticModel | null = null;
  let gbdtModel: GbdtModel | null = null;
  let lastTrainedAt = -1;
  let lastTrainSamples = 0;

  for (let i = minTrainSamples + horizonBars + 30; i < n; i++) {
    const feat = featuresByBar[i];
    if (!feat) continue;

    // Retrain strictly on bars `j` whose label `j + horizonBars <= i - embargoBars`
    const maxTrainJ = i - horizonBars - embargoBars;
    if (
      (!lrModel || !gbdtModel || i - lastTrainedAt >= retrainEveryBars) &&
      maxTrainJ >= 35
    ) {
      const X: number[][] = [];
      const y: number[] = [];
      // Cap rolling training window to last 420 bars for regime freshness & speed
      const startJ = Math.max(30, maxTrainJ - 420);
      for (let j = startJ; j <= maxTrainJ; j++) {
        const xj = featuresByBar[j];
        if (!xj) continue;
        const cNow = candles[j].close;
        const cFwd = candles[j + horizonBars]?.close;
        if (!cNow || !cFwd || cNow <= 0) continue;
        const fwdRet = (cFwd - cNow) / cNow;
        // Cost-aware label: 1 only if upside beats half the round-trip cost, else 0
        X.push(xj);
        y.push(fwdRet > costFrac * 0.5 ? 1 : 0);
      }
      if (X.length >= minTrainSamples) {
        lrModel = fitLogisticRegression(X, y);
        gbdtModel = fitGbdtStumps(X, y);
        lastTrainedAt = i;
        lastTrainSamples = X.length;
      }
    }

    if (!lrModel || !gbdtModel) continue;

    const lrProbUp = predictLogistic(lrModel, feat);
    const gbdtProbUp = predictGbdt(gbdtModel, feat);
    const probUp = 0.45 * lrProbUp + 0.55 * gbdtProbUp;
    const confidence = Math.min(1, Math.abs(probUp - 0.5) * 4);
    const atrPct = series[i].atr14 && candles[i].close > 0
      ? (series[i].atr14! / candles[i].close) * 100
      : 1.5;
    // Scale expected move conservatively from ATR * sqrt(horizon) * probability edge
    const expectedMovePct = (probUp - 0.5) * 2 * atrPct * Math.sqrt(horizonBars) * 0.85;

    const topFeatIdx = gbdtModel.featureImportances.reduce(
      (best, v, idx) => (v > gbdtModel!.featureImportances[best] ? idx : best),
      0
    );

    predictions[i] = {
      probUp: Number(probUp.toFixed(4)),
      probDown: Number((1 - probUp).toFixed(4)),
      expectedMovePct: Number(expectedMovePct.toFixed(3)),
      confidence: Number(confidence.toFixed(3)),
      lrProbUp: Number(lrProbUp.toFixed(4)),
      gbdtProbUp: Number(gbdtProbUp.toFixed(4)),
      activeModel: 'blend',
      trainedBars: lastTrainSamples,
      embargoBars,
      horizonBars,
      featureSummary: `Top driver: ${FORECAST_FEATURE_NAMES[topFeatIdx]} (LR ${(lrProbUp * 100).toFixed(1)}% / GBDT ${(gbdtProbUp * 100).toFixed(1)}%)`,
    };

    // Track strict OOS predictive quality where true future label is known (never used for training!)
    if (i + horizonBars < n) {
      const fwdRet = (candles[i + horizonBars].close - candles[i].close) / candles[i].close;
      lrEvalProbs.push(lrProbUp);
      gbdtEvalProbs.push(gbdtProbUp);
      evalLabels.push(fwdRet > costFrac * 0.5 ? 1 : 0);
    }
  }

  const lrMetrics = evaluateProbMetrics('logistic_regression', lrEvalProbs, evalLabels, lastTrainSamples);
  const gbdtMetrics = evaluateProbMetrics('gbdt_stumps', gbdtEvalProbs, evalLabels, lastTrainSamples);

  const selectedModel: ForecastEvaluationReport['selectedModel'] =
    gbdtMetrics.evalSamples < 20
      ? 'blend'
      : gbdtMetrics.logLoss + 0.005 < lrMetrics.logLoss
        ? 'gbdt_stumps'
        : lrMetrics.logLoss + 0.005 < gbdtMetrics.logLoss
          ? 'logistic_regression'
          : 'blend';

  const topFeatures = gbdtModel
    ? FORECAST_FEATURE_NAMES.map((feature, idx) => ({
        feature,
        importance: Number((gbdtModel!.featureImportances[idx] * 100).toFixed(1)),
      }))
        .sort((a, b) => b.importance - a.importance)
        .slice(0, 6)
    : [];

  return {
    predictions,
    report: {
      logisticRegression: lrMetrics,
      gbdt: gbdtMetrics,
      selectedModel,
      topFeatures,
      horizonBars,
      embargoBars,
      note:
        lrMetrics.evalSamples === 0
          ? 'Insufficient candle history for walk-forward ML evaluation.'
          : `Evaluated causally with ${embargoBars}-bar embargo gap. Selected: ${selectedModel} (LR Brier ${lrMetrics.brierScore}, GBDT Brier ${gbdtMetrics.brierScore}).`,
    },
  };
}
