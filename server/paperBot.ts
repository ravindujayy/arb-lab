import fs from 'fs';
import path from 'path';
import { ethers } from 'ethers';
import {
  ARBITRUM_CHAIN_ID,
  DEFAULT_SETTINGS,
  QUOTER_V2_ABI,
} from '../src/constants.ts';
import {
  requoteSingleRoute,
  STALE_QUOTE_THRESHOLD_MS,
  verifyChainId,
} from '../src/services/arbitrumScanner.ts';
import {
  discoverDexPools,
  requoteMultiDexRoute,
  runMultiDexArbScan,
} from '../src/services/multiDexScanner.ts';
import {
  DEFAULT_SHADOW_CONFIG,
  runDeliberateFailureTest,
  runShadowSimulation,
} from './shadowSimulator.ts';
import {
  evaluateShadowAutoEligibility,
  makeShadowDedupKey,
  makeShadowRouteId,
} from './shadowEligibility.ts';
import type {
  ArbSettings,
  BlockConsistencyInfo,
  OpportunityHistoryEntry,
  PaperConfig,
  PaperTrade,
  PoolSnapshot,
  QuoteRow,
  ScanSample,
  ScannerConnectionState,
  ShadowAutoDiagnostics,
  ShadowConfig,
  ShadowRuntimeMeta,
  ShadowSchedulerState,
  ShadowSimulationResult,
  SurvivalTracker,
  VerifiedDexPool,
} from '../src/types.ts';
import { classifyRpcError, routeKey, routeKeyMulti } from '../src/utils/format.ts';
import {
  DEFAULT_MIN_AUTO_NET_PROFIT_USDC,
  evaluateScanProfitability,
  extractOpportunityHistoryEntries,
  makeOpportunityKey,
  shouldAutoSimulateRow,
} from '../src/utils/opportunityLogic.ts';

// Keep non-secret check simple: never store RPC URLs, WSS URLs, or API keys on disk.
export type NonSecretBotSettings = Omit<ArbSettings, 'rpcUrl' | 'wsUrl' | 'useServerProxy'>;
export type BotRpcMode = 'server-secret' | 'public-default';

export interface LocalBotState {
  version: 1;
  botRunning: boolean;
  botStartedAt: number | null;
  intervalMs: number;
  rpcMode: BotRpcMode;
  settings: NonSecretBotSettings;
  paperConfig: PaperConfig;
  paperStartedAt: number;
  validScanCount: number;
  opportunityCount: number;
  rpcErrorCount: number;
  quoteFailureCount: number;
  lastSuccessAt: number | null;
  lastBlock: number | null;
  lastL1Block: number | null;
  blockConsistency: BlockConsistencyInfo | null;
  lastGasGwei: number | null;
  lastTrigger: string | null;
  lastError: string | null;
  refEthPriceUsdc: number | null;
  balancerFeePct: number | null;
  optimalSizeWeth: number | null;
  poolSnapshots: PoolSnapshot[];
  discoveredPools: VerifiedDexPool[];
  latestRows: QuoteRow[];
  scans: ScanSample[];
  paperTrades: PaperTrade[];
  opportunityHistory: OpportunityHistoryEntry[];
  survivalTrackers: SurvivalTracker[];
  simulatedRowIds: string[];
  simulatedOpportunityKeys: string[];
  shadowConfig: ShadowConfig;
  shadowSimulations: ShadowSimulationResult[];
  simulatedShadowKeys: string[];
  shadowRouteCooldowns: Record<string, number>;
  shadowSuppressedDuplicates: number;
  shadowSuppressedCooldowns: number;
  shadowSuppressedRateLimits: number;
  shadowLastMeasuredGas: ShadowRuntimeMeta['lastMeasuredGasByRoute'];
  shadowLastAutoSimAt: number | null;
  shadowLastAutoSkipReason: string | null;
  savedAt: number;
}

export interface LocalBotPublicResponse extends LocalBotState {
  storageFile: string;
  activeRpcSource: BotRpcMode;
  scannerState: ScannerConnectionState;
  pendingRequotes: number;
  isScanning: boolean;
  uptimeSec: number;
  shadowMeta: ShadowRuntimeMeta;
}

const DEFAULT_PUBLIC_RPC = 'https://arb1.arbitrum.io/rpc';
const MAX_SCANS_STORED = 400;
const MAX_TRADES_STORED = 2000;
const MAX_OPP_HISTORY_STORED = 1000;
const MAX_TRACKERS_STORED = 300;
const MAX_SIM_IDS_STORED = 500;
const MAX_SIM_OPP_KEYS_STORED = 2000;
const MAX_SHADOW_SIMS_STORED = 500;
const MAX_SHADOW_KEYS_STORED = 2000;
const DATA_DIR = path.resolve(process.cwd(), 'data');
const STATE_FILE = path.join(DATA_DIR, 'arb-lab-state.json');

// Ensure unused ABI import lint stays clean if future expansion uses it
void QUOTER_V2_ABI;

const DEFAULT_NON_SECRET_SETTINGS: NonSecretBotSettings = {
  tradeSizesText: DEFAULT_SETTINGS.tradeSizesText,
  feeTiersText: DEFAULT_SETTINGS.feeTiersText,
  gasUnits: DEFAULT_SETTINGS.gasUnits,
  flashLoanFeePct: DEFAULT_SETTINGS.flashLoanFeePct,
  slippageBufferPct: DEFAULT_SETTINGS.slippageBufferPct,
  uncertaintyBufferWeth: DEFAULT_SETTINGS.uncertaintyBufferWeth,
  minNetProfitWeth: DEFAULT_SETTINGS.minNetProfitWeth,
};

const DEFAULT_PAPER_CONFIG: PaperConfig = {
  startingBalanceWeth: 1,
  simulatedLatencyMs: 500,
  maxLossPerDayWeth: 0.01,
  maxConsecutiveFailures: 5,
  paused: false,
  pauseReason: null,
  validationActive: false,
  autoPaperEnabled: true,
  minAutoNetProfitUsdc: DEFAULT_MIN_AUTO_NET_PROFIT_USDC,
};

function createEmptyState(hasServerSecret: boolean): LocalBotState {
  const now = Date.now();
  return {
    version: 1,
    botRunning: false,
    botStartedAt: null,
    intervalMs: 5000,
    rpcMode: hasServerSecret ? 'server-secret' : 'public-default',
    settings: { ...DEFAULT_NON_SECRET_SETTINGS },
    paperConfig: { ...DEFAULT_PAPER_CONFIG },
    paperStartedAt: now,
    validScanCount: 0,
    opportunityCount: 0,
    rpcErrorCount: 0,
    quoteFailureCount: 0,
    lastSuccessAt: null,
    lastBlock: null,
    lastL1Block: null,
    blockConsistency: null,
    lastGasGwei: null,
    lastTrigger: null,
    lastError: null,
    refEthPriceUsdc: null,
    balancerFeePct: null,
    optimalSizeWeth: null,
    poolSnapshots: [],
    discoveredPools: [],
    latestRows: [],
    scans: [],
    paperTrades: [],
    opportunityHistory: [],
    survivalTrackers: [],
    simulatedRowIds: [],
    simulatedOpportunityKeys: [],
    shadowConfig: { ...DEFAULT_SHADOW_CONFIG },
    shadowSimulations: [],
    simulatedShadowKeys: [],
    shadowRouteCooldowns: {},
    shadowSuppressedDuplicates: 0,
    shadowSuppressedCooldowns: 0,
    shadowSuppressedRateLimits: 0,
    shadowLastMeasuredGas: {},
    shadowLastAutoSimAt: null,
    shadowLastAutoSkipReason: null,
    savedAt: now,
  };
}

function clampNumber(val: unknown, fallback: number, min: number, max: number): number {
  const num = Number(val);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, num));
}

function sanitizeSettingsPatch(
  current: NonSecretBotSettings,
  patch: unknown
): NonSecretBotSettings {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return current;
  const p = patch as Record<string, unknown>;
  const tradeSizesText =
    typeof p.tradeSizesText === 'string' && p.tradeSizesText.trim().length <= 120
      ? p.tradeSizesText.trim()
      : current.tradeSizesText;
  const feeTiersText =
    typeof p.feeTiersText === 'string' && p.feeTiersText.trim().length <= 80
      ? p.feeTiersText.trim()
      : current.feeTiersText;
  return {
    tradeSizesText,
    feeTiersText,
    gasUnits: Math.round(clampNumber(p.gasUnits, current.gasUnits, 50_000, 5_000_000)),
    flashLoanFeePct: clampNumber(p.flashLoanFeePct, current.flashLoanFeePct, 0, 5),
    slippageBufferPct: clampNumber(p.slippageBufferPct, current.slippageBufferPct, 0, 10),
    uncertaintyBufferWeth: clampNumber(
      p.uncertaintyBufferWeth,
      current.uncertaintyBufferWeth,
      0,
      1
    ),
    minNetProfitWeth: clampNumber(p.minNetProfitWeth, current.minNetProfitWeth, 0, 10),
  };
}

