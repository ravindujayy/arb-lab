import type { MarketInterval } from '../../../src/aiTypes.ts';
import type {
  AdaptiveEnsembleConfig,
  AdaptiveRegime,
  AdaptiveTradeRecord,
  EnsembleDecision,
  ForecastPrediction,
  RegimeDetectionSnapshot,
  SpecialistId,
  SpecialistScoreBreakdown,
  SpecialistSignal,
} from '../../../src/adaptiveTypes.ts';
import { evaluateCostGate } from './costGate.ts';

const BASE_REGIME_COMPAT: Record<AdaptiveRegime, Record<SpecialistId, number>> = {
  STRONG_UPTREND: {
    adx_ema_trend: 1.0,
    momentum_breakout: 0.85,
    volatility_adaptive: 0.78,
    ai_forecast: 0.72,
    range_mean_reversion: 0.0,
  },
  STRONG_DOWNTREND: {
    adx_ema_trend: 1.0,
    momentum_breakout: 0.82,
    volatility_adaptive: 0.78,
    ai_forecast: 0.72,
    range_mean_reversion: 0.0,
  },
  SIDEWAYS: {
    range_mean_reversion: 0.92,
    ai_forecast: 0.65,
    volatility_adaptive: 0.48,
    momentum_breakout: 0.35,
    adx_ema_trend: 0.15,
  },
  HIGH_VOLATILITY: {
    volatility_adaptive: 0.95,
    adx_ema_trend: 0.55,
    momentum_breakout: 0.48,
    ai_forecast: 0.45,
    range_mean_reversion: 0.0,
  },
  LOW_VOLATILITY: {
    range_mean_reversion: 0.88,
    momentum_breakout: 0.76,
    ai_forecast: 0.64,
    volatility_adaptive: 0.62,
    adx_ema_trend: 0.25,
  },
  TRANSITION: {
    volatility_adaptive: 0.85,
    momentum_breakout: 0.75,
    ai_forecast: 0.70,
    adx_ema_trend: 0.48,
    range_mean_reversion: 0.25,
  },
  UNKNOWN: {
    volatility_adaptive: 0.5,
    adx_ema_trend: 0.4,
    momentum_breakout: 0.4,
    range_mean_reversion: 0.4,
    ai_forecast: 0.4,
  },
};

export interface SelectorState {
  activeSpecialist: SpecialistId | null;
  barsSinceSwitch: number;
}

function computeRollingPastStats(
  pastTrades: AdaptiveTradeRecord[],
  specialistId: SpecialistId,
  lookback: number
): {
  trades: number;
  cumulativeReturnPct: number;
  winRate: number;
  drawdownPct: number;
  stability: number;
  expectancyPct: number;
} {
  const relevant = pastTrades
    .filter((t) => t.specialistId === specialistId)
    .slice(-lookback);
  if (relevant.length === 0) {
    return { trades: 0, cumulativeReturnPct: 0, winRate: 0.5, drawdownPct: 0, stability: 0.5, expectancyPct: 0 };
  }
  let cum = 0;
  let peak = 0;
  let maxDd = 0;
  let wins = 0;
  for (const t of relevant) {
    cum += t.returnPct;
    if (cum > peak) peak = cum;
    const dd = peak - cum;
    if (dd > maxDd) maxDd = dd;
    if (t.netPnlUsd > 0) wins += 1;
  }
  const expectancyPct = cum / relevant.length;
  const mean = expectancyPct;
  const variance =
    relevant.length >= 2
      ? relevant.reduce((acc, t) => acc + (t.returnPct - mean) ** 2, 0) / (relevant.length - 1)
      : 0;
  const std = Math.sqrt(variance);
  const stability = Math.max(0.1, Math.min(1, 1 / (1 + std / 4)));
  return {
    trades: relevant.length,
    cumulativeReturnPct: cum,
    winRate: wins / relevant.length,
    drawdownPct: maxDd,
    stability,
    expectancyPct,
  };
}

/**
 * Dynamic specialist selector using strictly past completed trades, regime compatibility,
 * signal confidence, cost efficiency, hysteresis, and minimum holding period.
 */
