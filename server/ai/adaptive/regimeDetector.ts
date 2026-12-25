import type { IndicatorPoint, OhlcvCandle } from '../../../src/aiTypes.ts';
import type {
  AdaptiveRegime,
  RegimeDetectionSnapshot,
  RegimeFeatures,
} from '../../../src/adaptiveTypes.ts';
import { buildIndicatorSeries } from '../indicators.ts';

export type ActiveAdaptiveRegime = Exclude<AdaptiveRegime, 'UNKNOWN'>;

export const ADAPTIVE_REGIMES: ActiveAdaptiveRegime[] = [
  'STRONG_UPTREND',
  'STRONG_DOWNTREND',
  'SIDEWAYS',
  'HIGH_VOLATILITY',
  'LOW_VOLATILITY',
  'TRANSITION',
];

/**
 * Sticky Markov transition matrix (rows sum to 1).
 * Models persistence of market regimes while allowing realistic transitions.
 */
const TRANSITION_MATRIX: Record<ActiveAdaptiveRegime, Record<ActiveAdaptiveRegime, number>> = {
  STRONG_UPTREND: {
    STRONG_UPTREND: 0.80,
    STRONG_DOWNTREND: 0.01,
    SIDEWAYS: 0.05,
    HIGH_VOLATILITY: 0.05,
    LOW_VOLATILITY: 0.01,
    TRANSITION: 0.08,
  },
  STRONG_DOWNTREND: {
    STRONG_UPTREND: 0.01,
    STRONG_DOWNTREND: 0.80,
    SIDEWAYS: 0.05,
    HIGH_VOLATILITY: 0.06,
    LOW_VOLATILITY: 0.01,
    TRANSITION: 0.07,
  },
  SIDEWAYS: {
    STRONG_UPTREND: 0.04,
    STRONG_DOWNTREND: 0.04,
    SIDEWAYS: 0.74,
    HIGH_VOLATILITY: 0.04,
    LOW_VOLATILITY: 0.08,
    TRANSITION: 0.06,
  },
  HIGH_VOLATILITY: {
    STRONG_UPTREND: 0.06,
    STRONG_DOWNTREND: 0.06,
    SIDEWAYS: 0.05,
    HIGH_VOLATILITY: 0.71,
    LOW_VOLATILITY: 0.01,
    TRANSITION: 0.11,
  },
  LOW_VOLATILITY: {
    STRONG_UPTREND: 0.03,
    STRONG_DOWNTREND: 0.03,
    SIDEWAYS: 0.12,
    HIGH_VOLATILITY: 0.02,
    LOW_VOLATILITY: 0.72,
    TRANSITION: 0.08,
  },
  TRANSITION: {
    STRONG_UPTREND: 0.18,
    STRONG_DOWNTREND: 0.18,
    SIDEWAYS: 0.16,
    HIGH_VOLATILITY: 0.10,
    LOW_VOLATILITY: 0.06,
    TRANSITION: 0.32,
  },
};

function gaussianLogLik(x: number, mean: number, std: number, maxZ = 4.0): number {
  const s = Math.max(1e-4, std);
  const z = Math.max(-maxZ, Math.min(maxZ, (x - mean) / s));
  return -0.5 * z * z;
}

/** One-sided Gaussian: no penalty when x >= floor (for "at least this strong" features). */
function lowerBoundedLogLik(x: number, floor: number, std: number, maxZ = 4.0): number {
  return x >= floor ? 0 : gaussianLogLik(x, floor, std, maxZ);
}

/** One-sided Gaussian: no penalty when x <= ceil (for "at most this high" features). */
function upperBoundedLogLik(x: number, ceil: number, std: number, maxZ = 4.0): number {
  return x <= ceil ? 0 : gaussianLogLik(x, ceil, std, maxZ);
}

/**
 * Computes strictly causal emission log-likelihoods for the 6 states.
 * All 6 states evaluate the same 5 normalized dimensions with soft tail capping
 * so extreme trend strength (e.g., ADX > 50) strengthens rather than penalizes trend states.
 */