function sanitizePaperConfigPatch(current: PaperConfig, patch: unknown): PaperConfig {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return current;
  const p = patch as Record<string, unknown>;
  return {
    startingBalanceWeth: clampNumber(
      p.startingBalanceWeth,
      current.startingBalanceWeth,
      0.01,
      10_000
    ),
    simulatedLatencyMs: Math.round(
      clampNumber(p.simulatedLatencyMs, current.simulatedLatencyMs, 0, 30_000)
    ),
    maxLossPerDayWeth: clampNumber(p.maxLossPerDayWeth, current.maxLossPerDayWeth, 0.0001, 100),
    maxConsecutiveFailures: Math.round(
      clampNumber(p.maxConsecutiveFailures, current.maxConsecutiveFailures, 1, 100)
    ),
    paused: typeof p.paused === 'boolean' ? p.paused : current.paused,
    pauseReason:
      typeof p.pauseReason === 'string'
        ? p.pauseReason.slice(0, 240)
        : p.pauseReason === null
          ? null
          : current.pauseReason,
    validationActive:
      typeof p.validationActive === 'boolean' ? p.validationActive : current.validationActive,
    autoPaperEnabled:
      typeof p.autoPaperEnabled === 'boolean' ? p.autoPaperEnabled : current.autoPaperEnabled,
    minAutoNetProfitUsdc: clampNumber(
      p.minAutoNetProfitUsdc,
      current.minAutoNetProfitUsdc,
      0,
      10_000
    ),
  };
}

function sanitizeShadowConfigPatch(current: ShadowConfig, patch: unknown): ShadowConfig {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return current;
  const p = patch as Record<string, unknown>;
  return {
    autoEnabled: typeof p.autoEnabled === 'boolean' ? p.autoEnabled : current.autoEnabled,
    simulateTopWhenNoneProfitable:
      typeof p.simulateTopWhenNoneProfitable === 'boolean'
        ? p.simulateTopWhenNoneProfitable
        : current.simulateTopWhenNoneProfitable,
    minIntervalMs: Math.round(clampNumber(p.minIntervalMs, current.minIntervalMs, 5_000, 600_000)),
    maxSimulationsPerHour: Math.round(
      clampNumber(p.maxSimulationsPerHour, current.maxSimulationsPerHour, 1, 500)
    ),
    maxLoanWeth: clampNumber(p.maxLoanWeth, current.maxLoanWeth, 0.01, 100),
    slippageTolerancePct: clampNumber(p.slippageTolerancePct, current.slippageTolerancePct, 0, 5),
    gasSafetyMarginPct: clampNumber(p.gasSafetyMarginPct, current.gasSafetyMarginPct, 0, 100),
    routeCooldownMs: Math.round(
      clampNumber(p.routeCooldownMs, current.routeCooldownMs, 5_000, 600_000)
    ),
    maxConcurrentSimulations: Math.round(
      clampNumber(p.maxConcurrentSimulations, current.maxConcurrentSimulations, 1, 3)
    ),
    maxRpcRequestsPerMinute: Math.round(
      clampNumber(p.maxRpcRequestsPerMinute, current.maxRpcRequestsPerMinute, 4, 240)
    ),
    maxRetries: Math.round(clampNumber(p.maxRetries, current.maxRetries, 0, 5)),
  };
}

function ensureDataDir(): void {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
}

function compactScanSample(sample: ScanSample): ScanSample {
  let worstNetUsdc = sample.worstNetUsdc;
  let avgNetUsdc = sample.avgNetUsdc;
  let profitableCount = sample.profitableCount;
  let unprofitableCount = sample.unprofitableCount;
  let insufficientCount = sample.insufficientCount;
  let bestNetUsdc = sample.bestNetUsdc;
  let bestNetWeth = sample.bestNetWeth;

  if (
    Array.isArray(sample.rows) &&
    sample.rows.length > 0 &&
    (typeof avgNetUsdc !== 'number' || typeof profitableCount !== 'number')
  ) {
    const summary = evaluateScanProfitability(sample.rows, {
      hasRpcError: false,
      lastSuccessAt: sample.timestamp,
      nowMs: sample.timestamp,
    });
    if (bestNetUsdc === null || bestNetUsdc === undefined) bestNetUsdc = summary.bestNetUsdc;
    if (bestNetWeth === null || bestNetWeth === undefined) {
      bestNetWeth = summary.bestRoute?.netWeth ?? null;
    }
    if (worstNetUsdc === undefined) worstNetUsdc = summary.worstNetUsdc;
    if (avgNetUsdc === undefined) avgNetUsdc = summary.avgNetUsdc;
    if (profitableCount === undefined) profitableCount = summary.profitableCount;
    if (unprofitableCount === undefined) unprofitableCount = summary.unprofitableCount;
    if (insufficientCount === undefined) insufficientCount = summary.insufficientCount;
  }

  return {
    ...sample,
    bestNetWeth,
    bestNetUsdc,
    worstNetUsdc,
    avgNetUsdc,
    profitableCount,
    unprofitableCount,
    insufficientCount,
    rows: [],
    discoveredPools: undefined,
  };
}