export function selectEnsembleDecision(params: {
  timestamp: number;
  symbol: string;
  interval: MarketInterval;
  regime: RegimeDetectionSnapshot;
  specialists: SpecialistSignal[];
  forecast: ForecastPrediction | null;
  pastTrades: AdaptiveTradeRecord[];
  config: AdaptiveEnsembleConfig;
  selectorState: SelectorState;
  dataStale?: boolean;
}): { decision: EnsembleDecision; nextSelectorState: SelectorState } {
  const {
    timestamp,
    symbol,
    interval,
    regime,
    specialists,
    forecast,
    pastTrades,
    config,
    selectorState,
    dataStale = false,
  } = params;

  const scores: SpecialistScoreBreakdown[] = specialists.map((sig) => {
    const baseCompat = BASE_REGIME_COMPAT[regime.regime]?.[sig.specialistId] ?? 0.3;
    const bonus = config.regimeCompatBonus[regime.regime]?.[sig.specialistId] ?? 0;
    const regimeCompat = Math.max(0, Math.min(1.1, baseCompat + bonus));

    const stats = computeRollingPastStats(
      pastTrades,
      sig.specialistId,
      config.selector.lookbackTradesForWeight
    );
    const weight = Math.max(0.2, Math.min(2.0, config.weights[sig.specialistId] ?? 1.0));

    // Recent OOS score normalized cleanly around 0.5
    const recentOosScore =
      stats.trades >= 2
        ? Math.max(0, Math.min(1, 0.5 + stats.expectancyPct / 6))
        : 0.5;
    const drawdownPenalty = Math.min(0.45, stats.drawdownPct * 0.03);
    const costGateProbe = evaluateCostGate({
      costs: config.costs,
      interval,
      side: sig.signal === 'FLAT' ? 'LONG' : sig.signal,
      expectedMovePct: Math.max(0, sig.expectedMovePct),
      stopDistAtr: sig.stopDistAtr,
      tpDistAtr: sig.tpDistAtr,
      dataStale,
    });
    const costEfficiency =
      sig.signal === 'FLAT'
        ? 0.35
        : costGateProbe.allowed
          ? Math.min(1, 0.55 + Math.max(0, costGateProbe.expectedEdgeAfterCostsPct) / 4)
          : 0.1;

    // Hard disqualifications (never create an absorbing permanent lockout from past rolling stats)
    let rejectionReason: string | null = null;
    let rollingLossPenalty = 0;
    if (regimeCompat < 0.15) {
      rejectionReason = `Incompatible with ${regime.regime}`;
    } else if (!sig.active) {
      rejectionReason = sig.rejectionReason || 'Specialist inactive in current regime';
    } else if (sig.signal !== 'FLAT' && sig.confidence < config.selector.minConfidence) {
      rejectionReason = `Low confidence (${(sig.confidence * 100).toFixed(0)}% < ${(config.selector.minConfidence * 100).toFixed(0)}%)`;
    } else if (sig.signal !== 'FLAT' && !costGateProbe.allowed) {
      rejectionReason = costGateProbe.reason;
    } else if (stats.trades >= 5 && stats.cumulativeReturnPct < config.selector.disableNegativeSpecialistBelow) {
      // Soft demotion rather than permanent death so strong future regime fits can recover
      rollingLossPenalty = 0.25;
    }

    const eligible = rejectionReason === null;
    const rawScore =
      (regimeCompat * 0.34 +
        recentOosScore * 0.20 +
        (sig.signal === 'FLAT' ? 0.15 : sig.confidence) * 0.22 +
        stats.stability * 0.12 +
        costEfficiency * 0.12 -
        drawdownPenalty -
        rollingLossPenalty) *
      (0.7 + 0.3 * weight);

    return {
      specialistId: sig.specialistId,
      totalScore: Number(Math.max(0, rawScore).toFixed(4)),
      regimeCompat: Number(regimeCompat.toFixed(3)),
      recentOosScore: Number(recentOosScore.toFixed(3)),
      signalConfidence: Number(sig.confidence.toFixed(3)),
      drawdownPenalty: Number(drawdownPenalty.toFixed(3)),
      stabilityScore: Number(stats.stability.toFixed(3)),
      costEfficiency: Number(costEfficiency.toFixed(3)),
      weight: Number(weight.toFixed(3)),
      eligible,
      rejectionReason,
    };
  });

  // Sort strictly eligible specialists by composite score (not raw ROI alone)
  const sortedAll = [...scores].sort((a, b) => b.totalScore - a.totalScore);
  const eligibleDirectional = sortedAll.filter((s) => {
    if (!s.eligible) return false;
    const sig = specialists.find((sp) => sp.specialistId === s.specialistId);
    return sig && sig.signal !== 'FLAT';
  });
  const eligibleAny = sortedAll.filter((s) => s.eligible);

  const prevId = selectorState.activeSpecialist;
  const bestCandidate = eligibleDirectional[0] ?? eligibleAny[0] ?? null;

  let chosenId: SpecialistId | null = bestCandidate?.specialistId ?? null;
  let switched = false;
  let switchReason = 'No eligible specialist meets regime, confidence, and cost criteria.';

  if (prevId && bestCandidate) {
    const prevScore = scores.find((s) => s.specialistId === prevId);
    const prevSignal = specialists.find((s) => s.specialistId === prevId);
    if (prevScore && prevScore.eligible && prevId !== bestCandidate.specialistId) {
      const inMinHold = selectorState.barsSinceSwitch < config.selector.minHoldBars;
      const diff = bestCandidate.totalScore - prevScore.totalScore;
      const prevHasSignal = prevSignal && prevSignal.signal !== 'FLAT';
      const bestHasSignal =
        specialists.find((s) => s.specialistId === bestCandidate.specialistId)?.signal !== 'FLAT';

      if (inMinHold && (prevHasSignal || !bestHasSignal)) {
        chosenId = prevId;
        switchReason = `Kept ${prevId} (min hold ${selectorState.barsSinceSwitch}/${config.selector.minHoldBars} bars).`;
      } else if (diff < config.selector.hysteresisMargin && (prevHasSignal || !bestHasSignal)) {
        chosenId = prevId;
        switchReason = `Kept ${prevId} (hysteresis margin: +${diff.toFixed(3)} < ${config.selector.hysteresisMargin}).`;
      } else {
        switched = true;
        switchReason = `Switched ${prevId} → ${bestCandidate.specialistId} (+${diff.toFixed(3)} score advantage in ${regime.regime}).`;
      }
    } else if (!prevScore?.eligible) {
      switched = true;
      switchReason = `Replaced ${prevId} (${prevScore?.rejectionReason ?? 'ineligible'}) → ${bestCandidate.specialistId}.`;
    } else {
      switchReason = `Retained ${chosenId} as top-scoring specialist in ${regime.regime}.`;
    }
  } else if (!prevId && bestCandidate) {
    switched = true;
    switchReason = `Selected ${bestCandidate.specialistId} (score ${bestCandidate.totalScore.toFixed(3)}) for ${regime.regime}.`;
  }

  const chosenSig = chosenId ? specialists.find((s) => s.specialistId === chosenId) ?? null : null;
  const finalCostGate = chosenSig
    ? evaluateCostGate({
        costs: config.costs,
        interval,
        side: chosenSig.signal,
        expectedMovePct: chosenSig.expectedMovePct,
        stopDistAtr: chosenSig.stopDistAtr,
        tpDistAtr: chosenSig.tpDistAtr,
        dataStale,
      })
    : evaluateCostGate({
        costs: config.costs,
        interval,
        side: 'FLAT',
        expectedMovePct: 0,
        stopDistAtr: 0,
        tpDistAtr: 0,
        dataStale,
      });

  let finalSignal = chosenSig?.signal ?? 'FLAT';
  let blockedBy: string | null = null;
  if (dataStale) {
    finalSignal = 'FLAT';
    blockedBy = 'Stale or incomplete market data';
  } else if (finalSignal !== 'FLAT' && !finalCostGate.allowed) {
    finalSignal = 'FLAT';
    blockedBy = finalCostGate.reason;
  } else if (!chosenId) {
    blockedBy = 'All specialists filtered out by regime/OOS/cost rules';
  }

  const nextSelectorState: SelectorState = {
    activeSpecialist: chosenId,
    barsSinceSwitch: switched ? 0 : selectorState.barsSinceSwitch + 1,
  };

  const explanation =
    chosenSig && finalSignal !== 'FLAT'
      ? `${chosenSig.specialistId} selected for ${regime.regime} (${switchReason}). Signal: ${finalSignal} (${(chosenSig.confidence * 100).toFixed(0)}% conf). ${chosenSig.rationale} Cost check: ${finalCostGate.reason}`
      : `${regime.summary} ${switchReason}${blockedBy ? ` Blocked: ${blockedBy}` : chosenSig ? ` Status: ${chosenSig.rationale}` : ''}`;

  return {
    decision: {
      timestamp,
      symbol,
      interval,
      regime,
      selectedSpecialist: chosenId,
      previousSpecialist: prevId,
      switched,
      switchReason,
      finalSignal,
      confidence: chosenSig?.confidence ?? 0,
      sizeMultiplier: chosenSig?.sizeMultiplier ?? 1,
      stopDistAtr: chosenSig?.stopDistAtr ?? config.trendSlAtr,
      tpDistAtr: chosenSig?.tpDistAtr ?? config.trendTpAtr,
      trailingStopAtr: config.risk.trailingStopEnabled ? (chosenSig?.trailingStopAtr ?? null) : null,
      costGate: finalCostGate,
      forecast,
      specialists,
      scores: sortedAll,
      explanation,
      blockedBy,
    },
    nextSelectorState,
  };
}
