import type { OhlcvCandle } from '../../../src/aiTypes.ts';
import type { MakerExecutionStats, MakerSimConfig, PendingMakerOrder } from '../../../src/scalpTypes.ts';

export function createDefaultMakerSimConfig(overrides: Partial<MakerSimConfig> = {}): MakerSimConfig {
  return {
    enabled: true,
    entryOffsetBps: 1.5, // Place resting limit 1.5 bps inside signal close
    queuePenetrationBps: 3.0, // Require 3.0 bps trade-through past limit for full queue fill
    minFillVolumeRatio: 0.45, // Candle volume must be >= 0.45x SMA20 to clear queue
    partialFillMinPct: 0.30, // Minimum partial fill when touched modestly with volume
    orderTtlBars: 3, // Expire resting order after 3 closed bars
    cancelDriftAtrMult: 1.2, // Cancel if market runs > 1.2x ATR away before fill
    allowOneReplace: true, // Permit at most one cancel-and-replace on small drift
    adverseSelectionBaseBps: 1.5, // Baseline toxic-flow adverse selection cost on fills
    adverseSelectionSpikeBps: 3.0, // Additional penalty when fill bar closes sharply against us
    emergencyExitFeeBps: 10, // Taker fee for SL / TIME_STOP / RISK_LIMIT emergency exits
    emergencyExitSlippageBps: 5, // Market-order slippage on emergency exits
    ...overrides,
  };
}

export function emptyMakerStats(): MakerExecutionStats {
  return {
    ordersSubmitted: 0,
    fullFills: 0,
    partialFills: 0,
    missedFills: 0,
    expiredOrders: 0,
    cancelledOrders: 0,
    replacedOrders: 0,
    partialRemaindersFilled: 0,
    partialRemaindersCancelled: 0,
    totalRemainderCancelledUsd: 0,
    fillRatePct: 0,
    avgFillRatio: 0,
    avgBarsToFill: null,
    makerTpExits: 0,
    emergencyTakerExits: 0,
    totalAdverseSelectionUsd: 0,
  };
}

/**
 * Computes conservative limit order entry price from completed signal reference price.
 * LONG bids slightly below reference; SHORT offers slightly above reference.
 */
export function computeMakerLimitPrice(
  refPrice: number,
  side: 'LONG' | 'SHORT',
  cfg: MakerSimConfig
): number {
  const offset = Math.max(0, cfg.entryOffsetBps) / 10_000;
  return side === 'LONG' ? refPrice * (1 - offset) : refPrice * (1 + offset);
}

export interface MakerFillEvaluation {
  outcome: 'FULL' | 'PARTIAL' | 'PENDING' | 'EXPIRED' | 'CANCELLED' | 'REPLACED';
  fillFraction: number; // Incremental fraction of targetNotionalUsd filled on this bar (0..1)
  fillPrice: number; // Effective fill price (limit price + adverse selection already embedded only in separate field)
  adverseSelectionBps: number;
  newLimitPrice?: number;
  reason: string;
}

/**
 * Conservative OHLCV-based maker limit fill simulator (no L2 order book assumed).
 *
 * CRITICAL RULES:
 * 1. Mere touch (`bar.low === limitPrice` for LONG) does NOT guarantee fill.
 * 2. Full fill requires trade-through penetration >= queuePenetrationBps scaled by
 *    conservative queue depth proxy AND adequate volume ratio.
 * 3. Modest penetration produces deterministic partial fill [partialFillMinPct..0.65] or stays pending.
 * 4. Adverse selection penalty scales up when candle closes sharply against the filled direction.
 * 5. Orders cancel immediately if price drifts > cancelDriftAtrMult * ATR away, or expire at TTL.
 */