function writeJsonAtomic(filePath: string, data: unknown): void {
  ensureDataDir();
  const tmpPath = `${filePath}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(data), 'utf8');
  fs.renameSync(tmpPath, filePath);
}

export class LocalPaperBot {
  private state: LocalBotState;
  private getSecretUrl: () => string | null;
  private provider: ethers.JsonRpcProvider | null = null;
  private providerSource: BotRpcMode | null = null;
  private chainVerified = false;
  private poolMap = new Map<number, string | null>();
  private lastDiscoveryAt = 0;
  private loopTimer: NodeJS.Timeout | null = null;
  private shadowTimer: NodeJS.Timeout | null = null;
  private schedulerState: ShadowSchedulerState = 'stopped';
  private schedulerCycles = 0;
  private lastSchedulerTickAt: number | null = null;
  private schedulerTickInFlight = false;
  private pendingTimers = new Set<NodeJS.Timeout>();
  private inFlightRoutes = new Set<string>();
  private isScanning = false;
  private activeShadowCount = 0;
  private shadowRpcTimestamps: number[] = [];
  private lastShadowRunAt = 0;
  private lastAutoDiagnostics: ShadowAutoDiagnostics | null = null;
  private failStreak = 0;
  private nextRetryAt = 0;
  private serverStartedAt = Date.now();

  constructor(getSecretUrl: () => string | null) {
    this.getSecretUrl = getSecretUrl;
    this.state = this.loadFromDisk();
    this.lastShadowRunAt = this.state.shadowLastAutoSimAt ?? 0;
  }

  public resumeIfNeeded(): void {
    // Auto-resume scanner if the user left the 24/7 bot running before server restart
    if (this.state.botRunning && !this.state.paperConfig.paused && !this.loopTimer) {
      this.startLoop();
      void this.scanOnce('Server restart resume', true);
    }
    // Auto-resume dedicated Auto Shadow scheduler if persisted ON (safely enters waiting_rpc if scanner/RPC unavailable)
    if (this.state.shadowConfig.autoEnabled) {
      this.startShadowScheduler();
    } else {
      this.schedulerState = 'stopped';
    }
  }

  private loadFromDisk(): LocalBotState {
    const hasSecret = Boolean(this.getSecretUrl());
    const fallback = createEmptyState(hasSecret);
    try {
      if (!fs.existsSync(STATE_FILE)) {
        writeJsonAtomic(STATE_FILE, fallback);
        return fallback;
      }
      const raw = fs.readFileSync(STATE_FILE, 'utf8');
      const parsed = JSON.parse(raw) as Partial<LocalBotState>;
      const merged: LocalBotState = {
        ...fallback,
        ...parsed,
        version: 1,
        rpcMode:
          parsed.rpcMode === 'public-default' || parsed.rpcMode === 'server-secret'
            ? parsed.rpcMode
            : fallback.rpcMode,
        intervalMs: Math.round(clampNumber(parsed.intervalMs, 5000, 2000, 60_000)),
        settings: sanitizeSettingsPatch(DEFAULT_NON_SECRET_SETTINGS, parsed.settings),
        paperConfig: sanitizePaperConfigPatch(DEFAULT_PAPER_CONFIG, parsed.paperConfig),
        validScanCount: Math.max(0, Math.round(Number(parsed.validScanCount) || 0)),
        opportunityCount: Math.max(0, Math.round(Number(parsed.opportunityCount) || 0)),
        rpcErrorCount: Math.max(0, Math.round(Number(parsed.rpcErrorCount) || 0)),
        quoteFailureCount: Math.max(0, Math.round(Number(parsed.quoteFailureCount) || 0)),
        poolSnapshots: Array.isArray(parsed.poolSnapshots) ? parsed.poolSnapshots : [],
        discoveredPools: Array.isArray(parsed.discoveredPools) ? parsed.discoveredPools : [],
        blockConsistency: parsed.blockConsistency ?? null,
        lastL1Block: typeof parsed.lastL1Block === 'number' ? parsed.lastL1Block : null,
        latestRows: Array.isArray(parsed.latestRows) ? parsed.latestRows : [],
        scans: Array.isArray(parsed.scans)
          ? parsed.scans.slice(0, MAX_SCANS_STORED).map((s) => compactScanSample(s as ScanSample))
          : [],
        paperTrades: Array.isArray(parsed.paperTrades)
          ? parsed.paperTrades.slice(0, MAX_TRADES_STORED)
          : [],
        opportunityHistory: Array.isArray(parsed.opportunityHistory)
          ? parsed.opportunityHistory.slice(0, MAX_OPP_HISTORY_STORED)
          : [],
        survivalTrackers: Array.isArray(parsed.survivalTrackers)
          ? parsed.survivalTrackers.slice(0, MAX_TRACKERS_STORED)
          : [],
        simulatedRowIds: Array.isArray(parsed.simulatedRowIds)
          ? parsed.simulatedRowIds.filter((x): x is string => typeof x === 'string').slice(-MAX_SIM_IDS_STORED)
          : [],
        simulatedOpportunityKeys: Array.isArray(parsed.simulatedOpportunityKeys)
          ? parsed.simulatedOpportunityKeys
              .filter((x): x is string => typeof x === 'string')
              .slice(-MAX_SIM_OPP_KEYS_STORED)
          : [],
        shadowConfig: sanitizeShadowConfigPatch(DEFAULT_SHADOW_CONFIG, parsed.shadowConfig),
        shadowSimulations: Array.isArray(parsed.shadowSimulations)
          ? parsed.shadowSimulations.slice(0, MAX_SHADOW_SIMS_STORED)
          : [],
        simulatedShadowKeys: Array.isArray(parsed.simulatedShadowKeys)
          ? parsed.simulatedShadowKeys
              .filter((x): x is string => typeof x === 'string')
              .slice(-MAX_SHADOW_KEYS_STORED)
          : [],
        shadowRouteCooldowns:
          parsed.shadowRouteCooldowns && typeof parsed.shadowRouteCooldowns === 'object'
            ? (parsed.shadowRouteCooldowns as Record<string, number>)
            : {},
        shadowSuppressedDuplicates: Math.max(
          0,
          Math.round(Number(parsed.shadowSuppressedDuplicates) || 0)
        ),
        shadowSuppressedCooldowns: Math.max(
          0,
          Math.round(Number(parsed.shadowSuppressedCooldowns) || 0)
        ),
        shadowSuppressedRateLimits: Math.max(
          0,
          Math.round(Number(parsed.shadowSuppressedRateLimits) || 0)
        ),
        shadowLastMeasuredGas:
          parsed.shadowLastMeasuredGas && typeof parsed.shadowLastMeasuredGas === 'object'
            ? (parsed.shadowLastMeasuredGas as ShadowRuntimeMeta['lastMeasuredGasByRoute'])
            : {},
        shadowLastAutoSimAt:
          typeof parsed.shadowLastAutoSimAt === 'number' ? parsed.shadowLastAutoSimAt : null,
        shadowLastAutoSkipReason:
          typeof parsed.shadowLastAutoSkipReason === 'string'
            ? parsed.shadowLastAutoSkipReason
            : null,
      };
      return merged;
    } catch {
      return fallback;
    }
  }

  private saveToDisk(): void {
    this.state.savedAt = Date.now();
    try {
      writeJsonAtomic(STATE_FILE, this.state);
    } catch (err) {
      console.error('Failed to persist local Arb Lab state:', err instanceof Error ? err.message : String(err));
    }
  }

  private resolveEffectiveRpc(): { mode: BotRpcMode; url: string } {
    const secretUrl = this.getSecretUrl();
    if (this.state.rpcMode === 'public-default' || !secretUrl) {
      return { mode: 'public-default', url: DEFAULT_PUBLIC_RPC };
    }
    return { mode: 'server-secret', url: secretUrl };
  }

  private getProvider(): { mode: BotRpcMode; provider: ethers.JsonRpcProvider } {
    const { mode, url } = this.resolveEffectiveRpc();
    if (!this.provider || this.providerSource !== mode) {
      this.destroyProvider();
      const staticNet = ethers.Network.from({
        name: 'arbitrum-one',
        chainId: ARBITRUM_CHAIN_ID,
      });
      const req = new ethers.FetchRequest(url);
      req.timeout = 12_000;
      req.setHeader('Content-Type', 'application/json');
      this.provider = new ethers.JsonRpcProvider(req, staticNet, {
        staticNetwork: true,
        batchMaxCount: 1,
      });
      this.providerSource = mode;
      this.chainVerified = false;
      this.poolMap.clear();
      this.lastDiscoveryAt = 0;
    }
    return { mode, provider: this.provider };
  }

  private destroyProvider(): void {
    if (this.provider) {
      try {
        this.provider.destroy();
      } catch {
        // ignore
      }
      this.provider = null;
    }
    this.providerSource = null;
    this.chainVerified = false;
  }

  private getFullArbSettings(): ArbSettings {
    return {
      ...this.state.settings,
      rpcUrl: '',
      wsUrl: '',
      useServerProxy: true,
    };
  }

  private computeRunningBalance(): number {
    if (this.state.paperTrades.length > 0) {
      return this.state.paperTrades[0].runningBalanceWeth;
    }
    return this.state.paperConfig.startingBalanceWeth;
  }

  private computeConsecutiveFailures(): number {
    let count = 0;
    for (const t of this.state.paperTrades) {
      if (t.status === 'FAILED') count += 1;
      else break;
    }
    return count;
  }

  private computeDailyLoss(): number {
    const todayIso = new Date().toISOString().slice(0, 10);
    return this.state.paperTrades
      .filter((t) => new Date(t.timestamp).toISOString().slice(0, 10) === todayIso)
      .reduce((sum, t) => sum + (t.realisedNetWeth < 0 ? Math.abs(t.realisedNetWeth) : 0), 0);
  }

  private startLoop(): void {
    if (this.loopTimer) {
      clearInterval(this.loopTimer);
      this.loopTimer = null;
    }
    this.loopTimer = setInterval(() => {
      if (this.state.botRunning && !this.state.paperConfig.paused) {
        void this.scanOnce(`${Math.round(this.state.intervalMs / 1000)}s bot`);
      }
    }, this.state.intervalMs);
  }

  private stopLoop(): void {
    if (this.loopTimer) {
      clearInterval(this.loopTimer);
      this.loopTimer = null;
    }
    for (const timer of this.pendingTimers) {
      clearTimeout(timer);
    }
    this.pendingTimers.clear();
    this.inFlightRoutes.clear();
  }

  private async executeAutoPaperSimulation(opp: QuoteRow, oppKey: string): Promise<void> {
    if (!this.state.botRunning || this.state.paperConfig.paused) return;
    if (!this.state.paperConfig.autoPaperEnabled) return;
    if (this.state.simulatedOpportunityKeys.includes(oppKey)) return;

    const rKey =
      opp.sellPoolLabel && opp.buyPoolLabel
        ? routeKeyMulti(opp.sizeWeth, opp.sellPoolLabel, opp.buyPoolLabel)
        : routeKey(opp.sizeWeth, opp.tierA, opp.tierB);
    if (this.inFlightRoutes.has(rKey)) return;

    this.inFlightRoutes.add(rKey);
    try {
      // Immediately recheck quotes on-chain before recording any auto-paper trade
      const { provider } = this.getProvider();
      const fullSettings = this.getFullArbSettings();
      const sellPool = opp.sellPoolAddress
        ? this.state.discoveredPools.find(
            (p) => p.poolAddress.toLowerCase() === opp.sellPoolAddress!.toLowerCase()
          )
        : undefined;
      const buyPool = opp.buyPoolAddress
        ? this.state.discoveredPools.find(
            (p) => p.poolAddress.toLowerCase() === opp.buyPoolAddress!.toLowerCase()
          )
        : undefined;

      const requote =
        sellPool && buyPool
          ? await requoteMultiDexRoute({
              provider,
              settings: fullSettings,
              sizeWeth: opp.sizeWeth,
              sellPool,
              buyPool,
              lastMeasuredGasByRoute: this.state.shadowLastMeasuredGas,
            })
          : await requoteSingleRoute({
              provider,
              settings: fullSettings,
              sizeWeth: opp.sizeWeth,
              tierA: opp.tierA,
              tierB: opp.tierB,
            });

      if (
        requote.blockNumber <= 0 ||
        requote.error ||
        requote.netWeth === null ||
        requote.gasCostWeth === null ||
        !Number.isFinite(requote.gasCostWeth)
      ) {
        this.state.quoteFailureCount += 1;
        if (requote.error) {
          this.state.lastError = `Auto paper re-quote skipped (no trade recorded): ${requote.error}`;
        }
        this.saveToDisk();
        return;
      }

      const refPrice = opp.refEthPriceUsdc ?? this.state.refEthPriceUsdc;
      const requoteNetUsdc = refPrice !== null ? requote.netWeth * refPrice : null;
      const minUsdc = Math.max(0, this.state.paperConfig.minAutoNetProfitUsdc);

      if (requoteNetUsdc === null || !Number.isFinite(requoteNetUsdc) || requoteNetUsdc < minUsdc) {
        // Re-quoted opportunity vanished or fell below configured minimum USDC threshold; do not fabricate a fill
        return;
      }

      const routeTag =
        opp.sellPoolLabel && opp.buyPoolLabel
          ? `${opp.sellPoolLabel}->${opp.buyPoolLabel}`
          : undefined;
      const execOppKey = makeOpportunityKey(
        requote.blockNumber,
        opp.sizeWeth,
        opp.tierA,
        opp.tierB,
        routeTag
      );
      if (
        this.state.simulatedOpportunityKeys.includes(oppKey) ||
        this.state.simulatedOpportunityKeys.includes(execOppKey)
      ) {
        return;
      }

      const threshold = fullSettings.minNetProfitWeth + fullSettings.uncertaintyBufferWeth;
      const isSuccess = requote.netWeth > threshold && requoteNetUsdc >= minUsdc;
      const gasCharged = requote.gasCostWeth;
      const realisedNet = isSuccess ? requote.netWeth : -gasCharged;
      const realisedNetUsdc = refPrice !== null ? realisedNet * refPrice : null;
      const runningBalance = this.computeRunningBalance() + realisedNet;

      const trade: PaperTrade = {
        id: `${Date.now()}-${rKey}`,
        timestamp: Date.now(),
        blockDetected: opp.blockNumber,
        blockExecuted: requote.blockNumber,
        quoteTimestamp: opp.timestamp,
        opportunityKey: oppKey,
        sizeWeth: opp.sizeWeth,
        tierA: opp.tierA,
        tierB: opp.tierB,
        sellDex: opp.sellDex,
        buyDex: opp.buyDex,
        sellPoolAddress: opp.sellPoolAddress,
        buyPoolAddress: opp.buyPoolAddress,
        directionLabel: opp.directionLabel,
        source: 'auto-requote',
        estimatedNetWeth: opp.netWeth ?? 0,
        estimatedNetUsdc: opp.netUsdc,
        totalEstimatedCostsUsdc: opp.totalEstimatedCostsUsdc,
        realisedNetWeth: realisedNet,
        realisedNetUsdc,
        gasChargedWeth: gasCharged,
        requoteLatencyMs: requote.requoteLatencyMs,
        runningBalanceWeth: runningBalance,
        status: isSuccess ? 'SUCCESS' : 'FAILED',
        note: isSuccess
          ? `Auto paper trade confirmed via immediate multi-DEX re-quote (min $${minUsdc.toFixed(2)})`
          : `Auto paper trade fell below WETH threshold on re-quote · gas charged`,
      };

      this.state.paperTrades = [trade, ...this.state.paperTrades].slice(0, MAX_TRADES_STORED);
      const nextKeys = new Set(this.state.simulatedOpportunityKeys);
      nextKeys.add(oppKey);
      nextKeys.add(execOppKey);
      this.state.simulatedOpportunityKeys = Array.from(nextKeys).slice(-MAX_SIM_OPP_KEYS_STORED);

      const dailyLoss = this.computeDailyLoss();
      const consecFails = this.computeConsecutiveFailures();
      if (dailyLoss >= this.state.paperConfig.maxLossPerDayWeth) {
        this.state.paperConfig.paused = true;
        this.state.paperConfig.validationActive = false;
        this.state.paperConfig.pauseReason = `Auto-paused: simulated daily loss (${dailyLoss.toFixed(6)} WETH) reached limit of ${this.state.paperConfig.maxLossPerDayWeth} WETH.`;
        this.state.botRunning = false;
        this.stopLoop();
      } else if (consecFails >= this.state.paperConfig.maxConsecutiveFailures) {
        this.state.paperConfig.paused = true;
        this.state.paperConfig.validationActive = false;
        this.state.paperConfig.pauseReason = `Auto-paused: reached ${consecFails} consecutive simulated failures.`;
        this.state.botRunning = false;
        this.stopLoop();
      }
      this.saveToDisk();
    } catch (err) {
      // Failed RPC requests never create simulated trades
      this.state.rpcErrorCount += 1;
      this.state.lastError = `Auto paper re-quote skipped due to RPC failure: ${classifyRpcError(err)}`;
      this.saveToDisk();
    } finally {
      this.inFlightRoutes.delete(rKey);
    }
  }

  public async scanOnce(trigger = 'Manual', force = false): Promise<LocalBotPublicResponse> {
    if (this.isScanning) return this.getPublicState();
    if (!force && Date.now() < this.nextRetryAt) return this.getPublicState();

    this.isScanning = true;
    try {
      const { provider } = this.getProvider();
      if (!this.chainVerified) {
        await verifyChainId(provider);
        this.chainVerified = true;
      }

      const fullSettings = this.getFullArbSettings();
      const shouldDiscover =
        this.state.discoveredPools.length === 0 ||
        Date.now() - this.lastDiscoveryAt > 60_000;
      if (shouldDiscover) {
        const discovery = await discoverDexPools(provider);
        this.state.discoveredPools = discovery.pools;
        this.state.blockConsistency = discovery.blockConsistency;
        this.lastDiscoveryAt = discovery.checkedAt;
      }

      const sample = await runMultiDexArbScan({
        provider,
        settings: fullSettings,
        discoveredPools: this.state.discoveredPools,
        trigger,
        lastMeasuredGasByRoute: this.state.shadowLastMeasuredGas,
      });

      const summary = evaluateScanProfitability(sample.rows, {
        hasRpcError: false,
        lastSuccessAt: sample.timestamp,
        nowMs: sample.timestamp,
      });
      const enrichedSample: ScanSample = {
        ...sample,
        worstNetUsdc: summary.worstNetUsdc,
        avgNetUsdc: summary.avgNetUsdc,
        profitableCount: summary.profitableCount,
        unprofitableCount: summary.unprofitableCount,
        insufficientCount: summary.insufficientCount,
      };

      this.failStreak = 0;
      this.nextRetryAt = 0;
      this.state.validScanCount += 1;
      const currentScanNo = this.state.validScanCount;

      this.state.lastError = null;
      this.state.lastSuccessAt = enrichedSample.timestamp;
      this.state.lastBlock = enrichedSample.blockNumber || null;
      this.state.lastL1Block = enrichedSample.l1BlockNumber ?? null;
      this.state.blockConsistency = enrichedSample.blockConsistency ?? this.state.blockConsistency;
      this.state.lastGasGwei = enrichedSample.gasPriceGwei;
      this.state.lastTrigger = trigger;
      this.state.refEthPriceUsdc = enrichedSample.refEthPriceUsdc;
      this.state.balancerFeePct = enrichedSample.balancerFeePct;
      this.state.optimalSizeWeth = enrichedSample.optimalSizeWeth;
      this.state.poolSnapshots = enrichedSample.poolSnapshots;
      if (enrichedSample.discoveredPools && enrichedSample.discoveredPools.length > 0) {
        this.state.discoveredPools = enrichedSample.discoveredPools;
      }
      this.state.latestRows = enrichedSample.rows;
      this.state.scans = [compactScanSample(enrichedSample), ...this.state.scans].slice(
        0,
        MAX_SCANS_STORED
      );

      const existingOppKeys = new Set(this.state.opportunityHistory.map((e) => e.opportunityKey));
      const historyAdditions = extractOpportunityHistoryEntries(enrichedSample, existingOppKeys);
      if (historyAdditions.length > 0) {
        this.state.opportunityHistory = [
          ...historyAdditions,
          ...this.state.opportunityHistory,
        ].slice(0, MAX_OPP_HISTORY_STORED);
      }

      const failedQuotes = enrichedSample.rows.filter(
        (r) =>
          r.status === 'RPC ERROR' ||
          r.status === 'INSUFFICIENT DATA' ||
          r.netWeth === null
      ).length;
      if (failedQuotes > 0) {
        this.state.quoteFailureCount += failedQuotes;
      }

      const nowCheck = Date.now();
      const isFreshOpp = (r: QuoteRow) =>
        r.status === 'PROFITABLE (ESTIMATED)' &&
        r.netWeth !== null &&
        r.gasCostWeth !== null &&
        r.flashLoanFeeWeth !== null &&
        r.blockNumber > 0 &&
        r.quoteAgeMs <= STALE_QUOTE_THRESHOLD_MS &&
        nowCheck - r.timestamp <= STALE_QUOTE_THRESHOLD_MS;

      const oppRoutesNow = new Set(
        enrichedSample.rows.filter(isFreshOpp).map((r) => routeKey(r.sizeWeth, r.tierA, r.tierB))
      );
      const newOpps = enrichedSample.rows.filter(isFreshOpp);
      if (newOpps.length > 0) {
        this.state.opportunityCount += newOpps.length;
      }

      const updatedTrackers = this.state.survivalTrackers.map((tracker) => {
        const diff = currentScanNo - tracker.detectedAtScan;
        if (diff === 1 && tracker.after1 === null) {
          return { ...tracker, after1: oppRoutesNow.has(tracker.routeKey) };
        }
        if (diff === 2 && tracker.after2 === null) {
          return { ...tracker, after2: oppRoutesNow.has(tracker.routeKey) };
        }
        if (diff === 3 && tracker.after3 === null) {
          return { ...tracker, after3: oppRoutesNow.has(tracker.routeKey) };
        }
        return tracker;
      });
      const additions: SurvivalTracker[] = newOpps.map((opp) => ({
        id: `${currentScanNo}-${opp.id}`,
        routeKey: routeKey(opp.sizeWeth, opp.tierA, opp.tierB),
        sizeWeth: opp.sizeWeth,
        tierA: opp.tierA,
        tierB: opp.tierB,
        detectedAtScan: currentScanNo,
        after1: null,
        after2: null,
        after3: null,
      }));
      this.state.survivalTrackers = [...additions, ...updatedTrackers].slice(
        0,
        MAX_TRACKERS_STORED
      );

      this.saveToDisk();

      const seenSet = new Set(this.state.simulatedOpportunityKeys);
      for (const opp of newOpps) {
        const gate = shouldAutoSimulateRow(opp, this.state.paperConfig, seenSet, nowCheck);
        if (gate.allow) {
          seenSet.add(gate.key);
          void this.executeAutoPaperSimulation(opp, gate.key);
        }
      }

      // Dedicated Auto Shadow scheduler timer drives simulations independently and safely.
    } catch (err) {
      this.chainVerified = false;
      this.failStreak += 1;
      const backoffMs = Math.min(30_000, 1_500 * Math.pow(2, Math.min(4, this.failStreak - 1)));
      this.nextRetryAt = Date.now() + backoffMs;
      this.state.rpcErrorCount += 1;
      this.state.lastError = classifyRpcError(err);
      this.saveToDisk();
    } finally {
      this.isScanning = false;
    }

    return this.getPublicState();
  }

  public start(options?: {
    intervalMs?: unknown;
    rpcMode?: unknown;
    settings?: unknown;
    paperConfig?: unknown;
  }): LocalBotPublicResponse {
    if (options?.intervalMs !== undefined) {
      this.state.intervalMs = Math.round(
        clampNumber(options.intervalMs, this.state.intervalMs, 2000, 60_000)
      );
    }
    if (options?.rpcMode === 'public-default' || options?.rpcMode === 'server-secret') {
      if (this.state.rpcMode !== options.rpcMode) {
        this.state.rpcMode = options.rpcMode;
        this.destroyProvider();
      }
    }
    if (options?.settings) {
      this.state.settings = sanitizeSettingsPatch(this.state.settings, options.settings);
      this.poolMap.clear();
    }
    if (options?.paperConfig) {
      this.state.paperConfig = sanitizePaperConfigPatch(this.state.paperConfig, options.paperConfig);
    }
    this.state.paperConfig.paused = false;
    this.state.paperConfig.pauseReason = null;
    this.state.paperConfig.validationActive = true;
    this.state.botRunning = true;
    this.state.botStartedAt = Date.now();
    this.failStreak = 0;
    this.nextRetryAt = 0;
    this.saveToDisk();
    this.startLoop();
    if (this.state.shadowConfig.autoEnabled && !this.shadowTimer) {
      this.startShadowScheduler();
    }
    void this.scanOnce('24/7 bot start', true);
    return this.getPublicState();
  }

  public stop(): LocalBotPublicResponse {
    this.state.botRunning = false;
    this.state.paperConfig.paused = true;
    this.state.paperConfig.validationActive = false;
    this.state.paperConfig.pauseReason = 'Stopped manually via Stop Paper Validation.';
    this.stopLoop();
    if (this.state.shadowConfig.autoEnabled) {
      this.schedulerState = 'waiting_rpc';
      this.state.shadowLastAutoSkipReason = 'Paused — waiting for scanner to run.';
    }
    this.saveToDisk();
    return this.getPublicState();
  }

  public updateConfig(options: {
    intervalMs?: unknown;
    rpcMode?: unknown;
    settings?: unknown;
    paperConfig?: unknown;
  }): LocalBotPublicResponse {
    let restartTimer = false;
    if (options.intervalMs !== undefined) {
      const nextMs = Math.round(clampNumber(options.intervalMs, this.state.intervalMs, 2000, 60_000));
      if (nextMs !== this.state.intervalMs) {
        this.state.intervalMs = nextMs;
        restartTimer = true;
      }
    }
    if (options.rpcMode === 'public-default' || options.rpcMode === 'server-secret') {
      if (this.state.rpcMode !== options.rpcMode) {
        this.state.rpcMode = options.rpcMode;
        this.destroyProvider();
        this.failStreak = 0;
        this.nextRetryAt = 0;
      }
    }
    if (options.settings) {
      this.state.settings = sanitizeSettingsPatch(this.state.settings, options.settings);
      this.poolMap.clear();
    }
    if (options.paperConfig) {
      this.state.paperConfig = sanitizePaperConfigPatch(this.state.paperConfig, options.paperConfig);
    }
    if (restartTimer && this.state.botRunning && !this.state.paperConfig.paused) {
      this.startLoop();
    }
    this.saveToDisk();
    return this.getPublicState();
  }

  public simulateTrade(rowId: string): { ok: boolean; error?: string; state: LocalBotPublicResponse } {
    if (!rowId || typeof rowId !== 'string') {
      return { ok: false, error: 'Missing quote row ID.', state: this.getPublicState() };
    }
    if (this.state.simulatedRowIds.includes(rowId)) {
      return { ok: false, error: 'This quote snapshot was already simulated.', state: this.getPublicState() };
    }
    const row = this.state.latestRows.find((r) => r.id === rowId);
    if (!row) {
      return { ok: false, error: 'Quote snapshot is no longer active on the server.', state: this.getPublicState() };
    }
    const ageMs = Date.now() - row.timestamp;
    if (
      ageMs > STALE_QUOTE_THRESHOLD_MS ||
      row.quoteAgeMs > STALE_QUOTE_THRESHOLD_MS ||
      row.netWeth === null ||
      row.blockNumber <= 0 ||
      row.status === 'INSUFFICIENT DATA' ||
      row.status === 'RPC ERROR'
    ) {
      return { ok: false, error: 'Quote snapshot is stale or missing cost inputs.', state: this.getPublicState() };
    }

    const isSuccess = row.status === 'PROFITABLE (ESTIMATED)';
    const realisedNet = row.netWeth;
    const refPrice = row.refEthPriceUsdc ?? this.state.refEthPriceUsdc;
    const runningBalance = this.computeRunningBalance() + realisedNet;
    const routeTag =
      row.sellPoolLabel && row.buyPoolLabel
        ? `${row.sellPoolLabel}->${row.buyPoolLabel}`
        : undefined;
    const oppKey = makeOpportunityKey(row.blockNumber, row.sizeWeth, row.tierA, row.tierB, routeTag);
    const rKey =
      row.sellPoolLabel && row.buyPoolLabel
        ? routeKeyMulti(row.sizeWeth, row.sellPoolLabel, row.buyPoolLabel)
        : routeKey(row.sizeWeth, row.tierA, row.tierB);

    const trade: PaperTrade = {
      id: `${Date.now()}-sim-${rKey}`,
      timestamp: Date.now(),
      blockDetected: row.blockNumber,
      blockExecuted: row.blockNumber,
      quoteTimestamp: row.timestamp,
      opportunityKey: oppKey,
      sizeWeth: row.sizeWeth,
      tierA: row.tierA,
      tierB: row.tierB,
      sellDex: row.sellDex,
      buyDex: row.buyDex,
      sellPoolAddress: row.sellPoolAddress,
      buyPoolAddress: row.buyPoolAddress,
      directionLabel: row.directionLabel,
      source: 'manual-simulate',
      estimatedNetWeth: row.netWeth,
      estimatedNetUsdc: row.netUsdc,
      totalEstimatedCostsUsdc: row.totalEstimatedCostsUsdc,
      realisedNetWeth: realisedNet,
      realisedNetUsdc: row.netUsdc ?? (refPrice !== null ? realisedNet * refPrice : null),
      gasChargedWeth: row.gasCostWeth ?? 0,
      requoteLatencyMs: row.scanLatencyMs,
      runningBalanceWeth: runningBalance,
      status: isSuccess ? 'SUCCESS' : 'FAILED',
      note: isSuccess
        ? `Manual snapshot simulation (${row.status})`
        : `Manual snapshot simulation: not profitable (${row.status})`,
    };

    this.state.paperTrades = [trade, ...this.state.paperTrades].slice(0, MAX_TRADES_STORED);
    this.state.simulatedRowIds = [...this.state.simulatedRowIds, rowId].slice(-MAX_SIM_IDS_STORED);
    if (!this.state.simulatedOpportunityKeys.includes(oppKey)) {
      this.state.simulatedOpportunityKeys = [...this.state.simulatedOpportunityKeys, oppKey].slice(
        -MAX_SIM_OPP_KEYS_STORED
      );
    }
    this.saveToDisk();
    return { ok: true, state: this.getPublicState() };
  }

  private findPoolsForRow(row: QuoteRow): {
    sellPool: VerifiedDexPool | undefined;
    buyPool: VerifiedDexPool | undefined;
  } {
    const sellPool = row.sellPoolAddress
      ? this.state.discoveredPools.find(
          (p) => p.poolAddress.toLowerCase() === row.sellPoolAddress!.toLowerCase()
        )
      : undefined;
    const buyPool = row.buyPoolAddress
      ? this.state.discoveredPools.find(
          (p) => p.poolAddress.toLowerCase() === row.buyPoolAddress!.toLowerCase()
        )
      : undefined;
    return { sellPool, buyPool };
  }

  private pickBestSupportedRow(rows: QuoteRow[]): QuoteRow | null {
    const decision = evaluateShadowAutoEligibility({
      rows,
      discoveredPools: this.state.discoveredPools,
      shadowConfig: {
        ...this.state.shadowConfig,
        autoEnabled: true,
        minIntervalMs: 0,
        maxConcurrentSimulations: Number.MAX_SAFE_INTEGER,
        maxRpcRequestsPerMinute: Number.MAX_SAFE_INTEGER,
        maxSimulationsPerHour: Number.MAX_SAFE_INTEGER,
        maxLoanWeth: Number.MAX_SAFE_INTEGER,
        routeCooldownMs: 0,
      },
      scannerThresholdWeth: 0,
      minNetProfitUsdc: 0,
      nowMs: Date.now(),
      activeShadowCount: 0,
      lastShadowRunAt: 0,
      rpcRequestsLastMinute: 0,
      recentAutoSimCount: 0,
      simulatedShadowKeys: [],
      shadowRouteCooldowns: {},
    });
    if (decision.selected) return decision.selected;
    // Manual fallback only (used by Run Simulate Best Route / deliberate failure tests, never auto):
    const eligible = rows.filter((r) => {
      if (r.blockNumber <= 0 || r.netWeth === null || r.usdcOut === null || r.wethOut === null) {
        return false;
      }
      if (r.status === 'INSUFFICIENT DATA' || r.status === 'RPC ERROR') return false;
      if (r.blockConsistent === false) return false;
      const { sellPool, buyPool } = this.findPoolsForRow(r);
      return Boolean(sellPool?.included && buyPool?.included && sellPool.quoterAddress && buyPool.quoterAddress);
    });
    if (eligible.length === 0) return null;
    eligible.sort((a, b) => (b.netUsdc ?? -Infinity) - (a.netUsdc ?? -Infinity));
    return eligible[0];
  }

  private recordShadowRpcRequest(): void {
    const now = Date.now();
    this.shadowRpcTimestamps.push(now);
    const cutoff = now - 60_000;
    if (this.shadowRpcTimestamps.length > 500) {
      this.shadowRpcTimestamps = this.shadowRpcTimestamps.filter((t) => t >= cutoff);
    }
  }

  private getShadowRpcRequestsLastMinute(nowMs = Date.now()): number {
    const cutoff = nowMs - 60_000;
    this.shadowRpcTimestamps = this.shadowRpcTimestamps.filter((t) => t >= cutoff);
    return this.shadowRpcTimestamps.length;
  }

  private makeShadowRouteId(row: QuoteRow): string {
    return makeShadowRouteId(row);
  }

  private makeShadowDedupKey(row: QuoteRow): string {
    return makeShadowDedupKey(row);
  }

  private recordShadowResult(result: ShadowSimulationResult, dedupKey?: string): void {
    this.state.shadowSimulations = [result, ...this.state.shadowSimulations].slice(
      0,
      MAX_SHADOW_SIMS_STORED
    );
    if (dedupKey && !this.state.simulatedShadowKeys.includes(dedupKey)) {
      this.state.simulatedShadowKeys = [...this.state.simulatedShadowKeys, dedupKey].slice(
        -MAX_SHADOW_KEYS_STORED
      );
    }
    const routeId = `${result.sizeWeth}:${result.sellPoolLabel}->${result.buyPoolLabel}`;
    this.state.shadowRouteCooldowns[routeId] = Date.now();

    if (
      result.measuredGasUsed !== null &&
      result.estimatedGasWithMargin !== null &&
      result.measuredGasUsed > 0
    ) {
      this.state.shadowLastMeasuredGas[routeId] = {
        measuredGasUsed: result.measuredGasUsed,
        estimatedGasWithMargin: result.estimatedGasWithMargin,
        l1GasComponent: result.l1GasComponent,
        updatedAt: result.timestamp,
        blockNumber: result.l2BlockNumber,
      };
    }
  }

  private async maybeRunAutoShadow(rows: QuoteRow[], nowMs: number): Promise<void> {
    const cfg = this.state.shadowConfig;
    const hourAgo = nowMs - 3_600_000;
    const recentAutoCount = this.state.shadowSimulations.filter(
      (s) => s.trigger === 'auto' && s.timestamp >= hourAgo
    ).length;
    const scannerThresholdWeth =
      Math.max(0, this.state.settings.minNetProfitWeth) +
      Math.max(0, this.state.settings.uncertaintyBufferWeth);
    const minNetProfitUsdc = Math.max(0, this.state.paperConfig.minAutoNetProfitUsdc);

    const decision = evaluateShadowAutoEligibility({
      rows,
      discoveredPools: this.state.discoveredPools,
      shadowConfig: cfg,
      scannerThresholdWeth,
      minNetProfitUsdc,
      nowMs,
      activeShadowCount: this.activeShadowCount,
      lastShadowRunAt: this.lastShadowRunAt,
      rpcRequestsLastMinute: this.getShadowRpcRequestsLastMinute(nowMs),
      recentAutoSimCount: recentAutoCount,
      simulatedShadowKeys: this.state.simulatedShadowKeys,
      shadowRouteCooldowns: this.state.shadowRouteCooldowns,
    });

    this.lastAutoDiagnostics = decision.diagnostics;
    const prevReason = this.state.shadowLastAutoSkipReason;
    let countersChanged = false;

    if (decision.suppressedDuplicatesDelta > 0) {
      this.state.shadowSuppressedDuplicates += decision.suppressedDuplicatesDelta;
      countersChanged = true;
    }
    if (decision.suppressedCooldownsDelta > 0) {
      this.state.shadowSuppressedCooldowns += decision.suppressedCooldownsDelta;
      countersChanged = true;
    }
    if (decision.suppressedRateLimitsDelta > 0) {
      this.state.shadowSuppressedRateLimits += decision.suppressedRateLimitsDelta;
      countersChanged = true;
    }

    if (!decision.selected || !decision.dedupKey || !decision.routeId) {
      this.state.shadowLastAutoSkipReason = decision.skipReason;
      if (countersChanged || prevReason !== decision.skipReason) {
        this.saveToDisk();
      }
      return;
    }

    const candidate = decision.selected;
    const dedupKey = decision.dedupKey;
    const routeId = decision.routeId;

    this.activeShadowCount += 1;
    this.lastShadowRunAt = nowMs;
    this.state.shadowLastAutoSimAt = nowMs;
    this.state.shadowLastAutoSkipReason = null;
    try {
      const { url } = this.resolveEffectiveRpc();
      const { sellPool, buyPool } = this.findPoolsForRow(candidate);
      const result = await runShadowSimulation({
        rpcUrl: url,
        routeRow: candidate,
        sellPool,
        buyPool,
        shadowConfig: cfg,
        trigger: 'auto',
        onRpcRequest: () => this.recordShadowRpcRequest(),
      });
      // Also record dedup key under pinned L2 block if node block differed from quote block
      const pinnedKey = `${result.l2BlockNumber}:${routeId}`;
      this.recordShadowResult(result, dedupKey);
      if (pinnedKey !== dedupKey && !this.state.simulatedShadowKeys.includes(pinnedKey)) {
        this.state.simulatedShadowKeys = [...this.state.simulatedShadowKeys, pinnedKey].slice(
          -MAX_SHADOW_KEYS_STORED
        );
      }
      this.saveToDisk();
    } catch (err) {
      this.state.shadowLastAutoSkipReason = `Auto shadow simulation failed: ${classifyRpcError(err)}`;
      this.saveToDisk();
    } finally {
      this.activeShadowCount = Math.max(0, this.activeShadowCount - 1);
    }
  }

  private computeScannerState(nowMs = Date.now()): ScannerConnectionState {
    if (!this.state.botRunning || this.state.paperConfig.paused) {
      return 'disconnected';
    }
    if (
      Boolean(this.state.lastError) ||
      !this.state.lastSuccessAt ||
      nowMs - this.state.lastSuccessAt > STALE_QUOTE_THRESHOLD_MS
    ) {
      return 'reconnecting';
    }
    return 'connected';
  }

  private getShadowSchedulerIntervalMs(): number {
    return Math.max(5_000, Math.min(15_000, Math.floor(this.state.shadowConfig.minIntervalMs / 2)));
  }

  private startShadowScheduler(): void {
    // Strictly single-timer: always clear any existing scheduler interval before creating a new one
    if (this.shadowTimer) {
      clearInterval(this.shadowTimer);
      this.shadowTimer = null;
    }
    const nowMs = Date.now();
    this.schedulerState = this.computeScannerState(nowMs) === 'connected' ? 'running' : 'waiting_rpc';
    const intervalMs = this.getShadowSchedulerIntervalMs();
    this.shadowTimer = setInterval(() => {
      void this.runShadowSchedulerTick();
    }, intervalMs);
    void this.runShadowSchedulerTick();
  }

  private stopShadowScheduler(): void {
    if (this.shadowTimer) {
      clearInterval(this.shadowTimer);
      this.shadowTimer = null;
    }
    this.schedulerState = 'stopped';
  }

  private async runShadowSchedulerTick(): Promise<void> {
    if (this.schedulerTickInFlight) return;
    if (!this.state.shadowConfig.autoEnabled) {
      this.stopShadowScheduler();
      return;
    }

    this.schedulerTickInFlight = true;
    const nowMs = Date.now();
    this.schedulerCycles += 1;
    this.lastSchedulerTickAt = nowMs;

    try {
      // Auto Shadow owns its read-only scan refresh cadence. It must not depend on
      // Paper Validation being enabled; scanOnce's paper-trade gates remain separate.
      const hasFreshRows = (ts: number) =>
        this.state.latestRows.length > 0 &&
        this.state.latestRows.some(
          (r) =>
            r.quoteAgeMs <= STALE_QUOTE_THRESHOLD_MS &&
            ts - r.timestamp <= STALE_QUOTE_THRESHOLD_MS
        );

      let rpcHealthy =
        !this.state.lastError &&
        Boolean(this.state.lastSuccessAt) &&
        nowMs - (this.state.lastSuccessAt ?? 0) <= STALE_QUOTE_THRESHOLD_MS &&
        hasFreshRows(nowMs);

      if (!rpcHealthy) {
        await this.scanOnce('Auto Shadow RPC refresh');
        const refreshedAt = Date.now();
        rpcHealthy =
          !this.state.lastError &&
          Boolean(this.state.lastSuccessAt) &&
          refreshedAt - (this.state.lastSuccessAt ?? 0) <= STALE_QUOTE_THRESHOLD_MS;
      }

      const evalNowMs = Date.now();
      if (!rpcHealthy) {
        this.schedulerState = 'waiting_rpc';
        const waitReason = this.state.lastError
          ? `Paused — RPC refresh failed: ${this.state.lastError}`
          : 'Paused — waiting for a fresh RPC scan.';
        this.state.shadowLastAutoSkipReason = waitReason;
        this.lastAutoDiagnostics = {
          checkedAt: evalNowMs,
          evaluatedRoutes: this.state.latestRows.length,
          profitableRoutes: 0,
          eligibleRoutes: 0,
          skipCode: 'waiting_rpc',
          bestRouteLabel: null,
          bestNetUsdc: null,
          bestNetWeth: null,
          minThresholdWeth:
            Math.max(0, this.state.settings.minNetProfitWeth) +
            Math.max(0, this.state.settings.uncertaintyBufferWeth),
          minThresholdUsdc: Math.max(0, this.state.paperConfig.minAutoNetProfitUsdc),
          rejections: {
            insufficientData: 0,
            blockInconsistent: 0,
            stale: this.state.latestRows.length,
            unsupportedRouter: 0,
            notProfitable: 0,
            belowThreshold: 0,
            exceedsMaxLoan: 0,
            duplicate: 0,
            cooldown: 0,
          },
        };
        return;
      }

      this.schedulerState = 'running';
      await this.maybeRunAutoShadow(this.state.latestRows, evalNowMs);
    } catch (err) {
      this.schedulerState = 'error';
      const msg = `Auto shadow scheduler error: ${classifyRpcError(err)}`;
      this.state.shadowLastAutoSkipReason = msg;
      this.lastAutoDiagnostics = {
        checkedAt: Date.now(),
        evaluatedRoutes: this.state.latestRows.length,
        profitableRoutes: 0,
        eligibleRoutes: 0,
        skipCode: 'error',
        bestRouteLabel: null,
        bestNetUsdc: null,
        bestNetWeth: null,
        minThresholdWeth:
          Math.max(0, this.state.settings.minNetProfitWeth) +
          Math.max(0, this.state.settings.uncertaintyBufferWeth),
        minThresholdUsdc: Math.max(0, this.state.paperConfig.minAutoNetProfitUsdc),
        rejections: {
          insufficientData: 0,
          blockInconsistent: 0,
          stale: 0,
          unsupportedRouter: 0,
          notProfitable: 0,
          belowThreshold: 0,
          exceedsMaxLoan: 0,
          duplicate: 0,
          cooldown: 0,
        },
      };
    } finally {
      this.schedulerTickInFlight = false;
    }
  }

  public startAutoShadow(patch?: unknown): LocalBotPublicResponse {
    if (patch) {
      this.state.shadowConfig = sanitizeShadowConfigPatch(this.state.shadowConfig, patch);
    }
    this.state.shadowConfig.autoEnabled = true;
    this.state.shadowLastAutoSkipReason = null;
    this.saveToDisk();
    this.startShadowScheduler();
    return this.getPublicState();
  }

  public stopAutoShadow(): LocalBotPublicResponse {
    this.state.shadowConfig.autoEnabled = false;
    this.stopShadowScheduler();
    this.state.shadowLastAutoSkipReason = 'Stopped manually.';
    this.saveToDisk();
    return this.getPublicState();
  }

  public async runShadowForRow(
    rowId?: string,
    options?: { enforceDedup?: boolean }
  ): Promise<{
    ok: boolean;
    suppressedDuplicate?: boolean;
    result?: ShadowSimulationResult;
    error?: string;
    state: LocalBotPublicResponse;
  }> {
    if (this.activeShadowCount >= this.state.shadowConfig.maxConcurrentSimulations) {
      return {
        ok: false,
        error: `Max concurrent shadow simulations reached (${this.activeShadowCount}/${this.state.shadowConfig.maxConcurrentSimulations}).`,
        state: this.getPublicState(),
      };
    }

    const row = rowId
      ? this.state.latestRows.find((r) => r.id === rowId)
      : this.pickBestSupportedRow(this.state.latestRows);

    if (!row) {
      return {
        ok: false,
        error: 'No verified, router-supported WETH/USDC route is currently loaded. Wait for a scan first.',
        state: this.getPublicState(),
      };
    }

    const dedupKey = this.makeShadowDedupKey(row);
    if (options?.enforceDedup && this.state.simulatedShadowKeys.includes(dedupKey)) {
      this.state.shadowSuppressedDuplicates += 1;
      this.state.shadowLastAutoSkipReason = `Duplicate suppressed at L2 block #${row.blockNumber} (${row.sellPoolLabel} → ${row.buyPoolLabel}).`;
      this.saveToDisk();
      return {
        ok: false,
        suppressedDuplicate: true,
        error: `Duplicate route already simulated at L2 block #${row.blockNumber}.`,
        state: this.getPublicState(),
      };
    }

    const { sellPool, buyPool } = this.findPoolsForRow(row);
    this.activeShadowCount += 1;
    this.lastShadowRunAt = Date.now();
    try {
      const { url } = this.resolveEffectiveRpc();
      const result = await runShadowSimulation({
        rpcUrl: url,
        routeRow: row,
        sellPool,
        buyPool,
        shadowConfig: this.state.shadowConfig,
        trigger: 'manual',
        onRpcRequest: () => this.recordShadowRpcRequest(),
      });
      this.recordShadowResult(result, dedupKey);
      this.saveToDisk();
      return { ok: true, result, state: this.getPublicState() };
    } catch (err) {
      return {
        ok: false,
        error: classifyRpcError(err),
        state: this.getPublicState(),
      };
    } finally {
      this.activeShadowCount = Math.max(0, this.activeShadowCount - 1);
    }
  }

  public async runShadowDeliberateTest(
    testType: 'slippage' | 'flashloan' | 'strict-repay' | 'rpc-failure'
  ): Promise<{
    ok: boolean;
    result?: ShadowSimulationResult;
    error?: string;
    state: LocalBotPublicResponse;
  }> {
    if (this.activeShadowCount >= this.state.shadowConfig.maxConcurrentSimulations) {
      return {
        ok: false,
        error: `Max concurrent shadow simulations reached (${this.activeShadowCount}/${this.state.shadowConfig.maxConcurrentSimulations}).`,
        state: this.getPublicState(),
      };
    }

    const row = this.pickBestSupportedRow(this.state.latestRows);
    if (!row) {
      return {
        ok: false,
        error: 'No verified, router-supported route available for the failing test.',
        state: this.getPublicState(),
      };
    }
    const { sellPool, buyPool } = this.findPoolsForRow(row);
    this.activeShadowCount += 1;
    this.lastShadowRunAt = Date.now();
    try {
      const { url } = this.resolveEffectiveRpc();
      const result = await runDeliberateFailureTest({
        rpcUrl: url,
        routeRow: row,
        sellPool,
        buyPool,
        shadowConfig: this.state.shadowConfig,
        testType,
        onRpcRequest: () => this.recordShadowRpcRequest(),
      });
      // Do NOT add deliberate test runs to block dedup keys so normal sims stay unblocked
      this.recordShadowResult(result, undefined);
      this.saveToDisk();
      return { ok: true, result, state: this.getPublicState() };
    } catch (err) {
      return {
        ok: false,
        error: classifyRpcError(err),
        state: this.getPublicState(),
      };
    } finally {
      this.activeShadowCount = Math.max(0, this.activeShadowCount - 1);
    }
  }

  public updateShadowConfig(patch: unknown): LocalBotPublicResponse {
    const prevInterval = this.state.shadowConfig.minIntervalMs;
    this.state.shadowConfig = sanitizeShadowConfigPatch(this.state.shadowConfig, patch);
    if (this.state.shadowConfig.autoEnabled) {
      if (!this.shadowTimer || this.state.shadowConfig.minIntervalMs !== prevInterval) {
        this.startShadowScheduler();
      }
    } else if (this.shadowTimer) {
      this.stopShadowScheduler();
    }
    this.saveToDisk();
    return this.getPublicState();
  }

  public clearShadowHistory(): LocalBotPublicResponse {
    this.state.shadowSimulations = [];
    this.state.simulatedShadowKeys = [];
    this.state.shadowRouteCooldowns = {};
    this.state.shadowSuppressedDuplicates = 0;
    this.state.shadowSuppressedCooldowns = 0;
    this.state.shadowSuppressedRateLimits = 0;
    this.state.shadowLastMeasuredGas = {};
    this.state.shadowLastAutoSimAt = null;
    this.state.shadowLastAutoSkipReason = null;
    this.saveToDisk();
    return this.getPublicState();
  }

  public reset(): LocalBotPublicResponse {
    this.stopLoop();
    this.stopShadowScheduler();
    const keepRpcMode = this.state.rpcMode;
    const keepSettings = this.state.settings;
    const keepShadowConfig = this.state.shadowConfig;
    const fresh = createEmptyState(Boolean(this.getSecretUrl()));
    fresh.rpcMode = keepRpcMode;
    fresh.settings = keepSettings;
    fresh.shadowConfig = keepShadowConfig;
    this.state = fresh;
    this.failStreak = 0;
    this.nextRetryAt = 0;
    this.schedulerCycles = 0;
    this.lastSchedulerTickAt = null;
    this.saveToDisk();
    return this.getPublicState();
  }

  public getPublicState(): LocalBotPublicResponse {
    const { mode } = this.resolveEffectiveRpc();
    const nowMs = Date.now();
    const scannerState = this.computeScannerState(nowMs);
    const hourAgo = nowMs - 3_600_000;
    const simulationsLastHour = this.state.shadowSimulations.filter(
      (s) => s.timestamp >= hourAgo
    ).length;
    // The scanner's UI state also reflects Paper Validation controls. Auto Shadow
    // has its own scheduler/RPC health state and must not appear paused just because
    // Paper Validation is stopped or paused.
    const effectiveSchedulerState: ShadowSchedulerState = !this.state.shadowConfig.autoEnabled
      ? 'stopped'
      : this.schedulerState === 'error'
        ? 'error'
        : this.schedulerState === 'waiting_rpc'
          ? 'waiting_rpc'
          : this.schedulerState === 'running' && this.shadowTimer
            ? 'running'
            : 'stopped';
    return {
      ...this.state,
      storageFile: 'data/arb-lab-state.json',
      activeRpcSource: mode,
      scannerState,
      pendingRequotes: this.inFlightRoutes.size,
      isScanning: this.isScanning,
      uptimeSec: Math.floor((nowMs - this.serverStartedAt) / 1000),
      shadowMeta: {
        autoRunning: effectiveSchedulerState === 'running' && Boolean(this.shadowTimer),
        schedulerState: effectiveSchedulerState,
        schedulerCycles: this.schedulerCycles,
        lastSchedulerTickAt: this.lastSchedulerTickAt,
        activeSimulations: this.activeShadowCount,
        rpcRequestsLastMinute: this.getShadowRpcRequestsLastMinute(nowMs),
        simulationsLastHour,
        suppressedDuplicates: this.state.shadowSuppressedDuplicates,
        suppressedCooldowns: this.state.shadowSuppressedCooldowns,
        suppressedRateLimits: this.state.shadowSuppressedRateLimits,
        lastAutoSimAt: this.state.shadowLastAutoSimAt,
        lastAutoSkipReason: this.state.shadowLastAutoSkipReason,
        lastAutoDiagnostics: this.lastAutoDiagnostics,
        lastMeasuredGasByRoute: this.state.shadowLastMeasuredGas,
      },
    };
  }

  public getExportJson(): string {
    return JSON.stringify(this.getPublicState(), null, 2);
  }

  public shutdown(): void {
    this.stopLoop();
    this.stopShadowScheduler();
    this.destroyProvider();
    this.saveToDisk();
  }
}