function emissionLogLikelihood(state: ActiveAdaptiveRegime, f: RegimeFeatures): number {
  switch (state) {
    case 'STRONG_UPTREND':
      return (
        lowerBoundedLogLik(f.adx, 26, 8) +
        lowerBoundedLogLik(f.diSpread, 8, 8) +
        lowerBoundedLogLik(f.emaSpreadPct, 0.6, 0.8) +
        lowerBoundedLogLik(f.emaSlopePct, 0.15, 0.25) +
        upperBoundedLogLik(f.atrPct, 3.6, 1.4)
      );
    case 'STRONG_DOWNTREND':
      return (
        lowerBoundedLogLik(f.adx, 26, 8) +
        upperBoundedLogLik(f.diSpread, -8, 8) +
        upperBoundedLogLik(f.emaSpreadPct, -0.6, 0.8) +
        upperBoundedLogLik(f.emaSlopePct, -0.15, 0.25) +
        upperBoundedLogLik(f.atrPct, 3.6, 1.4)
      );
    case 'SIDEWAYS':
      return (
        upperBoundedLogLik(f.adx, 19, 6) +
        gaussianLogLik(f.diSpread, 0, 8) +
        gaussianLogLik(f.emaSpreadPct, 0, 0.7) +
        gaussianLogLik(f.emaSlopePct, 0, 0.2) +
        gaussianLogLik(f.atrPercentile, 45, 22)
      );
    case 'HIGH_VOLATILITY':
      return (
        lowerBoundedLogLik(f.atrPercentile, 90, 12) +
        lowerBoundedLogLik(f.atrPct, 3.5, 1.2) +
        lowerBoundedLogLik(f.realizedVolPct, 2.2, 0.9) +
        lowerBoundedLogLik(f.bbWidthPct, 8.0, 3.5) +
        gaussianLogLik(f.adx, 26, 15)
      );
    case 'LOW_VOLATILITY':
      return (
        upperBoundedLogLik(f.atrPercentile, 22, 12) +
        upperBoundedLogLik(f.adx, 19, 6) +
        gaussianLogLik(f.emaSpreadPct, 0, 0.6) +
        upperBoundedLogLik(f.bbWidthPct, 3.5, 1.8) +
        upperBoundedLogLik(f.atrPct, 1.2, 0.6)
      );
    case 'TRANSITION':
      return (
        gaussianLogLik(f.adx, 21, 5) +
        gaussianLogLik(f.diSpread, 0, 9) +
        gaussianLogLik(f.emaSpreadPct, 0, 1.1) +
        gaussianLogLik(Math.abs(f.emaSlopePct), 0.18, 0.2) +
        gaussianLogLik(f.atrPercentile, 58, 22)
      );
  }
}

export function computePercentileRank(windowValues: number[], current: number): number {
  if (windowValues.length === 0) return 50;
  let lessOrEq = 0;
  for (let i = 0; i < windowValues.length; i++) {
    if (windowValues[i] <= current) lessOrEq += 1;
  }
  return (lessOrEq / windowValues.length) * 100;
}

