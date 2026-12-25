export type MarketInterval = '1m' | '3m' | '5m' | '15m' | '1h' | '4h' | '1d';

export type ExchangeSource = 'binance' | 'binance_us' | 'okx' | 'bybit' | 'coinbase' | 'kraken';

export type MarketInstrumentType = 'spot' | 'usd_m_perpetual';

export type StrategyDirection = 'LONG' | 'SHORT' | 'BOTH';

export type StrategyStatus =
  | 'DRAFT'
  | 'TESTING'
  | 'VALIDATED'
  | 'PAPER TRADING'
  | 'PAUSED'
  | 'REJECTED';

export type IndicatorName =
  | 'price'
  | 'open'
  | 'high'
  | 'low'
  | 'volume'
  | 'sma'
  | 'ema'
  | 'rsi'
  | 'macd'
  | 'macd_signal'
  | 'macd_hist'
  | 'atr'
  | 'adx'
  | 'plus_di'
  | 'minus_di'
  | 'supertrend'
  | 'supertrend_dir'
  | 'bb_upper'
  | 'bb_middle'
  | 'bb_lower'
  | 'bb_pct_b'
  | 'volume_sma'
  | 'volume_ratio';

export type RuleOperator =
  | 'gt'
  | 'gte'
  | 'lt'
  | 'lte'
  | 'crosses_above'
  | 'crosses_below'
  | 'eq';

export interface IndicatorOperand {
  kind: 'indicator';
  indicator: IndicatorName;
  period?: number;
  fastPeriod?: number;
  slowPeriod?: number;
  signalPeriod?: number;
  multiplier?: number;
  stdDev?: number;
}

export interface ConstantOperand {
  kind: 'constant';
  value: number;
}

export type RuleOperand = IndicatorOperand | ConstantOperand;

export interface RuleCondition {
  left: RuleOperand;
  operator: RuleOperator;
  right: RuleOperand;
}

export interface RuleGroup {
  logic: 'AND' | 'OR';
  conditions: RuleCondition[];
}

export interface RiskRules {
  stopLossType: 'percent' | 'atr';
  stopLossValue: number;
  takeProfitType: 'percent' | 'atr';
  takeProfitValue: number;
  riskPerTradePct: number;
  maxPositionPct: number;
  trailingStopPct?: number;
  maxHoldBars?: number;
}

export interface StrategyConfig {
  name: string;
  description: string;
  symbol: string;
  timeframe: MarketInterval;
  direction: StrategyDirection;
  marketType: 'spot' | 'perp';
  trendFilter?: {
    enabled: boolean;
    timeframe: MarketInterval;
    emaPeriod: number;
    requireAboveForLong: boolean;
    requireBelowForShort: boolean;
  };
  entryLong?: RuleGroup;
  exitLong?: RuleGroup;
  entryShort?: RuleGroup;
  exitShort?: RuleGroup;
  risk: RiskRules;
  fees: {
    makerBps: number;
    takerBps: number;
    slippageBps: number;
    spreadBps?: number;
    fundingRate8hBps: number;
  };
}

export interface StrategyExplanation {
  entryRationale: string;
  exitRationale: string;
  marketRegime: string;
  majorRisks: string[];
  weaknesses: string[];
  aiSummary?: string;
}

export interface StrategyVersionSnapshot {
  version: number;
  createdAt: string;
  note: string;
  config: StrategyConfig;
}

export interface StrategyRecord {
  id: string;
  version: number;
  status: StrategyStatus;
  source: 'ai-generated' | 'optimized' | 'manual' | 'template';
  config: StrategyConfig;
  explanation: StrategyExplanation;
  createdAt: string;
  updatedAt: string;
  originalPrompt?: string;
  parentStrategyId?: string;
  lastBacktestId?: string;
  lastBacktestSummary?: BacktestSummaryMetrics;
  lastOptimizationId?: string;
  versions: StrategyVersionSnapshot[];
}

export interface OhlcvCandle {
  openTime: number;
  closeTime: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  closed: boolean;
}

export interface DataValidationReport {
  totalCandles: number;
  closedCandles: number;
  gapCount: number;
  missingIntervals: number;
  duplicateCount: number;
  invalidCandleCount: number;
  firstTimestamp: number | null;
  lastTimestamp: number | null;
  ageMs: number;
  isStale: boolean;
  expectedIntervalMs: number;
  warnings: string[];
}

