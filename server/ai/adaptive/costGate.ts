import type { MarketInterval } from '../../../src/aiTypes.ts';
import type { AdaptiveCostConfig, CostGateEvaluation } from '../../../src/adaptiveTypes.ts';
import { INTERVAL_MS } from '../marketData.ts';

export function computeRoundTripCostPct(
  costs: AdaptiveCostConfig,
  interval: MarketInterval,
  side: 'LONG' | 'SHORT' | 'FLAT' = 'LONG',
  useMaker = false
): {
  takerFeeRoundTripPct: number;
  spreadPct: number;
  slippageRoundTripPct: number;
  estimatedFundingPct: number;
  totalEstimatedCostPct: number;
} {
  const feeBps = useMaker ? costs.makerBps : costs.takerBps;
  const takerFeeRoundTripPct = (feeBps * 2) / 100;
  const spreadPct = costs.spreadBps / 100;
  const slippageRoundTripPct = (costs.slippageBps * 2) / 100;
  const intervalHours = INTERVAL_MS[interval] / (60 * 60 * 1000);
  const holdHours = Math.max(intervalHours, costs.expectedHoldBars * intervalHours);
  const fundingPeriods = holdHours / 8;
  // Shorts receive positive funding at conservative half rate; longs pay full conservative funding
  const estimatedFundingPct =
    side === 'SHORT'
      ? Math.max(0, (costs.fundingRate8hBps / 100) * fundingPeriods * -0.25)
      : (Math.max(0, costs.fundingRate8hBps) / 100) * fundingPeriods;

  const totalEstimatedCostPct =
    takerFeeRoundTripPct + spreadPct + slippageRoundTripPct + estimatedFundingPct;
  return {
    takerFeeRoundTripPct: Number(takerFeeRoundTripPct.toFixed(4)),
    spreadPct: Number(spreadPct.toFixed(4)),
    slippageRoundTripPct: Number(slippageRoundTripPct.toFixed(4)),
    estimatedFundingPct: Number(estimatedFundingPct.toFixed(4)),
    totalEstimatedCostPct: Number(totalEstimatedCostPct.toFixed(4)),
  };
}

/**
 * Conservative pre-trade cost & edge evaluator.
 * Rejects trades if market data is stale, costs are unavailable, R:R < 1.2,
 * or expected move does not clear estimated round-trip costs by minEdgeMultiple.
 */
export function evaluateCostGate(params: {
  costs: AdaptiveCostConfig;
  interval: MarketInterval;
  side: 'LONG' | 'SHORT' | 'FLAT';
  expectedMovePct: number;
  stopDistAtr: number;
  tpDistAtr: number;
  dataStale?: boolean;
}): CostGateEvaluation {
  const { costs, interval, side, expectedMovePct, stopDistAtr, tpDistAtr, dataStale = false } = params;

  const costBreakdown = computeRoundTripCostPct(costs, interval, side);
  const rewardToRiskRatio = stopDistAtr > 0 ? tpDistAtr / stopDistAtr : 0;
  const minRequiredEdgePct = costBreakdown.totalEstimatedCostPct * Math.max(1.2, costs.minEdgeMultiple);
  const expectedEdgeAfterCostsPct = expectedMovePct - costBreakdown.totalEstimatedCostPct;

  if (dataStale) {
    return {
      allowed: false,
      ...costBreakdown,
      expectedMovePct: Number(expectedMovePct.toFixed(3)),
      expectedEdgeAfterCostsPct: Number(expectedEdgeAfterCostsPct.toFixed(3)),
      rewardToRiskRatio: Number(rewardToRiskRatio.toFixed(2)),
      minRequiredEdgePct: Number(minRequiredEdgePct.toFixed(3)),
      reason: 'Rejected: market data is stale or incomplete.',
    };
  }

  if (
    !Number.isFinite(costBreakdown.totalEstimatedCostPct) ||
    !Number.isFinite(expectedMovePct) ||
    costBreakdown.totalEstimatedCostPct <= 0
  ) {
    return {
      allowed: false,
      ...costBreakdown,
      expectedMovePct: 0,
      expectedEdgeAfterCostsPct: 0,
      rewardToRiskRatio: Number(rewardToRiskRatio.toFixed(2)),
      minRequiredEdgePct: 0,
      reason: 'Rejected: cost or expected movement estimate unavailable.',
    };
  }

  if (side === 'FLAT') {
    return {
      allowed: false,
      ...costBreakdown,
      expectedMovePct: Number(expectedMovePct.toFixed(3)),
      expectedEdgeAfterCostsPct: Number(expectedEdgeAfterCostsPct.toFixed(3)),
      rewardToRiskRatio: Number(rewardToRiskRatio.toFixed(2)),
      minRequiredEdgePct: Number(minRequiredEdgePct.toFixed(3)),
      reason: 'No directional signal.',
    };
  }

  if (rewardToRiskRatio < 1.2) {
    return {
      allowed: false,
      ...costBreakdown,
      expectedMovePct: Number(expectedMovePct.toFixed(3)),
      expectedEdgeAfterCostsPct: Number(expectedEdgeAfterCostsPct.toFixed(3)),
      rewardToRiskRatio: Number(rewardToRiskRatio.toFixed(2)),
      minRequiredEdgePct: Number(minRequiredEdgePct.toFixed(3)),
      reason: `Rejected: reward-to-risk (${rewardToRiskRatio.toFixed(2)}) below minimum 1.20.`,
    };
  }

  if (expectedMovePct < minRequiredEdgePct || expectedEdgeAfterCostsPct <= 0) {
    return {
      allowed: false,
      ...costBreakdown,
      expectedMovePct: Number(expectedMovePct.toFixed(3)),
      expectedEdgeAfterCostsPct: Number(expectedEdgeAfterCostsPct.toFixed(3)),
      rewardToRiskRatio: Number(rewardToRiskRatio.toFixed(2)),
      minRequiredEdgePct: Number(minRequiredEdgePct.toFixed(3)),
      reason: `Rejected: expected move ${expectedMovePct.toFixed(2)}% < required ${minRequiredEdgePct.toFixed(2)}% (${costs.minEdgeMultiple}× cost ${costBreakdown.totalEstimatedCostPct.toFixed(2)}%).`,
    };
  }

  return {
    allowed: true,
    ...costBreakdown,
    expectedMovePct: Number(expectedMovePct.toFixed(3)),
    expectedEdgeAfterCostsPct: Number(expectedEdgeAfterCostsPct.toFixed(3)),
    rewardToRiskRatio: Number(rewardToRiskRatio.toFixed(2)),
    minRequiredEdgePct: Number(minRequiredEdgePct.toFixed(3)),
    reason: `Passed: expected edge +${expectedEdgeAfterCostsPct.toFixed(2)}% after ${costBreakdown.totalEstimatedCostPct.toFixed(2)}% est. cost (R:R ${rewardToRiskRatio.toFixed(2)}).`,
  };
}
