import type { ExchangeSource, MarketInstrumentType, MarketInterval, MarketRegime } from './aiTypes.ts';
import type { AdaptiveMetrics, ValidationVerdict } from './adaptiveTypes.ts';

export type ScalpInterval = '1m' | '3m' | '5m' | '15m';

export type ScalpStyle =
  | 'short_momentum'
  | 'micro_trend'
  | 'ema_pullback'
  | 'vwap_reversion'
  | 'range_scalp';

export type ScalpExecutionMode = 'maker_limit' | 'taker_market';

export type ScalpExecutionModelLabel =
  | 'naive_touch_baseline'
  | 'realistic_maker_limit_sim'
  | 'taker_market_sim';

export type ScalpFundingStatus = 'AVAILABLE' | 'PARTIAL' | 'UNAVAILABLE';

export const SCALP_TARGET_GRID = [0.15, 0.2, 0.25, 0.3, 0.4, 0.5, 0.75] as const;
export const SCALP_INTERVALS: ScalpInterval[] = ['1m', '3m', '5m', '15m'];

export interface ScalpStyleMeta {
  id: ScalpStyle;
  name: string;
  shortName: string;
  description: string;
  allowedRegimes: MarketRegime[];
}

export const SCALP_STYLE_CATALOG: ScalpStyleMeta[] = [
  {
    id: 'short_momentum',
    name: 'Short-Horizon Momentum',
    shortName: 'Momentum',
    description: 'Volume-confirmed impulse continuation with fast EMA8/21 alignment & RSI7 guardrail.',
    allowedRegimes: ['STRONG_UPTREND', 'STRONG_DOWNTREND', 'TRANSITION', 'LOW_VOLATILITY'],
  },
  {
    id: 'micro_trend',
    name: 'Micro-Trend Continuation',
    shortName: 'Micro-Trend',
    description: 'ADX-gated EMA8/21/55 stack with DI directional confirmation.',
    allowedRegimes: ['STRONG_UPTREND', 'STRONG_DOWNTREND'],
  },
  {
    id: 'ema_pullback',
    name: 'EMA Pullback Entry',
    shortName: 'EMA Pullback',
    description: 'Joins established EMA21/55 micro-trends after controlled pullback to EMA8/21.',
    allowedRegimes: ['STRONG_UPTREND', 'STRONG_DOWNTREND', 'TRANSITION'],
  },
  {
    id: 'vwap_reversion',
    name: 'VWAP Mean Reversion',
    shortName: 'VWAP Revert',
    description: 'Fades statistically stretched rolling VWAP z-score deviations with rejection wick.',
    allowedRegimes: ['SIDEWAYS', 'LOW_VOLATILITY', 'TRANSITION'],
  },
  {
    id: 'range_scalp',
    name: 'Range Scalp',
    shortName: 'Range Scalp',
    description: 'Bollinger outer-band + RSI7 reversal strictly inside confirmed low-ADX ranges.',
    allowedRegimes: ['SIDEWAYS', 'LOW_VOLATILITY'],
  },
];

export interface ScalpCostConfig {
  executionMode: ScalpExecutionMode;
  makerFeeBps: number; // per side (e.g. 4 bps = 0.04% maker; VIP0/BNB discount varies)
  takerFeeBps: number; // per side (e.g. 10 bps = 0.10% Binance spot/perp taker baseline)
  spreadBps: number; // full bid-ask spread estimate in bps
  makerSlippageBps: number; // per side conservative adverse fill estimate
  takerSlippageBps: number; // per side conservative market impact estimate
  fundingRate8hBps: number; // perpetual 8h funding estimate
}

export interface ScalpRiskConfig {
  riskPerTradePct: number; // % equity risked to stop-loss per scalp
  maxPositionPct: number; // max notional % equity per position
  maxTotalExposurePct: number; // max combined notional % equity
  maxConcurrentPositions: number;
  maxCorrelationExposure: number; // max same-direction correlated crypto positions
  cooldownBarsAfterLosses: number; // pause entries for N bars after consecutive loss trigger
  consecutiveLossesForCooldown: number;
  maxTradesPerDay: number;
  dailyProfitProtectionPct: number; // lock new entries once UTC day realized >= +X% (0 = disabled)
  dailyLossLimitPct: number; // halt entries for rest of UTC day once <= -X%
  maxDrawdownPct: number; // hard equity drawdown circuit breaker
}

