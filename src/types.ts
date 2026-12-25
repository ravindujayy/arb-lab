export type TabId =
  | 'overview'
  | 'adaptive-ai'
  | 'ai-trading'
  | 'arbitrage'
  | 'strategy-lab'
  | 'backtesting'
  | 'paper-trading'
  | 'portfolio-risk'
  | 'trade-history'
  | 'settings';

export interface ArbSettings {
  rpcUrl: string;
  wsUrl: string;
  useServerProxy: boolean;
  tradeSizesText: string;
  feeTiersText: string;
  gasUnits: number;
  flashLoanFeePct: number;
  slippageBufferPct: number;
  uncertaintyBufferWeth: number;
  minNetProfitWeth: number;
}

export type RpcHealthStatus =
  | 'healthy'
  | 'auth_error'
  | 'rate_limited'
  | 'network_error'
  | 'invalid_response'
  | 'config_error'
  | 'chain_mismatch';

export interface RpcPoolCheckResult {
  ok: boolean;
  address: string;
  feeTier: number;
  verifiedTokens: boolean;
  spotPriceUsdc: number | null;
  error: string | null;
}

export interface RpcSecretDiagnostics {
  configured: boolean;
  validUrl: boolean;
  protocol: string | null;
  hostname: string | null;
  isAlchemyArbMainnet: boolean;
  isAlchemyWrongNetwork: boolean;
  hasV2Path: boolean;
  hasLeadingOrTrailingSpace: boolean;
  hadSurroundingQuotes: boolean;
  hasInternalWhitespace: boolean;
  hasPercentEncoding: boolean;
  hasNonAsciiChars: boolean;
  hasQueryOrHash: boolean;
  looksLikeBareKey: boolean;
  looksLikePlaceholder: boolean;
  keyFormatIssue: string | null;
}

export interface RpcEndpointCheck {
  ok: boolean;
  source: 'server-secret' | 'custom-https' | 'public-default' | 'direct-https' | 'websocket';
  healthStatus?: RpcHealthStatus;
  chainId: number | null;
  blockNumber: number | null;
  poolCheck?: RpcPoolCheckResult | null;
  upstreamHint?: string | null;
  secretDiagnostics?: RpcSecretDiagnostics | null;
  latencyMs: number;
  error: string | null;
}

export interface RpcTestResult {
  http: RpcEndpointCheck;
  ws: RpcEndpointCheck | null;
  testedAt: number;
}

export interface ParsedRouteConfig {
  tradeSizes: number[];
  feeTiers: number[];
}

export type ConnectionMode = 'idle' | 'ws' | 'polling' | 'error';

export interface VerifiedPoolInfo {
  feeTier: number;
  address: string;
  verified: boolean;
  token0: string;
  token1: string;
  error?: string;
}

export interface PoolSnapshot {
  feeTier: number;
  address: string;
  verified: boolean;
  spotPriceUsdc: number | null;
  tick: number | null;
  liquidity: string | null;
  wethBalance: number | null;
  usdcBalance: number | null;
  error?: string;
}

export type OpportunityStatus =
  | 'PROFITABLE (ESTIMATED)'
  | 'NOT PROFITABLE'
  | 'INSUFFICIENT DATA'
  | 'RPC ERROR';

export type ConfidenceLevel = 'High' | 'Medium' | 'Low' | 'Unavailable';

export type DexProtocolType = 'uniswap-v3' | 'algebra-v3' | 'v2';

export interface VerifiedDexPool {
  id: string;
  chainId: number;
  dex: string;
  protocolType: DexProtocolType;
  poolLabel: string;
  factoryAddress: string;
  poolAddress: string;
  quoterAddress: string | null;
  feeLabel: string;
  feeBpsRaw: number | null;
  token0: string;
  token1: string;
  token0Decimals: number | null;
  token1Decimals: number | null;
  token0IsWeth: boolean;
  liquidity: string | null;
  wethBalance: number | null;
  usdcBalance: number | null;
  spotPriceUsdc: number | null;
  quoteWethToUsdcOk: boolean;
  quoteUsdcToWethOk: boolean;
  quoteSampleUsdcOut: number | null;
  quoteSampleWethOut: number | null;
  quoteStatus: 'verified' | 'partial' | 'failed' | 'no-quoter';
  quoteError: string | null;
  included: boolean;
  exclusionReason: string | null;
  blockNumber: number;
  checkedAt: number;
}

export interface BlockConsistencyInfo {
  l2BlockNumber: number;
  l2BlockLeg2?: number | null;
  ethBlockNumber: number | null;
  l1BlockNumber: number | null;
  blockTimestamp: number;
  blockDiff: number | null;
  consistent: boolean;
  note: string;
}

