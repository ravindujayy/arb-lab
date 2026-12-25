import type { IndicatorPoint, OhlcvCandle } from '../../../src/aiTypes.ts';
import type {
  AdaptiveEnsembleConfig,
  ForecastPrediction,
  RegimeDetectionSnapshot,
  SpecialistSignal,
} from '../../../src/adaptiveTypes.ts';

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

export interface SpecialistBarContext {
  candles: OhlcvCandle[];
  series: IndicatorPoint[];
  index: number;
  regime: RegimeDetectionSnapshot;
  forecast: ForecastPrediction | null;
  config: AdaptiveEnsembleConfig;
  htfBias?: 'BULL' | 'BEAR' | 'NEUTRAL';
}

function flat(
  specialistId: SpecialistSignal['specialistId'],
  active: boolean,
  rationale: string,
  rejectionReason: string | null = null,
  slAtr = 2.0,
  tpAtr = 4.0
): SpecialistSignal {
  return {
    specialistId,
    signal: 'FLAT',
    active,
    confidence: 0,
    expectedMovePct: 0,
    stopDistAtr: slAtr,
    tpDistAtr: tpAtr,
    trailingStopAtr: null,
    sizeMultiplier: 1,
    rationale,
    rejectionReason,
  };
}

/**
 * Specialist A — ADX-Gated Trend Following
 * Uses EMA structure, ADX strength, +DI/-DI confirmation, ATR stops, and trailing stop.
 */
function evalAdxEmaTrend(ctx: SpecialistBarContext): SpecialistSignal {
  const { series, index, regime, config } = ctx;
  const pt = series[index];
  if (!pt || pt.ema20 === null || pt.ema50 === null || pt.adx14 === null || pt.atr14 === null || pt.close <= 0) {
    return flat('adx_ema_trend', false, 'Warming up EMA/ADX/ATR indicators.', 'Insufficient indicator history');
  }

  const atrPct = (pt.atr14 / pt.close) * 100;
  const adx = pt.adx14;
  const plusDi = pt.plusDi14 ?? 0;
  const minusDi = pt.minusDi14 ?? 0;
  const trendStrong = adx >= config.adxTrendThreshold;
  const bullAlign = pt.ema20 > pt.ema50 && plusDi > minusDi + 1.5 && pt.close > pt.ema50;
  const bearAlign = pt.ema20 < pt.ema50 && minusDi > plusDi + 1.5 && pt.close < pt.ema50;

  if (!trendStrong) {
    return flat(
      'adx_ema_trend',
      false,
      `ADX ${adx.toFixed(1)} below trend threshold ${config.adxTrendThreshold}.`,
      'Trend strength too weak',
      config.trendSlAtr,
      config.trendTpAtr
    );
  }

  if (regime.regime === 'SIDEWAYS' || regime.regime === 'LOW_VOLATILITY') {
    return flat(
      'adx_ema_trend',
      false,
      `Suppressed in ${regime.regime} regime to avoid whipsaws.`,
      `Inactive in ${regime.regime}`,
      config.trendSlAtr,
      config.trendTpAtr
    );
  }

  const adxScore = clamp((adx - config.adxTrendThreshold) / 20, 0, 0.45);
  const diScore = clamp(Math.abs(plusDi - minusDi) / 30, 0, 0.35);
  const baseConf = clamp(0.35 + adxScore + diScore, 0, 0.95);
  const expectedMovePct = atrPct * config.trendTpAtr * 0.72;
  const volMult = regime.regime === 'HIGH_VOLATILITY' ? 0.55 : 1.0;

  if (bullAlign) {
    return {
      specialistId: 'adx_ema_trend',
      signal: 'LONG',
      active: true,
      confidence: Number(baseConf.toFixed(3)),
      expectedMovePct: Number(expectedMovePct.toFixed(3)),
      stopDistAtr: config.trendSlAtr,
      tpDistAtr: config.trendTpAtr,
      trailingStopAtr: Math.max(1.8, config.trendSlAtr * 0.95),
      sizeMultiplier: volMult,
      rationale: `ADX ${adx.toFixed(1)} >= ${config.adxTrendThreshold}, EMA20 > EMA50, +DI ${plusDi.toFixed(1)} > -DI ${minusDi.toFixed(1)}.`,
      rejectionReason: null,
    };
  }
  if (bearAlign && config.allowShort) {
    return {
      specialistId: 'adx_ema_trend',
      signal: 'SHORT',
      active: true,
      confidence: Number(baseConf.toFixed(3)),
      expectedMovePct: Number(expectedMovePct.toFixed(3)),
      stopDistAtr: config.trendSlAtr,
      tpDistAtr: config.trendTpAtr,
      trailingStopAtr: Math.max(1.8, config.trendSlAtr * 0.95),
      sizeMultiplier: volMult,
      rationale: `ADX ${adx.toFixed(1)} >= ${config.adxTrendThreshold}, EMA20 < EMA50, -DI ${minusDi.toFixed(1)} > +DI ${plusDi.toFixed(1)}.`,
      rejectionReason: null,
    };
  }

  return flat(
    'adx_ema_trend',
    true,
    'ADX strong but EMA/DI directional alignment incomplete.',
    'Unaligned EMA/DI structure',
    config.trendSlAtr,
    config.trendTpAtr
  );
}

