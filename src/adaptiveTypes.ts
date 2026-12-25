import type { ExchangeSource, MarketInterval, MarketRegime } from './aiTypes.ts';

export type AdaptiveRegime = MarketRegime;

export type SpecialistId =
  | 'adx_ema_trend'
  | 'momentum_breakout'
  | 'range_mean_reversion'
  | 'volatility_adaptive'
  | 'ai_forecast';

export interface SpecialistMeta {
  id: SpecialistId;
  name: string;
  shortName: string;
  role: string;
  preferredRegimes: AdaptiveRegime[];
}

export const SPECIALIST_CATALOG: SpecialistMeta[] = [
  {
    id: 'adx_ema_trend',
    name: 'ADX-Gated Trend Following',
    shortName: 'Trend (ADX/EMA)',
    role: 'EMA structure + ADX strength + DI confirmation + ATR trailing stops',
    preferredRegimes: ['STRONG_UPTREND', 'STRONG_DOWNTREND'],
  },
  {
    id: 'momentum_breakout',
    name: 'Momentum Breakout',
    shortName: 'Breakout (Donchian)',
    role: 'Donchian breakout + volume confirmation + ATR expansion + HTF bias',
    preferredRegimes: ['STRONG_UPTREND', 'STRONG_DOWNTREND', 'LOW_VOLATILITY', 'TRANSITION'],
  },
  {
    id: 'range_mean_reversion',
    name: 'Range Mean Reversion',
    shortName: 'Mean Rev (BB/RSI)',
    role: 'Bollinger + RSI + mean-reversion z-score strictly inside range/low-vol regimes',
    preferredRegimes: ['SIDEWAYS', 'LOW_VOLATILITY'],
  },
  {
    id: 'volatility_adaptive',
    name: 'Volatility-Adaptive Strategy',
    shortName: 'Vol-Adaptive',
    role: 'ATR percentile scaling, defensive stops, and exposure reduction in extreme vol',
    preferredRegimes: ['HIGH_VOLATILITY', 'TRANSITION', 'LOW_VOLATILITY'],
  },
  {
    id: 'ai_forecast',
    name: 'AI Forecasting Model',
    shortName: 'ML Forecast (GBDT/LR)',
    role: 'Causal GBDT + regularized Logistic Regression ensemble with embargoed training',
    preferredRegimes: [
      'STRONG_UPTREND',
      'STRONG_DOWNTREND',
      'SIDEWAYS',
      'LOW_VOLATILITY',
      'TRANSITION',
    ],
  },
];

export interface RegimeFeatures {
  adx: number;
  plusDi: number;
  minusDi: number;
  emaSlopePct: number;
  emaSpreadPct: number;
  atrPct: number;
  atrPercentile: number;
  realizedVolPct: number;
  donchianPos: number;
  bbWidthPct: number;
  diSpread: number;
}

export interface RegimeDetectionSnapshot {
  regime: AdaptiveRegime;
  ruleRegime: AdaptiveRegime;
  hmmProbabilities: Record<Exclude<AdaptiveRegime, 'UNKNOWN'>, number>;
  confidence: number;
  features: RegimeFeatures;
  summary: string;
}

export interface ForecastModelMetrics {
  model: 'logistic_regression' | 'gbdt_stumps';
  trainSamples: number;
  evalSamples: number;
  accuracyPct: number;
  baselineUpRatePct: number;
  brierScore: number;
  logLoss: number;
  precisionUpPct: number;
  edgeVsNaivePct: number;
}

export interface ForecastPrediction {
  probUp: number;
  probDown: number;
  expectedMovePct: number;
  confidence: number;
  lrProbUp: number;
  gbdtProbUp: number;
  activeModel: 'logistic_regression' | 'gbdt_stumps' | 'blend';
  trainedBars: number;
  embargoBars: number;
  horizonBars: number;
  featureSummary: string;
}

export interface ForecastEvaluationReport {
  logisticRegression: ForecastModelMetrics;
  gbdt: ForecastModelMetrics;
  selectedModel: 'logistic_regression' | 'gbdt_stumps' | 'blend';
  topFeatures: Array<{ feature: string; importance: number }>;
  horizonBars: number;
  embargoBars: number;
  note: string;
}