export interface MarketKlinesResponse {
  symbol: string;
  interval: MarketInterval;
  source: ExchangeSource;
  marketType?: MarketInstrumentType;
  fetchedAt: number;
  cached: boolean;
  candles: OhlcvCandle[];
  validation: DataValidationReport;
  lastPrice: number;
  changePct: number;
}

export interface MarketTicker {
  symbol: string;
  source: ExchangeSource;
  marketType?: MarketInstrumentType;
  price: number;
  change24hPct: number;
  high24h: number;
  low24h: number;
  volume24h: number;
  fetchedAt: number;
}

export interface IndicatorPoint {
  time: number;
  close: number;
  open: number;
  high: number;
  low: number;
  volume: number;
  sma20: number | null;
  ema20: number | null;
  ema50: number | null;
  ema200: number | null;
  rsi14: number | null;
  macd: number | null;
  macdSignal: number | null;
  macdHist: number | null;
  atr14: number | null;
  adx14: number | null;
  plusDi14: number | null;
  minusDi14: number | null;
  supertrend: number | null;
  supertrendDir: number | null;
  bbUpper: number | null;
  bbMiddle: number | null;
  bbLower: number | null;
  bbPctB: number | null;
  volumeSma20: number | null;
  volumeRatio: number | null;
}

export type MarketRegime =
  | 'STRONG_UPTREND'
  | 'STRONG_DOWNTREND'
  | 'SIDEWAYS'
  | 'HIGH_VOLATILITY'
  | 'LOW_VOLATILITY'
  | 'TRANSITION'
  | 'UNKNOWN';

export interface RegimePerformanceBreakdown {
  regime: MarketRegime;
  trades: number;
  winningTrades: number;
  winRatePct: number;
  netProfitUsd: number;
  avgReturnPct: number;
  profitFactor: number | null;
}

export interface IndicatorSnapshot {
  symbol: string;
  interval: MarketInterval;
  source: ExchangeSource;
  fetchedAt: number;
  latest: IndicatorPoint | null;
  series: IndicatorPoint[];
  validation: DataValidationReport;
  regime: MarketRegime;
  summary: string;
}

export interface BacktestConfig {
  strategyId?: string;
  strategyName?: string;
  config: StrategyConfig;
  startingBalanceUsd: number;
  limit: number;
  useMakerFees?: boolean;
  includeFunding?: boolean;
}

export interface BacktestTrade {
  id: string;
  side: 'LONG' | 'SHORT';
  entryTime: number;
  exitTime: number;
  entryPrice: number;
  exitPrice: number;
  quantity: number;
  notionalUsd: number;
  grossPnlUsd: number;
  feesUsd: number;
  slippageUsd: number;
  fundingUsd: number;
  netPnlUsd: number;
  returnPct: number;
  exitReason: 'SIGNAL' | 'STOP_LOSS' | 'TAKE_PROFIT' | 'TRAILING_STOP' | 'MAX_HOLD' | 'END_OF_DATA';
  barsHeld: number;
  maePct: number;
  mfePct: number;
  spreadUsd?: number;
  entryRegime?: MarketRegime;
}

export interface EquityPoint {
  time: number;
  equityUsd: number;
  drawdownPct: number;
  benchmarkEquityUsd: number;
}

export interface BacktestSummaryMetrics {
  startingBalanceUsd: number;
  endingBalanceUsd: number;
  grossProfitUsd: number;
  netProfitUsd: number;
  returnPct: number;
  buyAndHoldReturnPct: number;
  totalTrades: number;
  winningTrades: number;
  losingTrades: number;
  winRatePct: number;
  profitFactor: number | null;
  maxDrawdownPct: number;
  maxDrawdownUsd: number;
  avgWinUsd: number | null;
  avgLossUsd: number | null;
  expectancyUsd: number | null;
  sharpeRatio: number | null;
  sortinoRatio: number | null;
  recoveryFactor?: number | null;
  avgDurationBars: number | null;
  avgHoldingHours?: number | null;
  exposurePct: number;
  totalFeesUsd: number;
  totalSlippageUsd: number;
  totalSpreadUsd?: number;
  totalFundingUsd: number;
  totalCostsUsd: number;
  isNetProfitable?: boolean;
  riskScore?: number;
  regimeBreakdown?: RegimePerformanceBreakdown[];
  smallSampleWarning: boolean;
  warnings: string[];
}