export interface QuoteRow {
  id: string;
  timestamp: number;
  blockNumber: number;
  blockTimestamp: number;
  l1BlockNumber?: number | null;
  blockConsistent?: boolean;
  sizeWeth: number;
  // Flash loan executes sellPool (tierA / sellDex: WETH->USDC) then buyPool (tierB / buyDex: USDC->WETH)
  tierA: number;
  tierB: number;
  buyPoolFee: number;
  sellPoolFee: number;
  sellDex?: string;
  buyDex?: string;
  sellPoolLabel?: string;
  buyPoolLabel?: string;
  sellPoolAddress?: string;
  buyPoolAddress?: string;
  isCrossDex?: boolean;
  directionLabel: string;
  usdcOut: number | null;
  wethOut: number | null;
  refEthPriceUsdc: number | null;
  buyPriceUsdc: number | null;
  sellPriceUsdc: number | null;
  // Gross profit after DEX swap fees (exact quoted output minus input)
  grossWeth: number | null;
  grossUsdc: number | null;
  // Spread before DEX swap fees (for transparent breakdown)
  spreadBeforeUniFeesUsdc: number | null;
  // DEX trading fees (estimated notional; already baked into quoted output)
  uniTradingFeesUsdc: number | null;
  // Balancer flash-loan fee (null if unknown from chain)
  flashLoanFeePct: number | null;
  flashLoanFeeSource: 'on-chain' | 'override' | 'unknown';
  flashLoanFeeWeth: number | null;
  flashLoanFeeUsdc: number | null;
  // Gas cost (null if gasPrice unavailable)
  gasPriceGwei: number | null;
  gasCostWeth: number | null;
  gasCostUsdc: number | null;
  // Slippage estimate
  slippageBufferWeth: number;
  slippageBufferUsdc: number | null;
  // Totals
  buffersTotalWeth: number | null;
  totalEstimatedCostsUsdc: number | null;
  // Net profit
  netWeth: number | null;
  netUsdc: number | null;
  netProfitPct: number | null;
  // Price impact / ticks crossed / gas estimate metadata
  ticksCrossedLeg1: number | null;
  ticksCrossedLeg2: number | null;
  quoterGasLeg1?: number | null;
  quoterGasLeg2?: number | null;
  gasUnitsUsed?: number;
  gasSource?: 'shadow-measured' | 'quoter-measured' | 'mixed' | 'configured-estimate';
  priceImpactPctLeg1?: number | null;
  priceImpactPctLeg2?: number | null;
  scanLatencyMs: number;
  quoteAgeMs: number;
  confidence: ConfidenceLevel;
  confidenceNote: string;
  status: OpportunityStatus;
  reason?: string;
  trigger: string;
}

export interface ScanSample {
  timestamp: number;
  blockNumber: number;
  l1BlockNumber?: number | null;
  blockConsistency?: BlockConsistencyInfo;
  scanLatencyMs: number;
  quoteAgeMs: number;
  gasPriceGwei: number | null;
  gasCostWeth: number | null;
  refEthPriceUsdc: number | null;
  balancerFeePct: number | null;
  hadOpportunity: boolean;
  bestNetWeth: number | null;
  bestNetUsdc: number | null;
  worstNetUsdc?: number | null;
  avgNetUsdc?: number | null;
  profitableCount?: number;
  unprofitableCount?: number;
  insufficientCount?: number;
  optimalSizeWeth: number | null;
  poolSnapshots: PoolSnapshot[];
  discoveredPools?: VerifiedDexPool[];
  rows: QuoteRow[];
  trigger: string;
}

export type TerminalOpportunityStatus =
  | 'WAITING FOR OPPORTUNITY'
  | 'PROFITABLE OPPORTUNITY DETECTED'
  | 'NOT PROFITABLE'
  | 'INSUFFICIENT DATA'
  | 'RPC ERROR';

export interface OpportunityHistoryEntry {
  id: string;
  opportunityKey: string;
  timestamp: number;
  blockNumber: number;
  directionLabel: string;
  buyPoolFee: number;
  sellPoolFee: number;
  buyDex?: string;
  sellDex?: string;
  sizeWeth: number;
  grossUsdc: number | null;
  totalEstimatedCostsUsdc: number | null;
  netUsdc: number | null;
  status: OpportunityStatus;
}

export interface SurvivalTracker {
  id: string;
  routeKey: string;
  sizeWeth: number;
  tierA: number;
  tierB: number;
  detectedAtScan: number;
  after1: boolean | null;
  after2: boolean | null;
  after3: boolean | null;
}