export type SignalDirection = 'LONG' | 'SHORT' | 'FLAT';

export interface SpecialistSignal {
  specialistId: SpecialistId;
  signal: SignalDirection;
  active: boolean;
  confidence: number; // 0..1
  expectedMovePct: number;
  stopDistAtr: number;
  tpDistAtr: number;
  trailingStopAtr: number | null;
  sizeMultiplier: number; // 0..1.25 (never > 1.25)
  rationale: string;
  rejectionReason: string | null;
}

export interface CostGateEvaluation {
  allowed: boolean;
  takerFeeRoundTripPct: number;
  spreadPct: number;
  slippageRoundTripPct: number;
  estimatedFundingPct: number;
  totalEstimatedCostPct: number;
  expectedMovePct: number;
  expectedEdgeAfterCostsPct: number;
  rewardToRiskRatio: number;
  minRequiredEdgePct: number;
  reason: string;
}

export interface SpecialistScoreBreakdown {
  specialistId: SpecialistId;
  totalScore: number;
  regimeCompat: number;
  recentOosScore: number;
  signalConfidence: number;
  drawdownPenalty: number;
  stabilityScore: number;
  costEfficiency: number;
  weight: number;
  eligible: boolean;
  rejectionReason: string | null;
}

export interface EnsembleDecision {
  timestamp: number;
  symbol: string;
  interval: MarketInterval;
  regime: RegimeDetectionSnapshot;
  selectedSpecialist: SpecialistId | null;
  previousSpecialist: SpecialistId | null;
  switched: boolean;
  switchReason: string;
  finalSignal: SignalDirection;
  confidence: number;
  sizeMultiplier: number;
  stopDistAtr: number;
  tpDistAtr: number;
  trailingStopAtr: number | null;
  costGate: CostGateEvaluation;
  forecast: ForecastPrediction | null;
  specialists: SpecialistSignal[];
  scores: SpecialistScoreBreakdown[];
  explanation: string;
  blockedBy: string | null;
}

export interface AdaptiveCostConfig {
  takerBps: number;
  makerBps: number;
  slippageBps: number;
  spreadBps: number;
  fundingRate8hBps: number;
  minEdgeMultiple: number; // Expected move must exceed cost * this multiple
  expectedHoldBars: number;
}

export interface AdaptiveRiskConfig {
  riskPerTradePct: number;
  maxTotalExposurePct: number;
  maxPositionPct: number;
  maxConcurrentPositions: number;
  dailyLossLimitPct: number;
  maxDrawdownPct: number;
  maxCorrelationExposure: number; // e.g. 2 highly correlated positions max
  trailingStopEnabled: boolean;
  volatilityThrottleHighPct: number; // ATR percentile threshold to scale down
  volatilityFreezePct: number; // ATR% spike cap to block new entries
}

export interface AdaptiveSelectorConfig {
  minHoldBars: number;
  hysteresisMargin: number; // New specialist score must beat current by >= this
  minConfidence: number;
  lookbackTradesForWeight: number;
  disableNegativeSpecialistBelow: number; // Rolling net return % cutoff
}

export interface AdaptiveEnsembleConfig {
  version: number;
  name: string;
  createdAt: string;
  adxTrendThreshold: number;
  emaFastPeriod: number;
  emaSlowPeriod: number;
  donchianPeriod: number;
  volumeConfirmRatio: number;
  rsiOversold: number;
  rsiOverbought: number;
  bbPeriod: number;
  bbStdDev: number;
  atrPeriod: number;
  trendSlAtr: number;
  trendTpAtr: number;
  breakoutSlAtr: number;
  breakoutTpAtr: number;
  rangeSlAtr: number;
  rangeTpAtr: number;
  volSlAtr: number;
  volTpAtr: number;
  forecastMinProbEdge: number; // |probUp - 0.5| threshold
  forecastHorizonBars: number;
  forecastRetrainEveryBars: number;
  maxHoldBars: number;
  allowShort: boolean;
  weights: Record<SpecialistId, number>;
  regimeCompatBonus: Partial<Record<AdaptiveRegime, Partial<Record<SpecialistId, number>>>>;
  costs: AdaptiveCostConfig;
  risk: AdaptiveRiskConfig;
  selector: AdaptiveSelectorConfig;
}

