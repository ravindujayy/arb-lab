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
 * Read-only decomposition of configured execution-cost assumptions.
 * Does not change fees, fills, expectancy, configuration, or trading state.
 * This is an analytical estimate, not a replay of realized maker fills:
 * the maker simulator calculates adverse selection dynamically from each fill candle.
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
      { key: 'adverseSelection', label: 'Expected adverse selection (assumption)', pctOfNotional: blended.expectedAdverseSelectionPct },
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
      'Uses configured maker/taker fees, spread, slippage, and funding inputs without modifying them.',
      'Maker take-profit exits assume no spread crossing or exit slippage.',
      'Emergency exits use the configured taker fee, half-spread, slippage, and adverse-selection assumptions.',
      'Expected cost blends maker take-profit and emergency taker exits using the supplied win probability.',
      'Adverse-selection estimate uses a fixed 35% spike-intensity proxy on the emergency-exit branch; actual maker fills use candle-dependent intensity.',
      marketType === 'spot'
        ? 'Spot market: funding is excluded.'
        : 'Funding is estimated from the configured 8-hour rate and estimated holding periods; historical settlements are not replayed here.',
      'The 1×, 1.5×, and 2× scenarios scale configured cost inputs; they are sensitivity cases, not observed exchange costs.',
    ],
    scenarios,
  };
}