export function simulateMakerOrderBar(params: {
  order: PendingMakerOrder;
  bar: OhlcvCandle;
  volumeRatio: number;
  cfg: MakerSimConfig;
  costMultiplier?: number;
}): MakerFillEvaluation {
  const { order, bar, volumeRatio, cfg, costMultiplier = 1 } = params;
  const mult = Math.max(0.5, costMultiplier);
  const limit = order.limitPrice;
  const isLong = order.side === 'LONG';

  // Queue depth proxy: thinner volume => harder queue clearance => larger penetration needed
  const safeVol = Math.max(0.2, volumeRatio);
  const queueDepthMultiplier = Math.min(1.6, Math.max(0.85, 0.75 + 0.45 / safeVol));
  const requiredPenFrac = ((cfg.queuePenetrationBps * mult) / 10_000) * queueDepthMultiplier;
  const touchOnly = isLong ? bar.low <= limit : bar.high >= limit;

  // How far price traded THROUGH the limit price in bps
  const penetrationFrac = isLong
    ? limit > 0
      ? (limit - bar.low) / limit
      : 0
    : limit > 0
      ? (bar.high - limit) / limit
      : 0;

  // Check favorable runaway drift (order left behind before fill)
  const driftAway = isLong ? bar.close - limit : limit - bar.close;
  const maxDrift = order.signalAtr * cfg.cancelDriftAtrMult;

  if (!touchOnly) {
    if (order.ageBars >= cfg.orderTtlBars) {
      return {
        outcome: 'EXPIRED',
        fillFraction: 0,
        fillPrice: limit,
        adverseSelectionBps: 0,
        reason: `Expired after ${order.ageBars} bar(s) without price reaching limit.`,
      };
    }
    if (maxDrift > 0 && driftAway > maxDrift) {
      if (cfg.allowOneReplace && order.replacements < 1 && driftAway <= maxDrift * 1.35) {
        const nextLimit = computeMakerLimitPrice(bar.close, order.side, cfg);
        return {
          outcome: 'REPLACED',
          fillFraction: 0,
          fillPrice: limit,
          adverseSelectionBps: 0,
          newLimitPrice: nextLimit,
          reason: `Cancel-replaced once after drift ${driftAway.toFixed(4)} (${nextLimit.toFixed(2)}).`,
        };
      }
      return {
        outcome: 'CANCELLED',
        fillFraction: 0,
        fillPrice: limit,
        adverseSelectionBps: 0,
        reason: `Cancelled: price ran away (${(driftAway / Math.max(1e-9, order.signalAtr)).toFixed(2)}× ATR).`,
      };
    }
    return {
      outcome: 'PENDING',
      fillFraction: 0,
      fillPrice: limit,
      adverseSelectionBps: 0,
      reason: 'Resting in queue; not yet touched.',
    };
  }

  // Touched, check if volume supports clearing resting queue ahead of us
  if (volumeRatio < cfg.minFillVolumeRatio) {
    if (order.ageBars >= cfg.orderTtlBars) {
      return {
        outcome: 'EXPIRED',
        fillFraction: 0,
        fillPrice: limit,
        adverseSelectionBps: 0,
        reason: `Missed fill on thin volume (${volumeRatio.toFixed(2)}× < ${cfg.minFillVolumeRatio.toFixed(2)}×) and expired.`,
      };
    }
    return {
      outcome: 'PENDING',
      fillFraction: 0,
      fillPrice: limit,
      adverseSelectionBps: 0,
      reason: `Touched limit but thin volume (${volumeRatio.toFixed(2)}×) insufficient to clear queue.`,
    };
  }

  // Compute deterministic adverse selection penalty (toxic flow when bar closes against fill)
  const barMoveAgainst = isLong ? Math.max(0, (limit - bar.close) / limit) : Math.max(0, (bar.close - limit) / limit);
  const adverseIntensity = Math.min(1, barMoveAgainst / Math.max(0.0005, requiredPenFrac * 4));
  const adverseSelectionBps =
    (cfg.adverseSelectionBaseBps + cfg.adverseSelectionSpikeBps * adverseIntensity) * mult;

  const remainingFrac = Math.max(
    0,
    order.targetNotionalUsd > 0 ? 1 - order.filledNotionalUsd / order.targetNotionalUsd : 0
  );

  // Full fill requires clear trade-through >= requiredPenFrac
  if (penetrationFrac >= requiredPenFrac) {
    return {
      outcome: 'FULL',
      fillFraction: remainingFrac,
      fillPrice: limit,
      adverseSelectionBps,
      reason: `Full maker fill (${(penetrationFrac * 10_000).toFixed(1)} bps through limit, vol ${volumeRatio.toFixed(2)}×, AS ${adverseSelectionBps.toFixed(1)} bps).`,
    };
  }

  // Touch-only or tiny penetration (< 25% of required): conservative queue miss!
  const penProgress = requiredPenFrac > 0 ? penetrationFrac / requiredPenFrac : 0;
  if (penProgress < 0.25) {
    if (order.ageBars >= cfg.orderTtlBars) {
      return {
        outcome: 'EXPIRED',
        fillFraction: 0,
        fillPrice: limit,
        adverseSelectionBps: 0,
        reason: `Touch-only missed fill (${(penetrationFrac * 10_000).toFixed(1)} bps < ${(requiredPenFrac * 10_000).toFixed(1)} bps queue req).`,
      };
    }
    return {
      outcome: 'PENDING',
      fillFraction: 0,
      fillPrice: limit,
      adverseSelectionBps: 0,
      reason: `Touch-only; resting behind queue (${(penProgress * 100).toFixed(0)}% penetration).`,
    };
  }

  // Modest trade-through: deterministic partial fill scaled by penetration & volume
  const partialTarget = Math.min(
    remainingFrac,
    Math.max(cfg.partialFillMinPct, Math.min(0.65, penProgress * 0.72 * Math.min(1.2, volumeRatio)))
  );
  return {
    outcome: partialTarget >= remainingFrac * 0.98 ? 'FULL' : 'PARTIAL',
    fillFraction: partialTarget,
    fillPrice: limit,
    adverseSelectionBps,
    reason: `Partial maker fill ${(partialTarget * 100).toFixed(0)}% (${(penetrationFrac * 10_000).toFixed(1)} bps penetration, AS ${adverseSelectionBps.toFixed(1)} bps).`,
  };
}