export interface ScalpFilterConfig {
  minVolumeRatio: number; // volume / SMA20(volume) minimum liquidity filter
  maxIntrabarRangePct: number; // candle range spread/volatility spike proxy cap
  minAtrPct: number; // avoid dead flat tape where TP cannot clear costs
  maxAtrPct: number; // freeze erratic spike regimes
  maxCostToGrossRatio: number; // reject if round-trip costs consume > X of gross TP target
  minRewardToRisk: number; // minimum net TP / net SL floor (never reckless tiny TP + huge SL)
  vwapWindow: number; // rolling VWAP lookback bars
  vwapZEntry: number; // minimum |z-score| deviation from VWAP for reversion
  allowShort: boolean;
}

export interface ScalpConfig {
  version: number;
  name: string;
  targetNetProfitPct: number; // desired NET return % after all fees/spread/slippage/funding
  stopLossRatio: number; // SL gross distance as multiple of gross TP distance (e.g. 0.9 - 1.15)
  maxHoldBars: number; // short holding cap (bars)
  enabledStyles: Record<ScalpStyle, boolean>;
  useAdaptiveTargets: boolean; // scale TP/SL within safe bounds using ATR
  costs: ScalpCostConfig;
  risk: ScalpRiskConfig;
  filters: ScalpFilterConfig;
}

export type ScalpCostModelLabel =
  | 'naive_maker_tp_rt'
  | 'naive_taker_rt'
  | 'realistic_maker_tp'
  | 'realistic_emergency_taker'
  | 'realistic_blended_rt';

export interface ScalpRoundTripCostBreakdown {
  executionMode: ScalpExecutionMode;
  side?: 'LONG' | 'SHORT';
  marketType?: MarketInstrumentType;
  costModelLabel?: ScalpCostModelLabel;
  units?: 'pct_of_notional';
  feeRoundTripPct: number;
  spreadPct: number;
  slippageRoundTripPct: number;
  fundingPct: number;
  totalCostPct: number;
  requiredGrossTpPct: number; // targetNetProfitPct + totalCostPct
  costToGrossRatio: number; // totalCostPct / requiredGrossTpPct
}

export interface RealisticMakerCostModel {
  side: 'LONG' | 'SHORT';
  marketType: MarketInstrumentType;
  costMultiplier: number;
  fundingPeriods: number;
  units: 'pct_of_notional';
  /** Optimistic resting maker entry + resting maker TP exit (0 spread, 0 slippage). */
  makerTpExit: {
    entryFeePct: number;
    exitFeePct: number;
    spreadPct: number;
    slippagePct: number;
    adverseSelectionBasePct: number;
    fundingPct: number;
    totalCostPct: number;
    totalCostExAdverseSelectionPct: number;
  };
  /** Unblended conditional emergency taker exit (SL / TIME_STOP / END_OF_DATA). */
  emergencyTakerExit: {
    entryFeePct: number;
    exitFeePct: number;
    halfSpreadPct: number;
    slippagePct: number;
    adverseSelectionPct: number;
    fundingPct: number;
    totalCostPct: number;
  };
  /** Probability-weighted expected round-trip cost: winProb * makerTpExit + lossProb * emergencyTakerExit. */
  blendedRoundTrip: {
    winProbUsed: number;
    lossProb: number;
    entryFeePct: number;
    exitFeeBlendedPct: number;
    spreadBlendedPct: number;
    slippageBlendedPct: number;
    fundingPct: number;
    expectedAdverseSelectionPct: number;
    totalExpectedCostPct: number;
  };
}

export interface ScalpSignalCandidate {
  style: ScalpStyle;
  side: 'LONG' | 'SHORT';
  confidence: number; // 0..1
  rationale: string;
  targetGrossPct: number;
  stopGrossPct: number;
  expectedNetPct: number;
  rewardToRiskNet: number;
}