export interface BacktestResult {
  id: string;
  strategyId?: string;
  strategyName: string;
  symbol: string;
  interval: MarketInterval;
  source: ExchangeSource;
  ranAt: string;
  candleCount: number;
  firstCandleTime: number;
  lastCandleTime: number;
  metrics: BacktestSummaryMetrics;
  equityCurve: EquityPoint[];
  trades: BacktestTrade[];
  validation: DataValidationReport;
  configSnapshot: StrategyConfig;
}

export interface OptimizationCandidateResult {
  label: string;
  params: Record<string, number>;
  trainMetrics: BacktestSummaryMetrics;
  validationMetrics: BacktestSummaryMetrics;
  testMetrics: BacktestSummaryMetrics;
  overfittingScore: number;
  overfittingFlag: 'LOW' | 'MODERATE' | 'HIGH';
  regimeStabilityScore?: number;
  recoveryFactor?: number | null;
  riskScore?: number;
  passed: boolean;
  rejectionReasons: string[];
  score: number;
  config: StrategyConfig;
}

export interface WalkForwardFold {
  fold: number;
  trainRange: [number, number];
  testRange: [number, number];
  trainReturnPct: number;
  testReturnPct: number;
  testTrades: number;
  testWinRatePct: number;
  testDrawdownPct: number;
}

export interface OptimizationReport {
  id: string;
  strategyId?: string;
  strategyName: string;
  symbol: string;
  interval: MarketInterval;
  source: ExchangeSource;
  ranAt: string;
  candleCount: number;
  splitInfo: {
    trainBars: number;
    validationBars: number;
    testBars: number;
    trainPct: number;
    validationPct: number;
    testPct: number;
  };
  baseline: {
    train: BacktestSummaryMetrics;
    validation: BacktestSummaryMetrics;
    test: BacktestSummaryMetrics;
  };
  losingTradeAnalysis: {
    totalLosses: number;
    stopLossExits: number;
    signalExits: number;
    avgLossUsd: number;
    avgBarsHeldLoss: number;
    dominantLossMode: string;
  };
  candidatesTested: number;
  candidatesPassed: number;
  bestCandidate: OptimizationCandidateResult | null;
  topCandidates: OptimizationCandidateResult[];
  walkForwardFolds: WalkForwardFold[];
  walkForwardStability?: number;
  riskScore?: number;
  status: 'IMPROVED' | 'NO_IMPROVEMENT' | 'REJECTED_OVERFIT' | 'INSUFFICIENT_DATA';
  overfittingWarning: string | null;
  aiAnalysis?: string;
  warnings: string[];
}

export type SearchJobStatus =
  | 'QUEUED'
  | 'RUNNING'
  | 'PAUSED'
  | 'COMPLETED'
  | 'CANCELLED'
  | 'FAILED';

export type StrategyFamily =
  | 'ema_cross'
  | 'rsi_reversion'
  | 'macd_trend'
  | 'bb_reversion'
  | 'supertrend'
  | 'adx_ema_trend'
  | 'multi_indicator';

export interface SearchJobConfig {
  symbol: string;
  interval: MarketInterval;
  limit: number;
  startingBalanceUsd: number;
  families: StrategyFamily[];
  maxCombinations: number;
  concurrency: number;
  includeShort: boolean;
}

export interface SearchCandidateResult {
  strategyId: string;
  paramHash: string;
  family: StrategyFamily;
  label: string;
  params: Record<string, number | string | boolean>;
  fullMetrics: BacktestSummaryMetrics;
  trainMetrics: BacktestSummaryMetrics;
  validationMetrics: BacktestSummaryMetrics;
  testMetrics: BacktestSummaryMetrics;
  walkForwardConsistency: number;
  regimeStabilityScore: number;
  recoveryFactor: number | null;
  riskScore: number;
  score: number;
  overfittingScore: number;
  passed: boolean;
  rejectionReasons: string[];
  config: StrategyConfig;
}

