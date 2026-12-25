import type { OhlcvCandle } from '../../../src/aiTypes.ts';
import type { ScalpConfig, ScalpInterval, ScalpStyle, ScalpRejectionStats } from '../../../src/scalpTypes.ts';
import { buildScalpIndicators, evaluateScalpBar } from './scalpEngine.ts';

export interface ScalpRejectionAttributionReport {
  symbol: string;
  interval: ScalpInterval;
  evaluatedBars: number;
  warmupBars: number;
  candidateBars: number;
  rawSignalBars: number;
  rawSignalsByStyle: Record<ScalpStyle, number>;
  exclusiveRejections: ScalpRejectionStats;
  overlappingFlags: { liquiditySpread: number; volatility: number; costGateLong: number; costGateShort: number; nonFinite: number };
  regimeCounts: Record<string, number>;
  volumeRatio: { belowConfiguredFloor: number; median: number | null; p25: number | null; p75: number | null };
  atrPct: { belowConfiguredFloor: number; aboveConfiguredCeiling: number; median: number | null; p25: number | null; p75: number | null };
  interpretation: string[];
}

function quantile(values: number[], q: number): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const position = (sorted.length - 1) * q;
  const lo = Math.floor(position), hi = Math.ceil(position);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (position - lo);
}

/** Read-only historical gate attribution. Counts real engine decisions; it does not relax filters or simulate hypothetical P&L. */
export function runScalpRejectionAttribution(params: {
  symbol: string;
  interval: ScalpInterval;
  candles: OhlcvCandle[];
  config: ScalpConfig;
}): ScalpRejectionAttributionReport {
  const { symbol, interval, candles, config } = params;
  const ind = buildScalpIndicators(candles, config.filters.vwapWindow);
  const exclusiveRejections: ScalpRejectionStats = {
    costGate: 0, liquiditySpread: 0, volatility: 0, cooldown: 0, frequencyCap: 0,
    dailyProfitLock: 0, dailyLossLimit: 0, drawdownBreaker: 0, noSignal: 0, nonFiniteRejected: 0,
  };
  const rawSignalsByStyle: Record<ScalpStyle, number> = {
    short_momentum: 0, micro_trend: 0, ema_pullback: 0, vwap_reversion: 0, range_scalp: 0,
  };
  const overlappingFlags = { liquiditySpread: 0, volatility: 0, costGateLong: 0, costGateShort: 0, nonFinite: 0 };
  const regimeCounts: Record<string, number> = {};
  const ratios: number[] = [], atrPcts: number[] = [];
  let warmupBars = 0, candidateBars = 0, rawSignalBars = 0, belowVolume = 0, belowAtr = 0, aboveAtr = 0;
  for (let idx = 0; idx < candles.length; idx++) {
    if (idx < Math.max(55, config.filters.vwapWindow)) { warmupBars++; continue; }
    const result = evaluateScalpBar({ candles, ind, idx, interval, cfg: config });
    if (result.rejectType) exclusiveRejections[result.rejectType]++;
    regimeCounts[result.regime] = (regimeCounts[result.regime] ?? 0) + 1;
    if (result.candidate) candidateBars++;
    if (result.diagnostics.rawSignals.length) rawSignalBars++;
    for (const signal of result.diagnostics.rawSignals) rawSignalsByStyle[signal.style]++;
    const flags = result.diagnostics.preFilterFlags;
    if (flags.liquiditySpread !== null) overlappingFlags.liquiditySpread++;
    if (flags.volatility !== null) overlappingFlags.volatility++;
    if (flags.costGateLong !== null) overlappingFlags.costGateLong++;
    if (flags.costGateShort !== null) overlappingFlags.costGateShort++;
    if (flags.nonFinite) overlappingFlags.nonFinite++;
    ratios.push(result.volumeRatio); atrPcts.push(result.atrPct);
    if (result.volumeRatio < config.filters.minVolumeRatio) belowVolume++;
    if (result.atrPct < config.filters.minAtrPct) belowAtr++;
    if (result.atrPct > config.filters.maxAtrPct) aboveAtr++;
  }
  const eligible = candles.length - warmupBars;
  const medianVolume = quantile(ratios, 0.5), medianAtr = quantile(atrPcts, 0.5);
  const interpretation: string[] = [];
  if (eligible && belowVolume / eligible >= 0.25) interpretation.push('At least 25% of evaluated bars are below the configured liquidity floor; review alongside fill quality and execution costs before changing it.');
  if (eligible && (belowAtr + aboveAtr) / eligible >= 0.25) interpretation.push('Volatility boundaries exclude at least 25% of evaluated bars; validate any regime-specific adjustment out-of-sample.');
  if (candidateBars === 0) interpretation.push('No candidate survived current engine gates in this sample. Counts alone do not establish profitability or justify loosening filters.');
  if (!interpretation.length) interpretation.push('No single measured pre-filter dominates at the 25% level. Inspect strategy/regime counts and use realistic execution backtests.');
  return {
    symbol, interval, evaluatedBars: eligible, warmupBars, candidateBars, rawSignalBars, rawSignalsByStyle,
    exclusiveRejections, overlappingFlags, regimeCounts,
    volumeRatio: { belowConfiguredFloor: belowVolume, median: medianVolume, p25: quantile(ratios, 0.25), p75: quantile(ratios, 0.75) },
    atrPct: { belowConfiguredFloor: belowAtr, aboveConfiguredCeiling: aboveAtr, median: medianAtr, p25: quantile(atrPcts, 0.25), p75: quantile(atrPcts, 0.75) },
    interpretation,
  };
}