export interface ScalpTradeRecord {
  id: string;
  symbol: string;
  interval: ScalpInterval;
  style: ScalpStyle;
  entryRegime: MarketRegime;
  side: 'LONG' | 'SHORT';
  executionMode: ScalpExecutionMode;
  executionModel?: ScalpExecutionModelLabel;
  marketType?: MarketInstrumentType;
  entryTime: number;
  exitTime: number;
  utcDay: string;
  entryRawPrice?: number;
  exitRawPrice?: number;
  entryPrice: number;
  exitPrice: number;
  quantity: number;
  notionalUsd: number;
  grossPnlUsd: number;
  entryFeeUsd?: number;
  exitFeeUsd?: number;
  feesUsd: number;
  spreadUsd: number;
  slippageUsd: number;
  fundingUsd: number;
  adverseSelectionUsd?: number;
  fundingSource?: 'historical' | 'estimated_fallback' | 'none';
  entryWasMaker?: boolean;
  exitWasMaker?: boolean;
  requestedNotionalUsd?: number;
  remainingNotionalUsd?: number;
  remainderCancelledReason?: string;
  netPnlUsd: number;
  returnPct: number;
  targetNetProfitPct: number;
  barsHeld: number;
  holdMinutes: number;
  exitReason: 'TAKE_PROFIT' | 'STOP_LOSS' | 'TIME_STOP' | 'SIGNAL_EXIT' | 'END_OF_DATA' | 'MANUAL' | 'RISK_LIMIT';
}

export interface ScalpStyleBreakdownRow {
  style: ScalpStyle;
  trades: number;
  winningTrades: number;
  winRatePct: number;
  netProfitUsd: number;
  avgNetReturnPct: number;
  avgHoldMinutes: number;
  profitFactor: number | null;
  expectancyUsd: number;
}

export interface ScalpRegimeBreakdownRow {
  regime: MarketRegime;
  trades: number;
  winningTrades: number;
  winRatePct: number;
  netProfitUsd: number;
  profitFactor: number | null;
}

export interface ScalpDailyPnlPoint {
  day: string;
  trades: number;
  netPnlUsd: number;
  grossPnlUsd: number;
  costsUsd: number;
  returnPct: number;
}

export interface ScalpRejectionStats {
  costGate: number;
  liquiditySpread: number;
  volatility: number;
  cooldown: number;
  frequencyCap: number;
  dailyProfitLock: number;
  dailyLossLimit: number;
  drawdownBreaker: number;
  noSignal: number;
  nonFiniteRejected?: number;
}

export interface ScalpRejectionReasonDetail {
  reason: string;
  count: number;
}

export interface ColdStartExpectancyDiagnostic {
  confidence: number;
  priorWinProb: number;
  priorPseudoObservations: number;
  sampleSizeForPrior: number;
  confAdjust: number;
  winProbUsed: number;
  maxReachableColdStartWinProb: number;
  targetGrossPct: number;
  stopGrossPct: number;
  expectedGrossProfitPct: number;
  expectedCostPct: number;
  /** Full auditable maker-TP / emergency-taker / probability-weighted cost components. */
  costModel: RealisticMakerCostModel;
  expectedNetPnlPct: number;
  minRequiredWinProb: number | null;
  minRequiredWinProbAtMaxAdaptiveTp: number | null;
  reachableUnderCurrentCandidate: boolean;
  reachableUnderCurrentConfig: boolean;
  blockingConstraint:
    | 'none'
    | 'non_finite'
    | 'low_confidence'
    | 'cost_to_gross_ratio_cap'
    | 'reward_to_risk_floor'
    | 'cold_start_prior_cap_below_breakeven'
    | 'tp_cannot_cover_costs';
  explanation: string;
}

export interface ScalpRejectionDiagnostics {
  evaluatedBars: number;
  /** Mutually exclusive short-circuit terminal outcomes (rejections + sizingTooSmall + ordersSubmitted). */
  exclusive: ExecutionRejectionStats & {
    nonFiniteRejected: number;
    sizingTooSmall: number;
    ordersSubmitted: number;
  };
  /** Sum of all exclusive counts; reconciles exactly with evaluatedBars. */
  exclusiveSum: number;
  /** Explicitly documents that overlapping counters are NOT mutually exclusive. */
  overlappingIsMutuallyExclusive: false;
  /** Independent gate evaluations without short-circuiting. Do NOT sum as mutually exclusive. */
  overlapping: {
    liquiditySpread: number;
    volatility: number;
    costGateLong: number;
    costGateShort: number;
    costGateBothSides: number;
    noSignalRaw: number;
    htfFilter: number;
    momentumExhaustion: number;
    falseBreakout: number;
    lowConfidence: number;
    costGateExpectancy: number;
    negativeExpectancy: number;
    nonFiniteRejected: number;
  };
  rawSignals: {
    total: number;
    long: number;
    short: number;
    byStyle: Record<ScalpStyle, number>;
  };
  candidatesByStage: {
    afterPreFilters: number;
    afterPreFiltersLong: number;
    afterPreFiltersShort: number;
    afterHtfFilter: number;
    afterHazardFilter: number;
    afterExpectancyGate: number;
    ordersSubmitted: number;
  };
  nonFiniteCount: number;
  rejectionDetails: ScalpRejectionReasonDetail[];
  coldStartDiagnostics: {
    evaluatedCount: number;
    unreachableCount: number;
    sampleDiagnostic: ColdStartExpectancyDiagnostic | null;
  };
}