export interface AdaptiveTradeRecord {
  id: string;
  symbol: string;
  interval: MarketInterval;
  specialistId: SpecialistId;
  entryRegime: AdaptiveRegime;
  side: 'LONG' | 'SHORT';
  entryTime: number;
  exitTime: number;
  entryBarIndex: number;
  exitBarIndex: number;
  entryPrice: number;
  exitPrice: number;
  quantity: number;
  notionalUsd: number;
  grossPnlUsd: number;
  feesUsd: number;
  spreadUsd: number;
  slippageUsd: number;
  fundingUsd: number;
  netPnlUsd: number;
  returnPct: number;
  barsHeld: number;
  holdHours: number;
  exitReason:
    | 'SIGNAL'
    | 'STOP_LOSS'
    | 'TAKE_PROFIT'
    | 'TRAILING_STOP'
    | 'MAX_HOLD'
    | 'END_OF_DATA'
    | 'RISK_LIMIT'
    | 'MANUAL';
  confidence: number;
  expectedEdgePct: number;
}

export interface SpecialistPerformanceRow {
  specialistId: SpecialistId;
  trades: number;
  winningTrades: number;
  winRatePct: number;
  netProfitUsd: number;
  avgReturnPct: number;
  profitFactor: number | null;
  maxDrawdownPct: number;
  expectancyUsd: number;
}

export interface RegimePerfRow {
  regime: AdaptiveRegime;
  trades: number;
  winningTrades: number;
  winRatePct: number;
  netProfitUsd: number;
  avgReturnPct: number;
  profitFactor: number | null;
}

export interface AdaptiveMetrics {
  startingBalanceUsd: number;
  endingBalanceUsd: number;
  netProfitUsd: number;
  netRoiPct: number;
  annualizedReturnPct: number | null;
  buyAndHoldReturnPct: number;
  profitFactor: number | null;
  sharpeRatio: number | null;
  sortinoRatio: number | null;
  calmarRatio: number | null;
  recoveryFactor: number | null;
  maxDrawdownPct: number;
  maxDrawdownUsd: number;
  winRatePct: number;
  expectancyUsd: number;
  avgWinUsd: number | null;
  avgLossUsd: number | null;
  totalTrades: number;
  avgHoldHours: number | null;
  totalFeesUsd: number;
  totalSpreadUsd: number;
  totalSlippageUsd: number;
  totalFundingUsd: number;
  totalCostsUsd: number;
  exposurePct: number;
  switchesCount: number;
  blockedByCostGate: number;
  blockedByRisk: number;
  bySpecialist: SpecialistPerformanceRow[];
  byRegime: RegimePerfRow[];
}

export interface BaselineComparisonRow {
  name: string;
  netRoiPct: number;
  buyAndHoldDeltaPct: number;
  totalTrades: number;
  winRatePct: number;
  profitFactor: number | null;
  maxDrawdownPct: number;
  sharpeRatio: number | null;
  totalCostsUsd: number;
}

export interface AdaptiveBacktestResult {
  id: string;
  symbol: string;
  interval: MarketInterval;
  source: ExchangeSource;
  candleCount: number;
  firstTime: number;
  lastTime: number;
  configVersion: number;
  metrics: AdaptiveMetrics;
  trades: AdaptiveTradeRecord[];
  equityCurve: Array<{ time: number; equityUsd: number; drawdownPct: number; benchmarkUsd: number }>;
  baselines: BaselineComparisonRow[];
  forecastReport: ForecastEvaluationReport;
  lastDecision: EnsembleDecision | null;
}

export interface AdaptiveWalkForwardFold {
  fold: number;
  trainBars: number;
  embargoBars: number;
  testBars: number;
  testRange: [number, number];
  netRoiPct: number;
  buyAndHoldPct: number;
  trades: number;
  winRatePct: number;
  profitFactor: number | null;
  maxDrawdownPct: number;
}

