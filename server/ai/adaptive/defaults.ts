import type { AdaptiveEnsembleConfig, AdaptiveRiskConfig } from '../../../src/adaptiveTypes.ts';

const HARD_RISK_CEILINGS = {
  riskPerTradePct: 0.9,
  maxTotalExposurePct: 60,
  maxPositionPct: 22,
  maxConcurrentPositions: 3,
  dailyLossLimitPct: 3,
  maxDrawdownPct: 12,
  maxCorrelationExposure: 2,
  volatilityThrottleHighPct: 80,
  volatilityFreezePct: 7.5,
} as const;

/** Fail closed: invalid/non-finite risk values fall back to defaults; valid values can only be tightened. */
export function sanitizeAdaptiveRiskConfig(
  candidate: Partial<AdaptiveRiskConfig> | null | undefined,
  defaults: AdaptiveRiskConfig = createDefaultAdaptiveConfig().risk
): AdaptiveRiskConfig {
  const bounded = (key: keyof typeof HARD_RISK_CEILINGS, min: number): number => {
    const value = candidate?.[key];
    const fallback = defaults[key];
    if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
    return Math.max(min, Math.min(HARD_RISK_CEILINGS[key], value));
  };
  const integerBounded = (key: 'maxConcurrentPositions' | 'maxCorrelationExposure', min: number): number =>
    Math.floor(bounded(key, min));
  return {
    riskPerTradePct: bounded('riskPerTradePct', 0.01),
    maxTotalExposurePct: bounded('maxTotalExposurePct', 1),
    maxPositionPct: bounded('maxPositionPct', 1),
    maxConcurrentPositions: integerBounded('maxConcurrentPositions', 1),
    dailyLossLimitPct: bounded('dailyLossLimitPct', 0.1),
    maxDrawdownPct: bounded('maxDrawdownPct', 0.1),
    maxCorrelationExposure: integerBounded('maxCorrelationExposure', 1),
    trailingStopEnabled: typeof candidate?.trailingStopEnabled === 'boolean'
      ? candidate.trailingStopEnabled
      : defaults.trailingStopEnabled,
    volatilityThrottleHighPct: bounded('volatilityThrottleHighPct', 1),
    volatilityFreezePct: bounded('volatilityFreezePct', 0.1),
  };
}

export function createDefaultAdaptiveConfig(
  overrides: Partial<AdaptiveEnsembleConfig> = {}
): AdaptiveEnsembleConfig {
  const base: AdaptiveEnsembleConfig = {
    version: 1,
    name: 'ARB LAB ADAPTIVE AI ENSEMBLE',
    createdAt: new Date().toISOString(),
    adxTrendThreshold: 22,
    emaFastPeriod: 20,
    emaSlowPeriod: 50,
    donchianPeriod: 20,
    volumeConfirmRatio: 1.15,
    rsiOversold: 34,
    rsiOverbought: 66,
    bbPeriod: 20,
    bbStdDev: 2.0,
    atrPeriod: 14,
    trendSlAtr: 2.5,
    trendTpAtr: 5.5,
    breakoutSlAtr: 2.2,
    breakoutTpAtr: 5.0,
    rangeSlAtr: 1.8,
    rangeTpAtr: 2.8,
    volSlAtr: 2.4,
    volTpAtr: 5.0,
    forecastMinProbEdge: 0.06,
    forecastHorizonBars: 6,
    forecastRetrainEveryBars: 42,
    maxHoldBars: 96,
    allowShort: true,
    weights: {
      adx_ema_trend: 1.2,
      momentum_breakout: 1.0,
      range_mean_reversion: 0.9,
      volatility_adaptive: 1.0,
      ai_forecast: 0.95,
    },
    regimeCompatBonus: {},
    costs: {
      takerBps: 10,
      makerBps: 4,
      slippageBps: 5,
      spreadBps: 2,
      fundingRate8hBps: 1,
      minEdgeMultiple: 2.2,
      expectedHoldBars: 16,
    },
    risk: {
      riskPerTradePct: 0.9,
      maxTotalExposurePct: 60,
      maxPositionPct: 22,
      maxConcurrentPositions: 3,
      dailyLossLimitPct: 3.0,
      maxDrawdownPct: 12.0,
      maxCorrelationExposure: 2,
      trailingStopEnabled: true,
      volatilityThrottleHighPct: 80,
      volatilityFreezePct: 7.5,
    },
    selector: {
      minHoldBars: 6,
      hysteresisMargin: 0.12,
      minConfidence: 0.42,
      lookbackTradesForWeight: 15,
      disableNegativeSpecialistBelow: -6.0,
    },
  };

  return {
    ...base,
    ...overrides,
    weights: { ...base.weights, ...(overrides.weights ?? {}) },
    costs: { ...base.costs, ...(overrides.costs ?? {}) },
    risk: { ...base.risk, ...(overrides.risk ?? {}) },
    selector: { ...base.selector, ...(overrides.selector ?? {}) },
    regimeCompatBonus: { ...(overrides.regimeCompatBonus ?? {}) },
  };
}

export function cloneConfig(cfg: AdaptiveEnsembleConfig): AdaptiveEnsembleConfig {
  return JSON.parse(JSON.stringify(cfg)) as AdaptiveEnsembleConfig;
}