/**
 * Evaluates whether a resting maker take-profit order realistically fills inside a bar.
 * Requires modest trade-through past TP (touch-only does not guarantee TP fill).
 */
export function doesMakerTpFill(params: {
  side: 'LONG' | 'SHORT';
  tpPrice: number;
  bar: OhlcvCandle;
  volumeRatio: number;
  cfg: MakerSimConfig;
  costMultiplier?: number;
}): boolean {
  const { side, tpPrice, bar, volumeRatio, cfg, costMultiplier = 1 } = params;
  const mult = Math.max(0.5, costMultiplier);
  const reqPen = ((cfg.queuePenetrationBps * 0.55) * mult) / 10_000;
  if (volumeRatio < Math.max(0.25, cfg.minFillVolumeRatio * 0.6)) return false;
  return side === 'LONG' ? bar.high >= tpPrice * (1 + reqPen) : bar.low <= tpPrice * (1 - reqPen);
}

export function finalizeMakerStats(
  stats: MakerExecutionStats,
  fillRatios: number[],
  barsToFillList: number[]
): MakerExecutionStats {
  const totalAttempted = stats.ordersSubmitted;
  const totalFilled = stats.fullFills + stats.partialFills;
  return {
    ...stats,
    fillRatePct: totalAttempted > 0 ? Number(((totalFilled / totalAttempted) * 100).toFixed(1)) : 0,
    avgFillRatio:
      fillRatios.length > 0
        ? Number((fillRatios.reduce((a, b) => a + b, 0) / fillRatios.length).toFixed(3))
        : 0,
    avgBarsToFill:
      barsToFillList.length > 0
        ? Number((barsToFillList.reduce((a, b) => a + b, 0) / barsToFillList.length).toFixed(2))
        : null,
    totalRemainderCancelledUsd: Number((stats.totalRemainderCancelledUsd ?? 0).toFixed(2)),
    totalAdverseSelectionUsd: Number(stats.totalAdverseSelectionUsd.toFixed(2)),
  };
}