export interface BootstrapUncertainty {
  iterations: number;
  meanTradeReturnPct: number;
  ci95LowPct: number;
  ci95HighPct: number;
  probPositiveExpectancyPct: number;
  meanTotalRoiPct: number;
  roiCi95LowPct: number;
  roiCi95HighPct: number;
}

export interface CostSensitivityPoint {
  multiplier: number;
  label: string;
  netRoiPct: number;
  profitFactor: number | null;
  maxDrawdownPct: number;
  totalCostsUsd: number;
  totalTrades: number;
  blockedByCostGate: number;
}

export interface ParameterStabilityReport {
  perturbationsTested: number;
  profitableCount: number;
  stabilityPct: number;
  minRoiPct: number;
  maxRoiPct: number;
  medianRoiPct: number;
  samples: Array<{ label: string; roiPct: number; maxDdPct: number; trades: number }>;
}

export type ValidationVerdict = 'VALIDATED' | 'REJECTED' | 'INCONCLUSIVE';

export interface AdaptiveValidationReport {
  id: string;
  symbol: string;
  interval: MarketInterval;
  source: ExchangeSource;
  ranAt: string;
  candleCount: number;
  configsTested: number;
  multipleTestingWarning: string;
  splitInfo: {
    trainBars: number;
    purgeEmbargoBars: number;
    validationBars: number;
    testBars: number;
  };
  train: AdaptiveMetrics;
  validation: AdaptiveMetrics;
  test: AdaptiveMetrics;
  full: AdaptiveMetrics;
  baselinesTest: BaselineComparisonRow[];
  baselinesFull: BaselineComparisonRow[];
  walkForwardFolds: AdaptiveWalkForwardFold[];
  walkForwardConsistencyPct: number;
  bootstrap: BootstrapUncertainty | null;
  costSensitivity: CostSensitivityPoint[];
  parameterStability: ParameterStabilityReport;
  forecastReport: ForecastEvaluationReport;
  verdict: ValidationVerdict;
  verdictReasons: string[];
  credibilityStatement: string;
}

export interface MultiAssetCell {
  symbol: string;
  interval: MarketInterval;
  source: ExchangeSource;
  candleCount: number;
  fullRoiPct: number;
  buyAndHoldPct: number;
  valRoiPct: number;
  testRoiPct: number;
  testTrades: number;
  testProfitFactor: number | null;
  fullTrades: number;
  winRatePct: number;
  maxDrawdownPct: number;
  sharpeRatio: number | null;
  walkForwardConsistencyPct: number;
  verdict: ValidationVerdict;
  topSpecialist: SpecialistId | null;
  currentRegime: AdaptiveRegime;
  verdictReasons: string[];
}

export interface MultiAssetResearchReport {
  id: string;
  ranAt: string;
  symbols: string[];
  intervals: MarketInterval[];
  cells: MultiAssetCell[];
  equalWeightPortfolioRoiPct: number | null;
  equalWeightBuyAndHoldPct: number | null;
  correlationMatrix: Record<string, Record<string, number>>;
  highCorrelationWarnings: string[];
  winningCell: MultiAssetCell | null;
  summary: string;
}

export interface AdaptivePaperPosition {
  id: string;
  idempotencyKey: string;
  symbol: string;
  interval: MarketInterval;
  specialistId: SpecialistId;
  entryRegime: AdaptiveRegime;
  side: 'LONG' | 'SHORT';
  entryTime: number;
  entryPrice: number;
  currentPrice: number;
  quantity: number;
  notionalUsd: number;
  stopLossPrice: number;
  takeProfitPrice: number;
  trailingStopAtr: number | null;
  highWaterPrice: number;
  lowWaterPrice: number;
  entryFeeUsd: number;
  entrySpreadUsd: number;
  entrySlippageUsd: number;
  unrealizedPnlUsd: number;
  unrealizedPnlPct: number;
  confidence: number;
  expectedEdgePct: number;
  lastUpdated: number;
}