/**
 * Specialist B — Momentum Breakout
 * Donchian Channel breakout + volume confirmation + ATR volatility filter + HTF trend confirmation.
 */
function evalMomentumBreakout(ctx: SpecialistBarContext): SpecialistSignal {
  const { candles, series, index, regime, config, htfBias = 'NEUTRAL' } = ctx;
  const period = Math.max(10, config.donchianPeriod);
  if (index < period + 2) {
    return flat('momentum_breakout', false, 'Warming up Donchian channel.', 'Insufficient bars');
  }
  const pt = series[index];
  if (!pt || pt.atr14 === null || pt.close <= 0) {
    return flat('momentum_breakout', false, 'ATR unavailable.', 'Insufficient ATR data');
  }

  // Strictly prior Donchian channel (excludes current bar so breakout is genuine)
  let priorHigh = -Infinity;
  let priorLow = Infinity;
  for (let j = index - period; j < index; j++) {
    if (candles[j].high > priorHigh) priorHigh = candles[j].high;
    if (candles[j].low < priorLow) priorLow = candles[j].low;
  }

  const volRatio = pt.volumeRatio ?? 1;
  const atrPct = (pt.atr14 / pt.close) * 100;
  const volOk = volRatio >= config.volumeConfirmRatio;
  const minAtrForBreakout = (config.costs.takerBps * 2 + config.costs.slippageBps * 2 + config.costs.spreadBps) / 100 * 1.4;
  const atrOk = atrPct >= minAtrForBreakout;

  const bullBreak = pt.close > priorHigh && volOk && atrOk;
  const bearBreak = pt.close < priorLow && volOk && atrOk && config.allowShort;

  // HTF bias check (uses EMA200 or passed HTF bias)
  const longHtfOk = htfBias !== 'BEAR' && (pt.ema200 === null || pt.close >= pt.ema200 * 0.985);
  const shortHtfOk = htfBias !== 'BULL' && (pt.ema200 === null || pt.close <= pt.ema200 * 1.015);

  if (!atrOk) {
    return flat(
      'momentum_breakout',
      false,
      `ATR ${atrPct.toFixed(2)}% too small relative to round-trip costs.`,
      'Insufficient volatility to overcome costs',
      config.breakoutSlAtr,
      config.breakoutTpAtr
    );
  }

  const expectedMovePct = atrPct * config.breakoutTpAtr * 0.75;
  const conf = clamp(0.45 + Math.min(0.3, (volRatio - 1) * 0.25) + (regime.features.adx >= 20 ? 0.15 : 0), 0, 0.92);
  const sizeMult = regime.regime === 'HIGH_VOLATILITY' ? 0.5 : 0.95;

  if (bullBreak && longHtfOk) {
    return {
      specialistId: 'momentum_breakout',
      signal: 'LONG',
      active: true,
      confidence: Number(conf.toFixed(3)),
      expectedMovePct: Number(expectedMovePct.toFixed(3)),
      stopDistAtr: config.breakoutSlAtr,
      tpDistAtr: config.breakoutTpAtr,
      trailingStopAtr: Math.max(1.8, config.breakoutSlAtr * 1.0),
      sizeMultiplier: sizeMult,
      rationale: `Upside Donchian(${period}) breakout above ${priorHigh.toFixed(2)} with volume ${volRatio.toFixed(2)}x SMA20 and HTF aligned.`,
      rejectionReason: null,
    };
  }
  if (bearBreak && shortHtfOk) {
    return {
      specialistId: 'momentum_breakout',
      signal: 'SHORT',
      active: true,
      confidence: Number(conf.toFixed(3)),
      expectedMovePct: Number(expectedMovePct.toFixed(3)),
      stopDistAtr: config.breakoutSlAtr,
      tpDistAtr: config.breakoutTpAtr,
      trailingStopAtr: Math.max(1.8, config.breakoutSlAtr * 1.0),
      sizeMultiplier: sizeMult,
      rationale: `Downside Donchian(${period}) breakdown below ${priorLow.toFixed(2)} with volume ${volRatio.toFixed(2)}x SMA20 and HTF aligned.`,
      rejectionReason: null,
    };
  }

  const rej =
    pt.close > priorHigh && !volOk
      ? `Volume ${volRatio.toFixed(2)}x < ${config.volumeConfirmRatio.toFixed(2)}x confirmation`
      : pt.close < priorLow && !volOk
        ? `Volume ${volRatio.toFixed(2)}x < ${config.volumeConfirmRatio.toFixed(2)}x confirmation`
        : pt.close > priorHigh && !longHtfOk
          ? 'Blocked by bearish HTF trend'
          : pt.close < priorLow && !shortHtfOk
            ? 'Blocked by bullish HTF trend'
            : 'No Donchian channel breakout';

  return flat('momentum_breakout', true, rej, rej, config.breakoutSlAtr, config.breakoutTpAtr);
}