export interface SearchJobRecord {
  id: string;
  dedupKey: string;
  status: SearchJobStatus;
  config: SearchJobConfig;
  source: ExchangeSource | null;
  candleCount: number;
  createdAt: string;
  startedAt: string | null;
  updatedAt: string;
  completedAt: string | null;
  totalCombinations: number;
  testedCount: number;
  remainingCount: number;
  passedCount: number;
  failedCount: number;
  progressPct: number;
  elapsedMs: number;
  accumulatedRunMs: number;
  etaMs: number | null;
  error: string | null;
  warnings: string[];
  completedHashes: string[];
  errors: Array<{ paramHash: string; label: string; error: string }>;
  topResults: SearchCandidateResult[];
  worstResults: SearchCandidateResult[];
}

export type SearchJobSummary = Omit<SearchJobRecord, 'completedHashes'>;

export interface AiPaperPosition {
  id: string;
  strategyId: string;
  strategyName: string;
  symbol: string;
  interval: MarketInterval;
  side: 'LONG' | 'SHORT';
  marketType: 'spot' | 'perp';
  status: 'OPEN';
  entryTime: number;
  entryPrice: number;
  currentPrice: number;
  quantity: number;
  notionalUsd: number;
  stopLossPrice: number | null;
  takeProfitPrice: number | null;
  unrealizedPnlUsd: number;
  unrealizedPnlPct: number;
  entryFeeUsd: number;
  entrySlippageUsd: number;
  source: 'auto' | 'manual';
  lastUpdated: number;
}

export interface AiPaperTrade {
  id: string;
  positionId: string;
  strategyId: string;
  strategyName: string;
  symbol: string;
  interval: MarketInterval;
  side: 'LONG' | 'SHORT';
  marketType: 'spot' | 'perp';
  source: 'auto' | 'manual';
  entryTime: number;
  exitTime: number;
  entryPrice: number;
  exitPrice: number;
  quantity: number;
  notionalUsd: number;
  grossPnlUsd: number;
  feesUsd: number;
  slippageUsd: number;
  netPnlUsd: number;
  returnPct: number;
  exitReason: 'SIGNAL' | 'STOP_LOSS' | 'TAKE_PROFIT' | 'MANUAL' | 'RISK_LIMIT';
  simulated: true;
}

export interface PortfolioRiskConfig {
  aiStartingCapitalUsd: number;
  aiAllocationUsd: number;
  aiMaxRiskPerTradePct: number;
  aiMaxPositionSizeUsd: number;
  aiMaxDailyLossUsd: number;
  aiMaxSimultaneousTrades: number;
  aiMaxDrawdownPct: number;
  aiPaused: boolean;
  aiPauseReason: string | null;
  arbAllocationUsd: number;
  arbMaxDailyLossWeth: number;
  arbMaxDrawdownPct: number;
  arbPaused: boolean;
  arbPauseReason: string | null;
}

export interface AiEngineRuntime {
  autoEnabled: boolean;
  lastTickAt: number | null;
  lastTickStatus: string;
  cyclesCompleted: number;
  lastError: string | null;
  liveModeLocked: true;
}

export interface AiAssistantMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  createdAt: string;
  groundingNotes?: string[];
  error?: boolean;
}

export interface AiPortfolioSummary {
  startingCapitalUsd: number;
  cashBalanceUsd: number;
  openNotionalUsd: number;
  unrealizedPnlUsd: number;
  realizedPnlUsd: number;
  totalEquityUsd: number;
  totalReturnPct: number;
  todayRealizedPnlUsd: number;
  peakEquityUsd: number;
  currentDrawdownPct: number;
  totalFeesUsd: number;
  totalSlippageUsd: number;
  openPositionsCount: number;
  closedTradesCount: number;
  winRatePct: number;
}

export interface AiPlatformState {
  symbols: string[];
  strategies: StrategyRecord[];
  backtests: BacktestResult[];
  optimizations: OptimizationReport[];
  positions: AiPaperPosition[];
  trades: AiPaperTrade[];
  risk: PortfolioRiskConfig;
  engine: AiEngineRuntime;
  assistantHistory: AiAssistantMessage[];
  summary: AiPortfolioSummary;
  geminiConfigured: boolean;
  liveModeLocked: true;
  updatedAt: string;
}