export interface AdaptationEvent {
  id: string;
  timestamp: string;
  configVersionFrom: number;
  configVersionTo: number;
  reason: string;
  changes: Array<{ field: string; before: number; after: number }>;
  triggerSpecialist?: SpecialistId;
  completedTradesObserved: number;
}

export interface AdaptiveEngineEvent {
  id: string;
  timestamp: string;
  type:
    | 'ORDER_OPENED'
    | 'ORDER_CLOSED'
    | 'SWITCH'
    | 'COST_REJECT'
    | 'RISK_BLOCK'
    | 'CIRCUIT_BREAKER'
    | 'ADAPTATION'
    | 'ROLLBACK'
    | 'ERROR'
    | 'PAUSE'
    | 'RESUME';
  symbol?: string;
  message: string;
}

export interface AdaptivePaperRuntime {
  autoEnabled: boolean;
  emergencyPaused: boolean;
  pauseReason: string | null;
  symbols: string[];
  primaryInterval: MarketInterval;
  tickIntervalMs: number;
  lastTickAt: number | null;
  lastTickStatus: string;
  cyclesCompleted: number;
  lastError: string | null;
  liveModeLocked: true;
}

export interface AdaptivePaperSummary {
  startingCapitalUsd: number;
  cashBalanceUsd: number;
  openNotionalUsd: number;
  exposurePct: number;
  unrealizedPnlUsd: number;
  realizedPnlUsd: number;
  totalEquityUsd: number;
  totalReturnPct: number;
  todayRealizedPnlUsd: number;
  peakEquityUsd: number;
  currentDrawdownPct: number;
  totalFeesUsd: number;
  totalSpreadUsd: number;
  totalSlippageUsd: number;
  totalFundingUsd: number;
  openPositionsCount: number;
  closedTradesCount: number;
  winRatePct: number;
  profitFactor: number | null;
  bySpecialist: SpecialistPerformanceRow[];
  byRegime: RegimePerfRow[];
}

export interface AdaptiveDiscoveryCandidate {
  id: string;
  paramHash: string;
  label: string;
  params: Record<string, number | boolean>;
  trainRoiPct: number;
  valRoiPct: number;
  valTrades: number;
  valDdPct: number;
  valPf: number | null;
  selectionScore: number; // Strictly computed from TRAIN + VAL (never TEST)
  testRoiPct: number; // Reported honestly post-selection
  testTrades: number;
  testPf: number | null;
  testDdPct: number;
  verdict: ValidationVerdict;
  rejectionReasons: string[];
  config: AdaptiveEnsembleConfig;
}

export interface AdaptiveDiscoveryJob {
  id: string;
  dedupKey: string;
  status: 'QUEUED' | 'RUNNING' | 'PAUSED' | 'COMPLETED' | 'CANCELLED' | 'FAILED';
  symbol: string;
  interval: MarketInterval;
  limit: number;
  maxCombinations: number;
  totalCombinations: number;
  testedCount: number;
  remainingCount: number;
  passedCount: number;
  inconclusiveCount: number;
  failedCount: number;
  progressPct: number;
  elapsedMs: number;
  etaMs: number | null;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
  error: string | null;
  completedHashes: string[];
  topCandidates: AdaptiveDiscoveryCandidate[];
  bestCandidate: AdaptiveDiscoveryCandidate | null;
}

export interface AdaptiveAiState {
  activeConfig: AdaptiveEnsembleConfig;
  configVersions: AdaptiveEnsembleConfig[];
  runtime: AdaptivePaperRuntime;
  summary: AdaptivePaperSummary;
  positions: AdaptivePaperPosition[];
  trades: AdaptiveTradeRecord[];
  latestDecisions: Record<string, EnsembleDecision>;
  lastBacktest: AdaptiveBacktestResult | null;
  lastValidation: AdaptiveValidationReport | null;
  lastMultiAssetReport: MultiAssetResearchReport | null;
  adaptationEvents: AdaptationEvent[];
  events: AdaptiveEngineEvent[];
  discoveryJobs: Array<Omit<AdaptiveDiscoveryJob, 'completedHashes'>>;
  totalConfigsTestedAllTime: number;
  liveModeLocked: true;
  updatedAt: string;
}