export interface ScalpFrequencyMetrics {
  startingBalanceUsd: number;
  endingBalanceUsd: number;
  grossProfitUsd: number; // sum of winning trades' gross P&L (positive)
  netProfitUsd: number;
  netRoiPct: number;
  buyAndHoldReturnPct: number;
  totalTrades: number;
  winningTrades: number;
  losingTrades: number;
  winRatePct: number;
  profitFactor: number | null;
  expectancyUsd: number;
  netProfitPerTradeUsd: number;
  netProfitPerTradePct: number;
  avgTradesPerDay: number;
  activeDays: number;
  totalDays: number;
  medianHoldMinutes: number | null;
  avgHoldMinutes: number | null;
  dailyNetPnlAvgUsd: number;
  maxConsecutiveLosses: number;
  maxDailyDrawdownPct: number;
  maxDrawdownPct: number;
  maxDrawdownUsd: number;
  profitableDaysPct: number;
  sharpeRatio: number | null;
  totalFeesUsd: number;
  totalSpreadUsd: number;
  totalSlippageUsd: number;
  totalFundingUsd: number;
  totalAdverseSelectionUsd?: number;
  totalCostsUsd: number;
  costsAsPctOfGrossProfit: number | null;
  cashIdleBarsPct: number;
  rejections: ScalpRejectionStats;
  byStyle: ScalpStyleBreakdownRow[];
  byRegime: ScalpRegimeBreakdownRow[];
  dailyPnlSeries: ScalpDailyPnlPoint[];
}

export interface ScalpBacktestResult {
  id: string;
  symbol: string;
  interval: ScalpInterval;
  source: ExchangeSource;
  marketType?: MarketInstrumentType;
  executionModel?: ScalpExecutionModelLabel;
  fundingHistoryStatus?: ScalpFundingStatus;
  fundingHistoryNote?: string;
  candleCount: number;
  firstTime: number;
  lastTime: number;
  config: ScalpConfig;
  costBreakdown: ScalpRoundTripCostBreakdown;
  metrics: ScalpFrequencyMetrics;
  trades: ScalpTradeRecord[];
  equityCurve: Array<{ time: number; equityUsd: number; drawdownPct: number }>;
  rejectionDiagnostics?: {
    evaluatedBars: number;
    exclusive: ScalpRejectionStats & {
      nonFiniteRejected: number;
      sizingTooSmall: number;
      ordersSubmitted: number;
    };
    exclusiveSum: number;
    nonFiniteCount: number;
    rawSignals: {
      total: number;
      long: number;
      short: number;
      byStyle: Record<ScalpStyle, number>;
    };
    sideCosts: {
      long: ScalpRoundTripCostBreakdown;
      short: ScalpRoundTripCostBreakdown;
    };
  };
}

export interface ScalpGateCheck {
  label: string;
  passed: boolean;
  actual: string;
  required: string;
}

export interface ScalpComparisonReport {
  id: string;
  ranAt: string;
  symbol: string;
  interval: ScalpInterval;
  source: ExchangeSource;
  marketType?: MarketInstrumentType;
  executionModel?: ScalpExecutionModelLabel;
  fundingHistoryStatus?: ScalpFundingStatus;
  fundingHistoryNote?: string;
  candleCount: number;
  executionMode: ScalpExecutionMode;
  targetNetProfitPct: number;
  costBreakdown: ScalpRoundTripCostBreakdown;
  splitInfo: {
    trainBars: number;
    purgeEmbargoBars: number;
    validationBars: number;
    testBars: number;
  };
  full: ScalpFrequencyMetrics;
  train: ScalpFrequencyMetrics;
  validation: ScalpFrequencyMetrics;
  test: ScalpFrequencyMetrics;
  stress2x: ScalpFrequencyMetrics;
  adaptiveEnsembleFull: AdaptiveMetrics;
  adaptiveEnsembleTest: AdaptiveMetrics;
  gates: ScalpGateCheck[];
  verdict: ValidationVerdict;
  verdictReasons: string[];
  credibilityStatement: string;
  equityCurve: Array<{ time: number; equityUsd: number; drawdownPct: number }>;
  trades: ScalpTradeRecord[];
}