/**
 * Specialist C — Range Mean Reversion
 * Bollinger Bands + RSI + z-score channel + volatility compression.
 * Strictly gated to SIDEWAYS / LOW_VOLATILITY regimes (never runs blindly in strong trends).
 */
function evalRangeMeanReversion(ctx: SpecialistBarContext): SpecialistSignal {
  const { series, index, regime, config } = ctx;
  const pt = series[index];
  if (
    !pt ||
    pt.bbUpper === null ||
    pt.bbLower === null ||
    pt.bbMiddle === null ||
    pt.bbPctB === null ||
    pt.rsi14 === null ||
    pt.atr14 === null ||
    pt.close <= 0
  ) {
    return flat('range_mean_reversion', false, 'Warming up BB/RSI indicators.', 'Insufficient history');
  }

  // HARD REGIME GATE: never mean-revert against strong trends or panic volatility
  if (
    regime.regime !== 'SIDEWAYS' &&
    regime.regime !== 'LOW_VOLATILITY'
  ) {
    return flat(
      'range_mean_reversion',
      false,
      `Mean reversion disabled in ${regime.regime} regime to avoid trend-countering losses.`,
      `Regime incompatible (${regime.regime})`,
      config.rangeSlAtr,
      config.rangeTpAtr
    );
  }

  if (regime.features.adx >= 24) {
    return flat(
      'range_mean_reversion',
      false,
      `ADX ${regime.features.adx.toFixed(1)} indicates emerging trend; mean reversion paused.`,
      'ADX too high for range reversion',
      config.rangeSlAtr,
      config.rangeTpAtr
    );
  }

  const prev = series[Math.max(0, index - 1)];
  const bandHalf = (pt.bbUpper - pt.bbLower) / 2;
  const zScore = bandHalf > 0 ? ((pt.close - pt.bbMiddle) / (bandHalf / config.bbStdDev)) : 0;
  const distToMidPct = Math.abs(pt.bbMiddle - pt.close) / pt.close * 100;
  const atrPct = (pt.atr14 / pt.close) * 100;

  // Oversold bounce confirmation: price dipped near/below lower band, RSI recovering up
  const oversoldBounce =
    pt.bbPctB <= 0.14 &&
    pt.rsi14 <= config.rsiOversold &&
    prev.rsi14 !== null &&
    pt.rsi14 >= prev.rsi14;

  // Overbought fade confirmation: price stretched near/above upper band, RSI rolling down
  const overboughtFade =
    config.allowShort &&
    pt.bbPctB >= 0.86 &&
    pt.rsi14 >= config.rsiOverbought &&
    prev.rsi14 !== null &&
    pt.rsi14 <= prev.rsi14;

  const expectedMovePct = Math.max(distToMidPct * 0.9, atrPct * config.rangeTpAtr * 0.65);

  if (oversoldBounce) {
    const conf = clamp(0.45 + (0.15 - pt.bbPctB) * 0.9 + (config.rsiOversold - pt.rsi14) / 40, 0.4, 0.88);
    return {
      specialistId: 'range_mean_reversion',
      signal: 'LONG',
      active: true,
      confidence: Number(conf.toFixed(3)),
      expectedMovePct: Number(expectedMovePct.toFixed(3)),
      stopDistAtr: config.rangeSlAtr,
      tpDistAtr: config.rangeTpAtr,
      trailingStopAtr: null,
      sizeMultiplier: 0.75,
      rationale: `Range regime (${regime.regime}), %B=${pt.bbPctB.toFixed(2)}, z=${zScore.toFixed(2)}, RSI=${pt.rsi14.toFixed(1)} curling up toward BB middle.`,
      rejectionReason: null,
    };
  }
  if (overboughtFade) {
    const conf = clamp(0.45 + (pt.bbPctB - 0.85) * 0.9 + (pt.rsi14 - config.rsiOverbought) / 40, 0.4, 0.88);
    return {
      specialistId: 'range_mean_reversion',
      signal: 'SHORT',
      active: true,
      confidence: Number(conf.toFixed(3)),
      expectedMovePct: Number(expectedMovePct.toFixed(3)),
      stopDistAtr: config.rangeSlAtr,
      tpDistAtr: config.rangeTpAtr,
      trailingStopAtr: null,
      sizeMultiplier: 0.75,
      rationale: `Range regime (${regime.regime}), %B=${pt.bbPctB.toFixed(2)}, z=${zScore.toFixed(2)}, RSI=${pt.rsi14.toFixed(1)} rolling over toward BB middle.`,
      rejectionReason: null,
    };
  }

  return flat(
    'range_mean_reversion',
    true,
    `Range active (${regime.regime}) but price not stretched (%B=${pt.bbPctB.toFixed(2)}, RSI=${pt.rsi14.toFixed(1)}).`,
    'No extreme range stretch',
    config.rangeSlAtr,
    config.rangeTpAtr
  );
}