export function computeRegimeFeaturesAtBar(
  series: IndicatorPoint[],
  index: number,
  atrLookback = 120,
  donchianPeriod = 20
): RegimeFeatures | null {
  if (index < 20 || index >= series.length) return null;
  const pt = series[index];
  if (pt.atr14 === null || pt.close <= 0) return null;

  const atrPct = (pt.atr14 / pt.close) * 100;

  // Strictly causal rolling ATR% percentile (uses bars [max(0, index - atrLookback + 1) .. index])
  const atrWindow: number[] = [];
  const atrStart = Math.max(0, index - atrLookback + 1);
  for (let j = atrStart; j <= index; j++) {
    const p = series[j];
    if (p.atr14 !== null && p.close > 0) {
      atrWindow.push((p.atr14 / p.close) * 100);
    }
  }
  const atrPercentile = atrWindow.length >= 10 ? computePercentileRank(atrWindow, atrPct) : 50;

  // EMA slope over past 5 completed bars
  const prevIdx = Math.max(0, index - 5);
  const emaNow = pt.ema20 ?? pt.close;
  const emaPrev = series[prevIdx].ema20 ?? emaNow;
  const emaSlopePct = emaPrev > 0 ? ((emaNow - emaPrev) / emaPrev) * 100 : 0;

  const emaSpreadPct =
    pt.ema20 !== null && pt.ema50 !== null && pt.ema50 > 0
      ? ((pt.ema20 - pt.ema50) / pt.ema50) * 100
      : 0;

  // Realized return volatility over past 20 bars (%)
  const volStart = Math.max(1, index - 19);
  const rets: number[] = [];
  for (let j = volStart; j <= index; j++) {
    const c0 = series[j - 1].close;
    const c1 = series[j].close;
    if (c0 > 0 && c1 > 0) rets.push(Math.log(c1 / c0) * 100);
  }
  let realizedVolPct = 0;
  if (rets.length >= 2) {
    const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
    const variance = rets.reduce((acc, r) => acc + (r - mean) ** 2, 0) / (rets.length - 1);
    realizedVolPct = Math.sqrt(variance);
  }

  // Strictly causal Donchian position (using prior donchianPeriod bars including current close)
  const dStart = Math.max(0, index - donchianPeriod + 1);
  let highest = -Infinity;
  let lowest = Infinity;
  for (let j = dStart; j <= index; j++) {
    if (series[j].high > highest) highest = series[j].high;
    if (series[j].low < lowest) lowest = series[j].low;
  }
  const donchianPos = highest > lowest ? (pt.close - lowest) / (highest - lowest) : 0.5;

  const bbWidthPct =
    pt.bbUpper !== null && pt.bbLower !== null && pt.bbMiddle !== null && pt.bbMiddle > 0
      ? ((pt.bbUpper - pt.bbLower) / pt.bbMiddle) * 100
      : atrPct * 3;

  const plusDi = pt.plusDi14 ?? 0;
  const minusDi = pt.minusDi14 ?? 0;

  return {
    adx: pt.adx14 ?? 0,
    plusDi,
    minusDi,
    emaSlopePct,
    emaSpreadPct,
    atrPct,
    atrPercentile,
    realizedVolPct,
    donchianPos,
    bbWidthPct,
    diSpread: plusDi - minusDi,
  };
}

export function classifyRuleRegime(f: RegimeFeatures): AdaptiveRegime {
  // High volatility override when ATR is both historically extreme and meaningfully large
  if ((f.atrPercentile >= 90 && f.atrPct >= 2.2) || f.atrPct >= 4.2) {
    return 'HIGH_VOLATILITY';
  }
  const strongBull = f.adx >= 22 && f.diSpread > 2 && f.emaSpreadPct > 0.15 && f.emaSlopePct >= -0.05;
  const strongBear = f.adx >= 22 && f.diSpread < -2 && f.emaSpreadPct < -0.15 && f.emaSlopePct <= 0.05;
  if (strongBull) return 'STRONG_UPTREND';
  if (strongBear) return 'STRONG_DOWNTREND';

  // Detect regime transition: ADX rising/moderate with conflicting EMA vs DI or breakout near channel edge
  const conflicting =
    (f.emaSpreadPct > 0.25 && f.diSpread < -2) || (f.emaSpreadPct < -0.25 && f.diSpread > 2);
  const nearEdgeBreak = f.adx >= 18 && f.adx < 24 && (f.donchianPos >= 0.88 || f.donchianPos <= 0.12);
  if (conflicting || nearEdgeBreak) {
    return 'TRANSITION';
  }

  // Low volatility compression
  if (f.atrPercentile <= 25 && f.adx < 20) {
    return 'LOW_VOLATILITY';
  }

  return 'SIDEWAYS';
}