export interface PaperConfig {
  startingBalanceWeth: number;
  simulatedLatencyMs: number;
  maxLossPerDayWeth: number;
  maxConsecutiveFailures: number;
  paused: boolean;
  pauseReason: string | null;
  validationActive?: boolean;
  autoPaperEnabled: boolean;
  minAutoNetProfitUsdc: number;
}

export interface PaperTrade {
  id: string;
  timestamp: number;
  blockDetected: number;
  blockExecuted: number | null;
  quoteTimestamp?: number;
  opportunityKey?: string;
  sizeWeth: number;
  tierA: number;
  tierB: number;
  sellDex?: string;
  buyDex?: string;
  sellPoolAddress?: string;
  buyPoolAddress?: string;
  directionLabel?: string;
  source: 'auto-requote' | 'manual-simulate';
  estimatedNetWeth: number;
  estimatedNetUsdc: number | null;
  totalEstimatedCostsUsdc?: number | null;
  realisedNetWeth: number;
  realisedNetUsdc: number | null;
  gasChargedWeth: number;
  requoteLatencyMs: number;
  runningBalanceWeth: number;
  status: 'SUCCESS' | 'FAILED';
  note: string;
}

export interface RiskItem {
  id: string;
  title: string;
  detail: string;
}

export interface LiveGateThresholds {
  minPaperDays: number;
  minTrades: number;
  minWinRatePct: number;
  maxDrawdownPct: number;
  minSurvival1Pct: number;
}

export interface LiveHardLimits {
  maxFlashLoanWeth: number;
  maxGasCostPerTxWeth: number;
  maxTotalGasPerDayWeth: number;
  maxConsecutiveReverts: number;
}

export interface ContractInspectionResult {
  address: string;
  chainId: number | null;
  ownerAddress: string | null;
  bytecodePresent: boolean | null;
  error: string | null;
  checkedAt: number;
}

export type BotRpcMode = 'server-secret' | 'public-default';

export interface LocalBotMeta {
  connected: boolean;
  botRunning: boolean;
  intervalMs: number;
  rpcMode: BotRpcMode;
  activeRpcSource: BotRpcMode;
  storageFile: string;
  savedAt: number | null;
  uptimeSec: number;
  isScanning: boolean;
}

export type ShadowFailureCategory =
  | 'NONE'
  | 'FLASH_LOAN_FAILURE'
  | 'SWAP_FAILURE'
  | 'INSUFFICIENT_LIQUIDITY'
  | 'SLIPPAGE_FAILURE'
  | 'INSUFFICIENT_REPAYMENT'
  | 'BELOW_MIN_PROFIT'
  | 'STALE_BLOCK'
  | 'RPC_TIMEOUT'
  | 'GAS_ESTIMATION_FAILURE'
  | 'UNSUPPORTED_DEX'
  | 'TRANSACTION_REVERT';

export type ShadowGasMethod =
  | 'full-tx-strict-estimateGas'
  | 'full-tx-buffered-estimateGas'
  | 'unavailable';

export type ShadowSimulationStatus =
  | 'SIMULATED_PROFITABLE'
  | 'SIMULATED_UNPROFITABLE'
  | 'REVERTED'
  | 'FAILED';

export interface ShadowConfig {
  autoEnabled: boolean;
  simulateTopWhenNoneProfitable: boolean;
  minIntervalMs: number;
  maxSimulationsPerHour: number;
  maxLoanWeth: number;
  slippageTolerancePct: number;
  gasSafetyMarginPct: number;
  routeCooldownMs: number;
  maxConcurrentSimulations: number;
  maxRpcRequestsPerMinute: number;
  maxRetries: number;
}

export type ScannerConnectionState = 'connected' | 'reconnecting' | 'disconnected';
export type ShadowSchedulerState = 'running' | 'stopped' | 'waiting_rpc' | 'error';

export interface ShadowRouteRejectionDetail {
  routeLabel: string;
  sizeWeth: number;
  status: OpportunityStatus;
  netUsdc: number | null;
  netWeth: number | null;
  reasonCode:
    | 'insufficient_data'
    | 'block_inconsistent'
    | 'stale'
    | 'unsupported_router'
    | 'not_profitable'
    | 'below_threshold'
    | 'exceeds_max_loan'
    | 'duplicate'
    | 'cooldown'
    | 'eligible';
  reasonDetail: string;
}

