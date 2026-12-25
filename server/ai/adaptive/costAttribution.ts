import type { MarketInstrumentType } from '../../../src/aiTypes.ts';
import type { MakerSimConfig, RealisticMakerCostModel, ScalpConfig, ScalpInterval } from '../../../src/scalpTypes.ts';
import { computeRealisticMakerCostModel } from './scalpEngine.ts';

export interface ScalpCostComponent {
  key: 'entryFee' | 'exitFee' | 'spread' | 'slippage' | 'funding' | 'adverseSelection';
  label: string;
  pctOfNotional: number;
}

export interface ScalpCostScenario {
  multiplier: number;
  totalExpectedCostPct: number;
  components: ScalpCostComponent[];
  makerTpCostPct: number;
  emergencyTakerCostPct: number;
  model: RealisticMakerCostModel;
}

export interface ScalpCostAttributionReport {
  units: 'pct_of_notional';
  winProbabilityUsed: number;
  fundingMethod: 'configured_rate_estimate' | 'none_spot';
  assumptions: string[];
  scenarios: ScalpCostScenario[];
}

/**
 * Read-only decomposition of the existing realistic maker cost model.
 * Does not change fees, fills, expectancy, configuration, or trading state.
 * Funding is the configured-rate estimate used by the engine, not a replay of
 * historical exchange funding settlements.
 */
export function buildScalpCostAttribution(params: {
  cfg: ScalpConfig;
  makerCfg: MakerSimConfig;
  interval: ScalpInterval;
  side: 'LONG' | 'SHORT';
  winProb: number;
  marketType?: MarketInstrumentType;
}): ScalpCostAttributionReport {
  const marketType = params.marketType ?? 'usd_m_perpetual';
  const scenarios = [1, 1.5, 2].map((multiplier): ScalpCostScenario => {
    const model = computeRealisticMakerCostModel({
      ...params,
      marketType,
      costMultiplier: multiplier,
    });
    const blended = model.blendedRoundTrip;
    const components: ScalpCostComponent[] = [
      { key: 'entryFee', label: 'Entry maker fee', pctOfNotional: blended.entryFeePct },
      { key: 'exitFee', label: 'Probability-weighted exit fee', pctOfNotional: blended.exitFeeBlendedPct },
      { key: 'spread', label: 'Expected spread crossing', pctOfNotional: blended.spreadBlendedPct },
      { key: 'slippage', label: 'Expected emergency-exit slippage', pctOfNotional: blended.slippageBlendedPct },
      { key: 'funding', label: 'Estimated funding', pctOfNotional: blended.fundingPct },
      { key: 'adverseSelection', label: 'Expected adverse selection', pctOfNotional: blended.expectedAdverseSelectionPct },
    ];
    const componentTotal = components.reduce((sum, item) => sum + item.pctOfNotional, 0);
    if (Math.abs(componentTotal - blended.totalExpectedCostPct) > 1e-10) {
      throw new Error('Cost attribution components do not reconcile to the engine total.');
    }
    return {
      multiplier,
      totalExpectedCostPct: blended.totalExpectedCostPct,
      components,
      makerTpCostPct: model.makerTpExit.totalCostPct,
      emergencyTakerCostPct: model.emergencyTakerExit.totalCostPct,
      model,
    };
  });

  return {
    units: 'pct_of_notional',
    winProbabilityUsed: Math.max(0, Math.min(1, params.winProb)),
    fundingMethod: marketType === 'spot' ? 'none_spot' : 'configured_rate_estimate',
    assumptions: [
      'Uses the existing engine fee and execution-cost configuration without modifying it.',
      'Maker take-profit exits assume no spread crossing or slippage.',
      'Emergency exits use the configured taker fee, half-spread, slippage, and adverse-selection assumptions.',
      'Expected cost blends maker take-profit and emergency taker exits using the supplied win probability.',
      marketType === 'spot'
        ? 'Spot market: funding is excluded.'
        : 'Funding is estimated from the configured 8-hour rate and estimated holding periods; historical settlements are not replayed here.',
      'The 1×, 1.5×, and 2× scenarios scale configured cost inputs; they are sensitivity cases, not observed exchange costs.',
    ],
    scenarios,
  };
}