export interface ScalpTargetOptimizationRow {
  executionMode: ScalpExecutionMode;
  targetNetProfitPct: number;
  styleGroup: 'ensemble' | ScalpStyle;
  roundTripCostPct: number;
  requiredGrossTpPct: number;
  costToGrossRatio: number;
  fullRoiPct: number;
  fullTrades: number;
  avgTradesPerDay: number;
  medianHoldMinutes: number | null;
  winRatePct: number;
  profitFactor: number | null;
  expectancyUsd: number;
  maxDrawdownPct: number;
  profitableDaysPct: number;
  costsAsPctOfGrossProfit: number | null;
  testRoiPct: number;
  testTrades: number;
  testPf: number | null;
  stress2xRoiPct: number;
  stress2xPf: number | null;
  verdict: ValidationVerdict;
  score: number; // Strictly computed from TRAIN+VAL (never final TEST)
}

export interface ScalpOptimizationReport {
  id: string;
  ranAt: string;
  symbol: string;
  interval: ScalpInterval;
  source: ExchangeSource;
  candleCount: number;
  rows: ScalpTargetOptimizationRow[];
  bestByTrainVal: ScalpTargetOptimizationRow | null;
  summary: string;
}

export interface ScalpMatrixCell {
  symbol: string;
  interval: ScalpInterval;
  source: ExchangeSource;
  marketType?: MarketInstrumentType;
  executionModel?: ScalpExecutionModelLabel;
  fundingHistoryStatus?: ScalpFundingStatus;
  candleCount: number;
  executionMode: ScalpExecutionMode;
  targetNetProfitPct: number;
  fullRoiPct: number;
  testRoiPct: number;
  stress2xRoiPct: number;
  totalTrades: number;
  avgTradesPerDay: number;
  medianHoldMinutes: number | null;
  winRatePct: number;
  profitFactor: number | null;
  maxDrawdownPct: number;
  profitableDaysPct: number;
  costsAsPctOfGrossProfit: number | null;
  verdict: ValidationVerdict;
  verdictReasons: string[];
}

export interface ScalpMatrixReport {
  id: string;
  ranAt: string;
  symbols: string[];
  intervals: ScalpInterval[];
  executionMode: ScalpExecutionMode;
  targetNetProfitPct: number;
  cells: ScalpMatrixCell[];
  summary: string;
}

export interface ScalpPaperPosition {
  id: string;
  idempotencyKey: string;
  symbol: string;
  interval: ScalpInterval;
  style: ScalpStyle;
  entryRegime: MarketRegime;
  side: 'LONG' | 'SHORT';
  executionMode: ScalpExecutionMode;
  entryTime: number;
  entryPrice: number;
  currentPrice: number;
  quantity: number;
  notionalUsd: number;
  stopLossPrice: number;
  takeProfitPrice: number;
  targetNetProfitPct: number;
  entryFeeUsd: number;
  entrySpreadUsd: number;
  entrySlippageUsd: number;
  unrealizedPnlUsd: number;
  unrealizedPnlPct: number;
  adverseSelectionUsd?: number;
  entryWasMaker?: boolean;
  lastUpdated: number;
}

export interface ScalpPaperRuntime {
  autoEnabled: boolean;
  emergencyPaused: boolean;
  pauseReason: string | null;
  symbols: string[];
  interval: ScalpInterval;
  tickIntervalMs: number;
  lastTickAt: number | null;
  lastTickStatus: string;
  cyclesCompleted: number;
  consecutiveLosses: number;
  cooldownUntilMs: number | null;
  lastError: string | null;
  liveModeLocked: true;
}

export interface ScalpDecisionSnapshot {
  symbol: string;
  interval: ScalpInterval;
  timestamp: number;
  regime: MarketRegime;
  vwap: number | null;
  vwapZScore: number | null;
  atrPct: number;
  volumeRatio: number;
  rangePct: number;
  selectedStyle: ScalpStyle | null;
  signal: 'LONG' | 'SHORT' | 'FLAT';
  status: string;
  costBreakdown: ScalpRoundTripCostBreakdown;
}