/**
 * Specialist D — Volatility-Adaptive Strategy
 * Adjusts stop distances and position sizes using ATR percentile; cuts exposure during spikes.
 */
function evalVolatilityAdaptive(ctx: SpecialistBarContext): SpecialistSignal {
  const { series, index, regime, config } = ctx;
  const pt = series[index];
  if (!pt || pt.atr14 === null || pt.ema20 === null || pt.ema50 === null || pt.close <= 0) {
    return flat('volatility_adaptive', false, 'Warming up volatility indicators.', 'Insufficient history');
  }

  const atrPct = (pt.atr14 / pt.close) * 100;
  const atrPctl = regime.features.atrPercentile;
  const adx = regime.features.adx;

  // Abnormal spike freeze: protect capital completely
  if (atrPct >= config.risk.volatilityFreezePct) {
    return flat(
      'volatility_adaptive',
      false,
      `Volatility spike freeze: ATR ${atrPct.toFixed(2)}% >= cap ${config.risk.volatilityFreezePct}%.`,
      'Abnormal volatility freeze',
      config.volSlAtr * 1.4,
      config.volTpAtr * 1.2
    );
  }

  // Adaptive sizing: reduce exposure sharply as ATR percentile rises
  const sizeMultiplier =
    atrPctl >= config.risk.volatilityThrottleHighPct
      ? 0.35
      : atrPctl >= 65
        ? 0.65
        : atrPctl <= 30
          ? 1.0
          : 0.85;

  const stopDistAtr = atrPctl >= 75 ? config.volSlAtr * 1.25 : config.volSlAtr;
  const tpDistAtr = atrPctl >= 75 ? config.volTpAtr * 1.15 : config.volTpAtr;
  const expectedMovePct = atrPct * tpDistAtr * 0.68;

  // Only take high-quality directional pullback/continuation when risk-adjusted trend is clear
  const bull =
    adx >= 20 &&
    pt.ema20 > pt.ema50 &&
    regime.features.emaSlopePct > 0.05 &&
    (pt.rsi14 ?? 50) >= 44 &&
    (pt.rsi14 ?? 50) <= 68;
  const bear =
    config.allowShort &&
    adx >= 20 &&
    pt.ema20 < pt.ema50 &&
    regime.features.emaSlopePct < -0.05 &&
    (pt.rsi14 ?? 50) <= 56 &&
    (pt.rsi14 ?? 50) >= 32;

  const riskAdjConf = clamp(
    0.4 + Math.min(0.3, (adx - 18) / 25) - (atrPctl >= 80 ? 0.12 : 0),
    0.25,
    0.88
  );

  if (bull) {
    return {
      specialistId: 'volatility_adaptive',
      signal: 'LONG',
      active: true,
      confidence: Number(riskAdjConf.toFixed(3)),
      expectedMovePct: Number(expectedMovePct.toFixed(3)),
      stopDistAtr,
      tpDistAtr,
      trailingStopAtr: stopDistAtr * 0.9,
      sizeMultiplier,
      rationale: `ATR P${atrPctl.toFixed(0)} (${atrPct.toFixed(2)}%) -> size ${Math.round(sizeMultiplier * 100)}%, adaptive SL ${stopDistAtr.toFixed(2)}x ATR, bullish slope.`,
      rejectionReason: null,
    };
  }
  if (bear) {
    return {
      specialistId: 'volatility_adaptive',
      signal: 'SHORT',
      active: true,
      confidence: Number(riskAdjConf.toFixed(3)),
      expectedMovePct: Number(expectedMovePct.toFixed(3)),
      stopDistAtr,
      tpDistAtr,
      trailingStopAtr: stopDistAtr * 0.9,
      sizeMultiplier,
      rationale: `ATR P${atrPctl.toFixed(0)} (${atrPct.toFixed(2)}%) -> size ${Math.round(sizeMultiplier * 100)}%, adaptive SL ${stopDistAtr.toFixed(2)}x ATR, bearish slope.`,
      rejectionReason: null,
    };
  }

  return flat(
    'volatility_adaptive',
    true,
    `Monitoring ATR P${atrPctl.toFixed(0)}; awaiting aligned momentum slope.`,
    'No risk-adjusted directional edge',
    stopDistAtr,
    tpDistAtr
  );
}