function defaultProbs(): Record<ActiveAdaptiveRegime, number> {
  return {
    STRONG_UPTREND: 1 / 6,
    STRONG_DOWNTREND: 1 / 6,
    SIDEWAYS: 1 / 6,
    HIGH_VOLATILITY: 1 / 6,
    LOW_VOLATILITY: 1 / 6,
    TRANSITION: 1 / 6,
  };
}

/**
 * Online forward-only Hidden Markov Filter across completed bars.
 * Strictly causal: at bar t it depends ONLY on bars [0..t] (never backward smoothing).
 */
export function buildCausalRegimeSeries(
  candles: OhlcvCandle[],
  precomputedSeries?: IndicatorPoint[]
): RegimeDetectionSnapshot[] {
  const series = precomputedSeries ?? buildIndicatorSeries(candles);
  const out: RegimeDetectionSnapshot[] = [];

  let prevProbs: Record<ActiveAdaptiveRegime, number> = defaultProbs();

  for (let i = 0; i < series.length; i++) {
    const features = computeRegimeFeaturesAtBar(series, i);
    if (!features) {
      out.push({
        regime: 'UNKNOWN',
        ruleRegime: 'UNKNOWN',
        hmmProbabilities: { ...prevProbs },
        confidence: 0,
        features: {
          adx: 0,
          plusDi: 0,
          minusDi: 0,
          emaSlopePct: 0,
          emaSpreadPct: 0,
          atrPct: 0,
          atrPercentile: 50,
          realizedVolPct: 0,
          donchianPos: 0.5,
          bbWidthPct: 0,
          diSpread: 0,
        },
        summary: 'Insufficient causal history to classify market regime.',
      });
      continue;
    }

    const ruleRegime = classifyRuleRegime(features);

    // 1. HMM prediction step: p_pred(s) = sum_{s'} prev(s') * T(s' -> s)
    const logPost: Record<ActiveAdaptiveRegime, number> = {
      STRONG_UPTREND: 0,
      STRONG_DOWNTREND: 0,
      SIDEWAYS: 0,
      HIGH_VOLATILITY: 0,
      LOW_VOLATILITY: 0,
      TRANSITION: 0,
    };
    let maxLog = -Infinity;

    for (const s of ADAPTIVE_REGIMES) {
      let pred = 0;
      for (const prevS of ADAPTIVE_REGIMES) {
        pred += prevProbs[prevS] * TRANSITION_MATRIX[prevS][s];
      }
      const lp = Math.log(Math.max(1e-9, pred)) + emissionLogLikelihood(s, features);
      // Soft structural alignment bonus so HMM stays anchored to observable trend/vol definitions
      const anchor = ruleRegime === s ? 0.55 : 0;
      logPost[s] = lp + anchor;
      if (logPost[s] > maxLog) maxLog = logPost[s];
    }

    // 2. Numerically stable softmax normalization
    const nextProbs: Record<ActiveAdaptiveRegime, number> = defaultProbs();
    let sumExp = 0;
    for (const s of ADAPTIVE_REGIMES) {
      const e = Math.exp(Math.max(-40, logPost[s] - maxLog));
      nextProbs[s] = e;
      sumExp += e;
    }
    let bestRegime: ActiveAdaptiveRegime = 'SIDEWAYS';
    let bestProb = -1;
    for (const s of ADAPTIVE_REGIMES) {
      nextProbs[s] = sumExp > 0 ? nextProbs[s] / sumExp : 1 / 6;
      if (nextProbs[s] > bestProb) {
        bestProb = nextProbs[s];
        bestRegime = s;
      }
    }

    // Guardrail: honor hard HIGH_VOLATILITY spike directly for safety
    const finalRegime: AdaptiveRegime =
      ruleRegime === 'HIGH_VOLATILITY' && features.atrPct >= 3.5
        ? 'HIGH_VOLATILITY'
        : bestProb >= 0.42
          ? bestRegime
          : ruleRegime;

    prevProbs = nextProbs;

    const summary = buildRegimeSummary(finalRegime, features, bestProb);
    out.push({
      regime: finalRegime,
      ruleRegime,
      hmmProbabilities: {
        STRONG_UPTREND: Number(nextProbs.STRONG_UPTREND.toFixed(4)),
        STRONG_DOWNTREND: Number(nextProbs.STRONG_DOWNTREND.toFixed(4)),
        SIDEWAYS: Number(nextProbs.SIDEWAYS.toFixed(4)),
        HIGH_VOLATILITY: Number(nextProbs.HIGH_VOLATILITY.toFixed(4)),
        LOW_VOLATILITY: Number(nextProbs.LOW_VOLATILITY.toFixed(4)),
        TRANSITION: Number(nextProbs.TRANSITION.toFixed(4)),
      },
      confidence: Number(Math.max(0, Math.min(1, finalRegime === bestRegime ? bestProb : Math.max(0.45, bestProb))).toFixed(3)),
      features,
      summary,
    });
  }

  return out;
}