export interface ScalpPaperEvent {
  id: string;
  timestamp: string;
  type: 'ORDER_OPENED' | 'ORDER_CLOSED' | 'FILTER_REJECT' | 'COOLDOWN' | 'PROFIT_LOCK' | 'CIRCUIT_BREAKER' | 'ERROR' | 'CONTROL';
  symbol?: string;
  message: string;
}

export interface ScalpPaperState {
  config: ScalpConfig;
  makerConfig: MakerSimConfig;
  configVersions: ScalpConfig[];
  runtime: ScalpPaperRuntime;
  metrics: ScalpFrequencyMetrics;
  makerStats: MakerExecutionStats;
  executionRejections: ExecutionRejectionStats;
  todayRealizedPnlUsd: number;
  todayTradesCount: number;
  dailyProfitLocked: boolean;
  pendingOrders: PendingMakerOrder[];
  positions: ScalpPaperPosition[];
  trades: ScalpTradeRecord[];
  latestDecisions: Record<string, ScalpDecisionSnapshot>;
  lastComparison: ScalpComparisonReport | null;
  lastOptimization: ScalpOptimizationReport | null;
  lastMatrix: ScalpMatrixReport | null;
  lastExecutionReport: ExecutionOptimizationReport | null;
  lastExecutionMatrix: ExecutionMatrixReport | null;
  events: ScalpPaperEvent[];
  liveModeLocked: true;
  updatedAt: string;
}

// ============================================================================
// REALISTIC MAKER EXECUTION OPTIMIZATION ENGINE TYPES
// ============================================================================

export interface MakerSimConfig {
  enabled: boolean;
  entryOffsetBps: number; // Limit offset inside/below signal price (e.g. 1.5 bps)
  queuePenetrationBps: number; // Required trade-through beyond limit to guarantee full fill
  minFillVolumeRatio: number; // Min bar volume/SMA20 to support queue clearing
  partialFillMinPct: number; // Min partial fill fraction when touched with modest penetration
  orderTtlBars: number; // Cancel resting entry order after N bars
  cancelDriftAtrMult: number; // Cancel if price runs away > X * ATR before fill
  allowOneReplace: boolean; // Allow at most 1 cancel-replace if setup stays valid
  adverseSelectionBaseBps: number; // Toxic-flow penalty on filled resting orders
  adverseSelectionSpikeBps: number; // Extra penalty when bar closes sharply against fill
  emergencyExitFeeBps: number; // Taker fee for SL / TIME_STOP / RISK_LIMIT exits
  emergencyExitSlippageBps: number; // Slippage on emergency taker exits
}

export interface MakerExecutionStats {
  ordersSubmitted: number;
  fullFills: number;
  partialFills: number;
  missedFills: number;
  expiredOrders: number;
  cancelledOrders: number;
  replacedOrders: number;
  partialRemaindersFilled?: number;
  partialRemaindersCancelled?: number;
  totalRemainderCancelledUsd?: number;
  fillRatePct: number;
  avgFillRatio: number;
  avgBarsToFill: number | null;
  makerTpExits: number;
  emergencyTakerExits: number;
  totalAdverseSelectionUsd: number;
}

export interface PendingMakerOrder {
  id: string;
  idempotencyKey: string;
  symbol: string;
  interval: ScalpInterval;
  style: ScalpStyle;
  entryRegime: MarketRegime;
  side: 'LONG' | 'SHORT';
  limitPrice: number;
  targetNotionalUsd: number;
  requestedNotionalUsd?: number;
  filledNotionalUsd: number;
  remainingNotionalUsd?: number;
  filledQty: number;
  partialFillCount?: number;
  remainderCancelledReason?: string;
  targetGrossPct: number;
  stopGrossPct: number;
  targetNetProfitPct: number;
  createdAtBarTime: number;
  createdAtMs: number;
  ageBars: number;
  replacements: number;
  signalAtr: number;
  confidence: number;
  expectedNetEdgePct: number;
}

export interface NetExpectancyEstimate {
  allowed: boolean;
  winProbUsed: number;
  sampleSizeForPrior: number;
  expectedGrossProfitPct: number;
  entryFeePct: number;
  exitFeeBlendedPct: number;
  spreadPct: number;
  slippageBlendedPct: number;
  fundingPct: number;
  expectedAdverseSelectionPct: number;
  totalExpectedCostPct: number;
  expectedNetPnlPct: number;
  costToGrossRatio: number;
  rewardToRiskNet: number;
  reason: string;
  costModel?: RealisticMakerCostModel;
  diagnostic?: ColdStartExpectancyDiagnostic;
}