export interface ShadowAutoDiagnostics {
  checkedAt: number;
  evaluatedRoutes: number;
  profitableRoutes: number;
  eligibleRoutes: number;
  skipCode:
    | null
    | 'auto_disabled'
    | 'concurrency_lock'
    | 'min_interval'
    | 'rpc_rate_limit'
    | 'hourly_cap'
    | 'waiting_rpc'
    | 'no_rows'
    | 'all_stale'
    | 'no_profitable'
    | 'below_threshold'
    | 'max_loan'
    | 'duplicate_block'
    | 'route_cooldown'
    | 'error';
  bestRouteLabel: string | null;
  bestNetUsdc: number | null;
  bestNetWeth: number | null;
  minThresholdWeth: number;
  minThresholdUsdc: number;
  rejections: {
    insufficientData: number;
    blockInconsistent: number;
    stale: number;
    unsupportedRouter: number;
    notProfitable: number;
    belowThreshold: number;
    exceedsMaxLoan: number;
    duplicate: number;
    cooldown: number;
  };
  routeRejections?: ShadowRouteRejectionDetail[];
}

export interface ShadowRuntimeMeta {
  autoRunning: boolean;
  schedulerState: ShadowSchedulerState;
  schedulerCycles: number;
  lastSchedulerTickAt: number | null;
  activeSimulations: number;
  rpcRequestsLastMinute: number;
  simulationsLastHour: number;
  suppressedDuplicates: number;
  suppressedCooldowns: number;
  suppressedRateLimits: number;
  lastAutoSimAt: number | null;
  lastAutoSkipReason: string | null;
  lastAutoDiagnostics?: ShadowAutoDiagnostics | null;
  lastMeasuredGasByRoute: Record<
    string,
    {
      measuredGasUsed: number;
      estimatedGasWithMargin: number;
      l1GasComponent: number | null;
      updatedAt: number;
      blockNumber: number;
    }
  >;
}

export interface ShadowSimulationResult {
  id: string;
  timestamp: number;
  chainId: number;
  l2BlockNumber: number;
  l2BlockTimestamp: number | null;
  quoteBlockNumber: number;
  blockAgeAtSim: number | null;
  borrowSource: 'Balancer V2 Vault';
  borrowedWeth: number;
  flashLoanFeeWeth: number;
  flashLoanFeeUsdc: number | null;
  leg1UsdcOut: number | null;
  leg2WethOut: number | null;
  finalWethBalance: number | null;
  repayAmountWeth: number | null;
  remainingWeth: number | null;
  postRepayWethBalance: number | null;
  bufferWethInjected: number;
  buyDex: string;
  sellDex: string;
  buyPoolLabel: string;
  sellPoolLabel: string;
  buyPoolAddress: string;
  sellPoolAddress: string;
  router1Address: string | null;
  router2Address: string | null;
  sizeWeth: number;
  refEthPriceUsdc: number | null;
  scannerEstimatedGrossUsdc: number | null;
  scannerEstimatedCostsUsdc: number | null;
  scannerEstimatedNetUsdc: number | null;
  scannerEstimatedGasUnits: number | null;
  quoteToSimDiffUsdc: number | null;
  forkGrossUsdc: number | null;
  // Measured raw eth_estimateGas (includes Arbitrum L1 gas component) vs safety-margined estimate
  forkGasUsed: number | null;
  measuredGasUsed: number | null;
  gasSafetyMarginPct: number;
  estimatedGasWithMargin: number | null;
  gasEstimateErrorPct: number | null;
  gasMethod: ShadowGasMethod;
  gasPriceGwei: number | null;
  l1GasComponent: number | null;
  l2ExecutionGas: number | null;
  l1BaseFeeGwei: number | null;
  l1DataFeeWeth: number | null;
  l1DataFeeUsdc: number | null;
  l1FeeSource: 'node-interface' | 'unavailable';
  forkGasCostWeth: number | null;
  forkGasCostUsdc: number | null;
  bufferedGasCostWeth: number | null;
  bufferedGasCostUsdc: number | null;
  otherExecutionCostsUsdc: number;
  slippageCostUsdc: number | null;
  forkNetWeth: number | null;
  forkNetUsdc: number | null;
  forkNetPct: number | null;
  scannerVsForkDiffUsdc: number | null;
  strictTxSucceeded: boolean;
  simulationStatus: ShadowSimulationStatus;
  failureCategory: ShadowFailureCategory;
  revertReason: string | null;
  txLatencyMs: number;
  retryCount: number;
  rpcRequestsUsed: number;
  isDeliberateTest?: boolean;
  testType?: 'slippage' | 'flashloan' | 'strict-repay' | 'rpc-failure';
  trigger: 'manual' | 'auto' | 'deliberate-test';
}