/**
 * Specialist E — AI Forecasting Model (Causal GBDT + Logistic Regression Ensemble)
 * Fires only when out-of-sample embargoed probability edge exceeds threshold and expected move beats costs.
 */
function evalAiForecast(ctx: SpecialistBarContext): SpecialistSignal {
  const { forecast, series, index, regime, config } = ctx;
  const pt = series[index];
  if (!forecast || !pt || pt.atr14 === null || pt.close <= 0) {
    return flat(
      'ai_forecast',
      false,
      'ML model awaiting sufficient embargoed training bars.',
      'Model warming up'
    );
  }

  const edge = forecast.probUp - 0.5;
  const absEdge = Math.abs(edge);
  const atrPct = (pt.atr14 / pt.close) * 100;
  const slAtr = config.trendSlAtr;
  const tpAtr = Math.max(config.trendTpAtr * 0.85, 3.6);
  const sizeMult = regime.regime === 'HIGH_VOLATILITY' ? 0.45 : clamp(0.55 + absEdge * 2.5, 0.55, 1.0);

  if (absEdge < config.forecastMinProbEdge) {
    return flat(
      'ai_forecast',
      true,
      `Prob(Up)=${(forecast.probUp * 100).toFixed(1)}% within neutral band (±${(config.forecastMinProbEdge * 100).toFixed(1)}%).`,
      'Forecast probability edge below threshold',
      slAtr,
      tpAtr
    );
  }

  // Require both LR and GBDT not to strongly contradict each other
  if (edge > 0 && forecast.lrProbUp >= 0.46 && forecast.gbdtProbUp >= 0.5) {
    const expectedMove = Math.max(Math.abs(forecast.expectedMovePct), atrPct * tpAtr * 0.55);
    return {
      specialistId: 'ai_forecast',
      signal: 'LONG',
      active: true,
      confidence: Number(clamp(0.45 + absEdge * 2.8, 0.45, 0.92).toFixed(3)),
      expectedMovePct: Number(expectedMove.toFixed(3)),
      stopDistAtr: slAtr,
      tpDistAtr: tpAtr,
      trailingStopAtr: slAtr * 0.95,
      sizeMultiplier: sizeMult,
      rationale: `ML ensemble Prob(Up)=${(forecast.probUp * 100).toFixed(1)}% (${forecast.featureSummary}).`,
      rejectionReason: null,
    };
  }

  if (edge < 0 && config.allowShort && forecast.lrProbUp <= 0.54 && forecast.gbdtProbUp <= 0.5) {
    const expectedMove = Math.max(Math.abs(forecast.expectedMovePct), atrPct * tpAtr * 0.55);
    return {
      specialistId: 'ai_forecast',
      signal: 'SHORT',
      active: true,
      confidence: Number(clamp(0.45 + absEdge * 2.8, 0.45, 0.92).toFixed(3)),
      expectedMovePct: Number(expectedMove.toFixed(3)),
      stopDistAtr: slAtr,
      tpDistAtr: tpAtr,
      trailingStopAtr: slAtr * 0.95,
      sizeMultiplier: sizeMult,
      rationale: `ML ensemble Prob(Down)=${(forecast.probDown * 100).toFixed(1)}% (${forecast.featureSummary}).`,
      rejectionReason: null,
    };
  }

  return flat(
    'ai_forecast',
    true,
    `ML models disagree (LR ${(forecast.lrProbUp * 100).toFixed(1)}% vs GBDT ${(forecast.gbdtProbUp * 100).toFixed(1)}%).`,
    'LR/GBDT model disagreement',
    slAtr,
    tpAtr
  );
}

export function evaluateAllSpecialists(ctx: SpecialistBarContext): SpecialistSignal[] {
  return [
    evalAdxEmaTrend(ctx),
    evalMomentumBreakout(ctx),
    evalRangeMeanReversion(ctx),
    evalVolatilityAdaptive(ctx),
    evalAiForecast(ctx),
  ];
}