export interface ExecutionRejectionStats {
  negativeExpectancy: number;
  costGate: number;
  htfFilter: number;
  momentumExhaustion: number;
  falseBreakout: number;
  liquiditySpread: number;
  volatility: number;
  cooldown: number;
  frequencyCap: number;
  dailyProfitLock: number;
  dailyLossLimit: number;
  drawdownBreaker: number;
  lowConfidence: number;
  noSignal: number;
}

export interface RealisticScalpTradeRecord extends ScalpTradeRecord {
  fillRatio: number;
  barsToFill: number;
  entryWasMaker: boolean;
  exitWasMaker: boolean;
  adverseSelectionUsd: number;
  expectedNetAtEntryPct: number;
}

export interface RealisticScalpMetrics extends ScalpFrequencyMetrics {
  executionStats: MakerExecutionStats;
  executionRejections: ExecutionRejectionStats;
  totalAdverseSelectionUsd: number;
  emergencyExitSharePct: number;
  rejectionDiagnostics?: ScalpRejectionDiagnostics;
}

export interface TargetSlOptRow {
  targetNetProfitPct: number;
  stopLossRatio: number;
  trainRoiPct: number;
  trainTrades: number;
  trainPf: number | null;
  trainExpectancyUsd: number;
  trainDdPct: number;
  trainFillRatePct: number;
  valRoiPct: number;
  valTrades: number;
  valPf: number | null;
  score: number; // Strictly TRAIN only for target/SL selection
}

export interface SpecialistAuditRow {
  style: ScalpStyle;
  trainTrades: number;
  trainRoiPct: number;
  trainPf: number | null;
  valTrades: number;
  valRoiPct: number;
  valPf: number | null;
  enabled: boolean;
  decisionReason: string;
}

export interface WalkForwardScalpFold {
  fold: number;
  trainBars: number;
  embargoBars: number;
  testBars: number;
  netRoiPct: number;
  trades: number;
  avgTradesPerDay: number;
  winRatePct: number;
  profitFactor: number | null;
  maxDrawdownPct: number;
  fillRatePct: number;
}

export interface ScalpBootstrapCi {
  iterations: number;
  meanTradeReturnPct: number;
  ci95LowPct: number;
  ci95HighPct: number;
  probPositiveExpectancyPct: number;
}

export interface ScalpCostSensitivityRow {
  multiplier: number;
  label: string;
  netRoiPct: number;
  netProfitUsd: number;
  expectancyUsd: number;
  profitFactor: number | null;
  maxDrawdownPct: number;
  trades: number;
  totalCostsUsd: number;
  costsPctGross: number | null;
}

export interface ScalpParamStabilityRow {
  label: string;
  roiPct: number;
  profitFactor: number | null;
  maxDdPct: number;
  trades: number;
}

export interface ScalpParamStability {
  perturbationsTested: number;
  profitableCount: number;
  stabilityPct: number;
  minRoiPct: number;
  maxRoiPct: number;
  medianRoiPct: number;
  samples: ScalpParamStabilityRow[];
}

export interface ScalpBenchmarkRow {
  name: string;
  netRoiPct: number;
  trades: number;
  avgTradesPerDay: number;
  winRatePct: number;
  profitFactor: number | null;
  expectancyUsd: number;
  maxDrawdownPct: number;
  totalCostsUsd: number;
}

export interface ExecutionOptimizationReport {
  id: string;
  ranAt: string;
  symbol: string;
  interval: ScalpInterval;
  source: ExchangeSource;
  marketType?: MarketInstrumentType;
  executionModel?: ScalpExecutionModelLabel;
  fundingHistoryStatus?: ScalpFundingStatus;
  fundingHistoryNote?: string;
  candleCount: number;
  selectedTargetNetPct: number;
  selectedStopLossRatio: number;
  makerConfig: MakerSimConfig;
  disabledSpecialists: Array<{ style: ScalpStyle; reason: string }>;
  specialistAudit: SpecialistAuditRow[];
  targetSlGrid: TargetSlOptRow[];
  splitInfo: {
    trainBars: number;
    purgeEmbargoBars: number;
    validationBars: number;
    testBars: number;
  };
  full: RealisticScalpMetrics;
  train: RealisticScalpMetrics;
  validation: RealisticScalpMetrics;
  test: RealisticScalpMetrics;
  walkForwardFolds: WalkForwardScalpFold[];
  walkForwardConsistencyPct: number;
  bootstrap: ScalpBootstrapCi | null;
  costSensitivity: ScalpCostSensitivityRow[];
  parameterStability: ScalpParamStability;
  benchmarksFull: ScalpBenchmarkRow[];
  benchmarksTest: ScalpBenchmarkRow[];
  gates: ScalpGateCheck[];
  verdict: ValidationVerdict;
  verdictReasons: string[];
  credibilityStatement: string;
}