function buildRegimeSummary(
  regime: AdaptiveRegime,
  f: RegimeFeatures,
  prob: number
): string {
  const pct = `${(prob * 100).toFixed(0)}%`;
  switch (regime) {
    case 'STRONG_UPTREND':
      return `Strong uptrend (HMM ${pct}, ADX ${f.adx.toFixed(1)}, DI+ ${f.plusDi.toFixed(1)} > DI- ${f.minusDi.toFixed(1)}, EMA spread ${f.emaSpreadPct >= 0 ? '+' : ''}${f.emaSpreadPct.toFixed(2)}%).`;
    case 'STRONG_DOWNTREND':
      return `Strong downtrend (HMM ${pct}, ADX ${f.adx.toFixed(1)}, DI- ${f.minusDi.toFixed(1)} > DI+ ${f.plusDi.toFixed(1)}, EMA spread ${f.emaSpreadPct.toFixed(2)}%).`;
    case 'HIGH_VOLATILITY':
      return `High volatility regime (ATR ${f.atrPct.toFixed(2)}% / P${f.atrPercentile.toFixed(0)}, BB width ${f.bbWidthPct.toFixed(1)}%). Throttle exposure and widen stops.`;
    case 'LOW_VOLATILITY':
      return `Low volatility compression (ATR P${f.atrPercentile.toFixed(0)}, ADX ${f.adx.toFixed(1)}). Prepare for mean reversion or volatility expansion.`;
    case 'TRANSITION':
      return `Regime transition (HMM ${pct}, conflicting EMA/DI or channel edge; ADX ${f.adx.toFixed(1)}). Require higher signal confirmation.`;
    case 'SIDEWAYS':
      return `Sideways range (HMM ${pct}, ADX ${f.adx.toFixed(1)}, ATR P${f.atrPercentile.toFixed(0)}). Favor selective mean reversion, avoid trend whipsaws.`;
    default:
      return 'Insufficient data to classify market regime.';
  }
}

export function detectCurrentRegime(candles: OhlcvCandle[]): RegimeDetectionSnapshot {
  const series = buildCausalRegimeSeries(candles);
  return (
    series[series.length - 1] ?? {
      regime: 'UNKNOWN',
      ruleRegime: 'UNKNOWN',
      hmmProbabilities: defaultProbs(),
      confidence: 0,
      features: {
        adx: 0,
        plusDi: 0,
        minusDi: 0,
        emaSlopePct: 0,
        emaSpreadPct: 0,
        atrPct: 0,
        atrPercentile: 50,
        realizedVolPct: 0,
        donchianPos: 0.5,
        bbWidthPct: 0,
        diSpread: 0,
      },
      summary: 'Insufficient candle data.',
    }
  );
}