export interface ExecutionMatrixCell {
  symbol: string;
  interval: ScalpInterval;
  source: ExchangeSource;
  marketType?: MarketInstrumentType;
  executionModel?: ScalpExecutionModelLabel;
  fundingHistoryStatus?: ScalpFundingStatus;
  fundingHistoryNote?: string;
  candleCount: number;
  selectedTargetNetPct: number;
  selectedStopLossRatio: number;
  fullRoiPct: number;
  testRoiPct: number;
  stress2xRoiPct: number;
  trades: number;
  testTrades: number;
  avgTradesPerDay: number;
  medianHoldMinutes: number | null;
  winRatePct: number;
  profitFactor: number | null;
  expectancyUsd: number;
  maxDrawdownPct: number;
  fillRatePct: number;
  costsPctGross: number | null;
  wfConsistencyPct: number;
  stabilityPct: number;
  verdict: ValidationVerdict;
  verdictReasons: string[];
}

export interface ExecutionMatrixReport {
  id: string;
  ranAt: string;
  symbols: string[];
  intervals: ScalpInterval[];
  cells: ExecutionMatrixCell[];
  eth5mAssessment: string;
  bnb5mAssessment: string;
  winningCell: ExecutionMatrixCell | null;
  summary: string;
}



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
}

export interface ScalpCostAttributionReport {
  units: 'pct_of_notional';
  winProbabilityUsed: number;
  fundingMethod: 'configured_rate_estimate' | 'none_spot';
  assumptions: string[];
  scenarios: ScalpCostScenario[];
}


export interface ScalpPaperCostLedgerGroup {
  executionModel: string;
  trades: number;
  notionalUsd: number;
  grossPnlUsd: number;
  feesUsd: number;
  recordedSpreadUsd: number;
  recordedSlippageUsd: number;
  estimatedFundingUsd: number;
  adverseSelectionUsd: number;
  derivedExitImpactUsd: number;
  netPnlUsd: number;
  reconstructedNetPnlUsd: number;
  reconciledTrades: number;
  unreconciledTrades: number;
}

export interface ScalpPaperCostLedgerReport extends ScalpPaperCostLedgerGroup {
  label: 'simulated_paper_records';
  fundingNote: string;
  sourceRecordLimit: number;
  missingRequiredFields: number;
  invalidNumericFields: number;
  missingFundingSource: number;
  fundingSourceCounts: Record<string, number>;
  groups: ScalpPaperCostLedgerGroup[];
}


export interface ScalpProfitabilityGroup {
  key: string;
  trades: number;
  wins: number;
  losses: number;
  winRatePct: number;
  winRateCi95LowPct: number;
  winRateCi95HighPct: number;
  expectancyUsd: number;
  expectancyCi95LowUsd: number | null;
  expectancyCi95HighUsd: number | null;
  bootstrapBlockLength: number;
  bootstrapIterations: number;
  profitFactor: number | null;
  netPnlUsd: number;
  maxDrawdownUsd: number;
  avgFeesUsd: number;
  avgSpreadUsd: number;
  avgSlippageUsd: number;
  avgFundingUsd: number;
  avgAdverseSelectionUsd: number;
  estimatedFundingTrades: number;
  missingFundingSourceTrades: number;
  status: 'positive_evidence' | 'negative_evidence' | 'inconclusive' | 'insufficient_sample';
}

export interface ScalpProfitabilityReport {
  label: 'simulated_paper_records';
  sourceRecordLimit: number;
  minTradesForEvidence: number;
  totalTrades: number;
  styles: Array<ScalpProfitabilityGroup & { style: ScalpStyle }>;
  regimes: Array<ScalpProfitabilityGroup & { regime: MarketRegime }>;
  executionModels: Array<ScalpProfitabilityGroup & { executionModel: string }>;
  note: string;
}
