import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { MarketInterval, MarketKlinesResponse, MarketTicker, OhlcvCandle } from '../../../src/aiTypes.ts';
import type { AdaptiveEnsembleConfig } from '../../../src/adaptiveTypes.ts';
import type {
  ExecutionMatrixReport,
  ExecutionOptimizationReport,
  ExecutionRejectionStats,
  MakerExecutionStats,
  MakerSimConfig,
  PendingMakerOrder,
  RealisticScalpTradeRecord,
  ScalpComparisonReport,
  ScalpConfig,
  ScalpDecisionSnapshot,
  ScalpFrequencyMetrics,
  ScalpInterval,
  ScalpMatrixReport,
  ScalpOptimizationReport,
  ScalpPaperEvent,
  ScalpPaperPosition,
  ScalpPaperRuntime,
  ScalpPaperState,
  ScalpRejectionStats,
  ScalpTradeRecord,
} from '../../../src/scalpTypes.ts';
import {
  assertPerpetualMarketData,
  fetchFuturesKlines,
  fetchFuturesTicker,
  type FuturesKlinesResponse,
  type FuturesTicker,
} from '../futuresMarketData.ts';
import { INTERVAL_MS, normalizeSymbol } from '../marketData.ts';
import {
  computeCausalHtfTrend,
  detectEntryQualityHazard,
  emptyExecutionRejections,
  evaluateNetExpectancy,
  runExecutionMatrix,
  runExecutionOptimizationSuite,
} from './executionOptimizer.ts';
import {
  computeMakerLimitPrice,
  createDefaultMakerSimConfig,
  doesMakerTpFill,
  emptyMakerStats,
  finalizeMakerStats,
  simulateMakerOrderBar,
} from './makerExecutionSim.ts';
import {
  buildScalpIndicators,
  cloneScalpConfig,
  computeScalpCostBreakdown,
  computeScalpFrequencyMetrics,
  computeSignedFundingFraction,
  createDefaultScalpConfig,
  evaluateScalpBar,
  runScalpComparison,
  runScalpMatrix,
  runScalpTargetOptimization,
} from './scalpEngine.ts';

const STATE_FILE = path.resolve(process.cwd(), 'data', 'scalp-paper-state.json');

interface PersistedScalpState {
  startingCapitalUsd: number;
  peakEquityUsd: number;
  config: ScalpConfig;
  makerConfig: MakerSimConfig;
  configVersions: ScalpConfig[];
  runtime: ScalpPaperRuntime;
  pendingOrders: PendingMakerOrder[];
  positions: ScalpPaperPosition[];
  trades: ScalpTradeRecord[];
  latestDecisions: Record<string, ScalpDecisionSnapshot>;
  evaluatedCandleKeys: string[];
  executedIdempotencyKeys: string[];
  rejections: ScalpRejectionStats;
  executionRejections: ExecutionRejectionStats;
  makerStats: MakerExecutionStats;
  fillRatios: number[];
  barsToFillList: number[];
  lastComparison: ScalpComparisonReport | null;
  lastOptimization: ScalpOptimizationReport | null;
  lastMatrix: ScalpMatrixReport | null;
  lastExecutionReport: ExecutionOptimizationReport | null;
  lastExecutionMatrix: ExecutionMatrixReport | null;
  events: ScalpPaperEvent[];
  updatedAt: string;
}

function emptyRejections(): ScalpRejectionStats {
  return {
    costGate: 0,
    liquiditySpread: 0,
    volatility: 0,
    cooldown: 0,
    frequencyCap: 0,
    dailyProfitLock: 0,
    dailyLossLimit: 0,
    drawdownBreaker: 0,
    noSignal: 0,
  };
}

function defaultState(): PersistedScalpState {
  const cfg = createDefaultScalpConfig();
  return {
    startingCapitalUsd: 10_000,
    peakEquityUsd: 10_000,
    config: cfg,
    makerConfig: createDefaultMakerSimConfig(),
    configVersions: [cloneScalpConfig(cfg)],
    runtime: {
      autoEnabled: true,
      emergencyPaused: false,
      pauseReason: null,
      symbols: ['BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'BNBUSDT'],
      interval: '5m',
      tickIntervalMs: 30_000,
      lastTickAt: null,
      lastTickStatus: 'Initialized — monitoring short-horizon closed candles (realistic maker PAPER mode, LIVE permanently locked)',
      cyclesCompleted: 0,
      consecutiveLosses: 0,
      cooldownUntilMs: null,
      lastError: null,
      liveModeLocked: true,
    },
    pendingOrders: [],
    positions: [],
    trades: [],
    latestDecisions: {},
    evaluatedCandleKeys: [],
    executedIdempotencyKeys: [],
    rejections: emptyRejections(),
    executionRejections: emptyExecutionRejections(),
    makerStats: emptyMakerStats(),
    fillRatios: [],
    barsToFillList: [],
    lastComparison: null,
    lastOptimization: null,
    lastMatrix: null,
    lastExecutionReport: null,
    lastExecutionMatrix: null,
    events: [],
    updatedAt: new Date().toISOString(),
  };
}

export type ScalpFetchKlinesFn = (
  symbol: string,
  interval: MarketInterval,
  limit?: number,
  forceRefresh?: boolean
) => Promise<FuturesKlinesResponse | MarketKlinesResponse>;

export type ScalpFetchTickerFn = (
  symbol: string,
  forceRefresh?: boolean
) => Promise<FuturesTicker | MarketTicker>;

export interface ScalpStoreOptions {
  stateFilePath?: string;
  fetchKlinesFn?: ScalpFetchKlinesFn;
  fetchTickerFn?: ScalpFetchTickerFn;
  getAdaptiveConfig?: () => AdaptiveEnsembleConfig;
}

export class ScalpPaperStore {
  private readonly stateFilePath: string;
  private readonly fetchKlinesFn: ScalpFetchKlinesFn;
  private readonly fetchTickerFn: ScalpFetchTickerFn;
  private readonly getAdaptiveConfig?: () => AdaptiveEnsembleConfig;
  private state: PersistedScalpState;
  private timer: NodeJS.Timeout | null = null;
  private isTicking = false;

  constructor(options: ScalpStoreOptions = {}) {
    this.stateFilePath = options.stateFilePath ?? STATE_FILE;
    this.fetchKlinesFn =
      options.fetchKlinesFn ??
      ((symbol, interval, limit, forceRefresh) =>
        fetchFuturesKlines(symbol, interval, limit, { forceRefresh }));
    this.fetchTickerFn =
      options.fetchTickerFn ??
      ((symbol, forceRefresh) => fetchFuturesTicker(symbol, forceRefresh));
    this.getAdaptiveConfig = options.getAdaptiveConfig;
    this.state = this.loadState();
  }

  private loadState(): PersistedScalpState {
    try {
      if (fs.existsSync(this.stateFilePath)) {
        const parsed = JSON.parse(
          fs.readFileSync(this.stateFilePath, 'utf8')
        ) as Partial<PersistedScalpState>;
        const base = defaultState();
        const loadedCfg = parsed.config ? createDefaultScalpConfig(parsed.config) : base.config;
        return {
          ...base,
          ...parsed,
          config: loadedCfg,
          makerConfig: parsed.makerConfig ? createDefaultMakerSimConfig(parsed.makerConfig) : base.makerConfig,
          configVersions: Array.isArray(parsed.configVersions) && parsed.configVersions.length > 0
            ? parsed.configVersions.slice(-30)
            : [cloneScalpConfig(loadedCfg)],
          runtime: {
            ...base.runtime,
            ...(parsed.runtime ?? {}),
            liveModeLocked: true,
          },
          pendingOrders: Array.isArray(parsed.pendingOrders) ? parsed.pendingOrders : [],
          positions: Array.isArray(parsed.positions) ? parsed.positions : [],
          trades: Array.isArray(parsed.trades) ? parsed.trades : [],
          latestDecisions: parsed.latestDecisions ?? {},
          evaluatedCandleKeys: Array.isArray(parsed.evaluatedCandleKeys)
            ? parsed.evaluatedCandleKeys.slice(-600)
            : [],
          executedIdempotencyKeys: Array.isArray(parsed.executedIdempotencyKeys)
            ? parsed.executedIdempotencyKeys.slice(-1000)
            : [],
          rejections: { ...emptyRejections(), ...(parsed.rejections ?? {}) },
          executionRejections: { ...emptyExecutionRejections(), ...(parsed.executionRejections ?? {}) },
          makerStats: { ...emptyMakerStats(), ...(parsed.makerStats ?? {}) },
          fillRatios: Array.isArray(parsed.fillRatios) ? parsed.fillRatios.slice(-300) : [],
          barsToFillList: Array.isArray(parsed.barsToFillList) ? parsed.barsToFillList.slice(-300) : [],
          lastExecutionReport: parsed.lastExecutionReport ?? null,
          lastExecutionMatrix: parsed.lastExecutionMatrix ?? null,
          events: Array.isArray(parsed.events) ? parsed.events : [],
        };
      }
    } catch {
      // Fallback to clean state
    }
    const fresh = defaultState();
    this.saveState(fresh);
    return fresh;
  }

  private saveState(target: PersistedScalpState = this.state): void {
    try {
      const dir = path.dirname(this.stateFilePath);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      target.updatedAt = new Date().toISOString();
      const tmp = `${this.stateFilePath}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(target, null, 2), 'utf8');
      fs.renameSync(tmp, this.stateFilePath);
    } catch (err) {
      console.error('Failed to persist scalp paper state:', err);
    }
  }

  private logEvent(
    type: ScalpPaperEvent['type'],
    message: string,
    symbol?: string
  ): void {
    this.state.events.unshift({
      id: `sev_${crypto.randomUUID().slice(0, 8)}`,
      timestamp: new Date().toISOString(),
      type,
      symbol,
      message,
    });
    if (this.state.events.length > 160) this.state.events.length = 160;
  }

  startScheduler(): void {
    if (this.timer) return;
    setTimeout(() => {
      if (this.state.runtime.autoEnabled && !this.state.runtime.emergencyPaused) {
        void this.runTick();
      }
    }, 6_000).unref();
    this.timer = setInterval(() => {
      if (this.state.runtime.autoEnabled && !this.state.runtime.emergencyPaused) {
        void this.runTick();
      }
    }, Math.max(15_000, this.state.runtime.tickIntervalMs));
  }

  stopScheduler(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  private computeTodayStats(): { todayRealizedPnlUsd: number; todayTradesCount: number; dailyProfitLocked: boolean } {
    const startOfDay = new Date();
    startOfDay.setUTCHours(0, 0, 0, 0);
    const todayTrades = this.state.trades.filter((t) => t.exitTime >= startOfDay.getTime());
    const todayRealizedPnlUsd = todayTrades.reduce((a, t) => a + t.netPnlUsd, 0);
    const realizedAll = this.state.trades.reduce((a, t) => a + t.netPnlUsd, 0);
    const equityApprox = Math.max(100, this.state.startingCapitalUsd + realizedAll);
    const protPct = this.state.config.risk.dailyProfitProtectionPct;
    const dailyProfitLocked = protPct > 0 && todayRealizedPnlUsd >= equityApprox * (protPct / 100);
    return {
      todayRealizedPnlUsd,
      todayTradesCount: todayTrades.length,
      dailyProfitLocked,
    };
  }

  private computeMetrics(): ScalpFrequencyMetrics {
    const realized = this.state.trades.reduce((a, t) => a + t.netPnlUsd, 0);
    const unrealized = this.state.positions.reduce((a, p) => a + p.unrealizedPnlUsd, 0);
    const equity = this.state.startingCapitalUsd + realized + unrealized;
    if (equity > this.state.peakEquityUsd) this.state.peakEquityUsd = equity;
    const peak = Math.max(this.state.startingCapitalUsd, this.state.peakEquityUsd);
    const ddUsd = Math.max(0, peak - equity);
    const ddPct = peak > 0 ? (ddUsd / peak) * 100 : 0;
    const sorted = [...this.state.trades].sort((a, b) => a.exitTime - b.exitTime);
    const firstTime = sorted[0]?.entryTime ?? Date.now() - 3600_000;
    const lastTime = sorted[sorted.length - 1]?.exitTime ?? Date.now();

    return computeScalpFrequencyMetrics({
      startingBalanceUsd: this.state.startingCapitalUsd,
      endingBalanceUsd: equity,
      buyAndHoldReturnPct: 0,
      trades: sorted,
      barReturns: [],
      candleCount: Math.max(1, this.state.runtime.cyclesCompleted),
      interval: this.state.runtime.interval,
      idleBars: Math.max(0, this.state.runtime.cyclesCompleted - this.state.positions.length),
      maxDrawdownPct: ddPct,
      maxDrawdownUsd: ddUsd,
      rejections: this.state.rejections,
      spanMs: Math.max(24 * 60 * 60 * 1000, lastTime - firstTime),
    });
  }

  // Returns the newest persisted PAPER trade records for server-side read-only reports.
  // Public state intentionally exposes a smaller slice for dashboard payload size.
  getTradeHistory(limit = 500): ScalpTradeRecord[] {
    const boundedLimit = Math.max(0, Math.min(500, Math.floor(limit)));
    return this.state.trades.slice(0, boundedLimit);
  }

  getState(): ScalpPaperState {
    const today = this.computeTodayStats();
    return {
      config: this.state.config,
      makerConfig: this.state.makerConfig,
      configVersions: this.state.configVersions.slice(-30),
      runtime: this.state.runtime,
      metrics: this.computeMetrics(),
      makerStats: finalizeMakerStats(this.state.makerStats, this.state.fillRatios, this.state.barsToFillList),
      executionRejections: this.state.executionRejections,
      todayRealizedPnlUsd: today.todayRealizedPnlUsd,
      todayTradesCount: today.todayTradesCount,
      dailyProfitLocked: today.dailyProfitLocked,
      pendingOrders: this.state.pendingOrders,
      positions: this.state.positions,
      trades: this.state.trades.slice(0, 150),
      latestDecisions: this.state.latestDecisions,
      lastComparison: this.state.lastComparison,
      lastOptimization: this.state.lastOptimization,
      lastMatrix: this.state.lastMatrix,
      lastExecutionReport: this.state.lastExecutionReport,
      lastExecutionMatrix: this.state.lastExecutionMatrix,
      events: this.state.events.slice(0, 80),
      liveModeLocked: true,
      updatedAt: this.state.updatedAt,
    };
  }

  setAutoEnabled(enabled: boolean): ScalpPaperState {
    this.state.runtime.autoEnabled = enabled;
    this.state.runtime.lastTickStatus = enabled
      ? `Running — monitoring closed ${this.state.runtime.interval} candles (PAPER only)`
      : 'Paused by user';
    this.logEvent('CONTROL', `Frequent/Scalp PAPER runner ${enabled ? 'enabled' : 'paused'}.`);
    this.saveState();
    return this.getState();
  }

  setIntervalValue(interval: ScalpInterval): ScalpPaperState {
    if (!['1m', '3m', '5m', '15m'].includes(interval)) {
      throw new Error('Supported scalp intervals are 1m, 3m, 5m, or 15m.');
    }
    this.state.runtime.interval = interval;
    this.logEvent('CONTROL', `Switched scalp interval to ${interval}.`);
    this.saveState();
    return this.getState();
  }

  updateConfig(patch: Partial<ScalpConfig>): ScalpPaperState {
    const prev = cloneScalpConfig(this.state.config);
    const next = createDefaultScalpConfig({
      ...prev,
      ...patch,
      enabledStyles: { ...prev.enabledStyles, ...(patch.enabledStyles ?? {}) },
      costs: { ...prev.costs, ...(patch.costs ?? {}) },
      filters: { ...prev.filters, ...(patch.filters ?? {}) },
      risk: {
        ...prev.risk,
        ...(patch.risk ?? {}),
        // Never allow loosening hard drawdown or daily loss caps silently beyond safe limits
        dailyLossLimitPct: Math.min(3.0, Math.max(0.25, patch.risk?.dailyLossLimitPct ?? prev.risk.dailyLossLimitPct)),
        maxDrawdownPct: Math.min(12.0, Math.max(2.0, patch.risk?.maxDrawdownPct ?? prev.risk.maxDrawdownPct)),
        riskPerTradePct: Math.min(1.0, Math.max(0.05, patch.risk?.riskPerTradePct ?? prev.risk.riskPerTradePct)),
      },
    });
    next.targetNetProfitPct = Math.max(0.05, Math.min(1.5, Number(next.targetNetProfitPct) || 0.2));
    next.version = prev.version + 1;
    this.state.config = next;
    // Immutable config version snapshot
    this.state.configVersions.push(cloneScalpConfig(next));
    if (this.state.configVersions.length > 30) {
      this.state.configVersions = this.state.configVersions.slice(-30);
    }
    this.logEvent(
      'CONTROL',
      `Updated scalp config v${next.version}: ${next.costs.executionMode}, +${next.targetNetProfitPct.toFixed(2)}% net target.`
    );
    this.saveState();
    return this.getState();
  }

  private getFeeRates(): { feeRate: number; slipRate: number; halfSpreadRate: number; impactRate: number } {
    const c = this.state.config.costs;
    const feeRate = (c.executionMode === 'maker_limit' ? c.makerFeeBps : c.takerFeeBps) / 10_000;
    const slipRate = (c.executionMode === 'maker_limit' ? c.makerSlippageBps : c.takerSlippageBps) / 10_000;
    const halfSpreadRate = c.spreadBps / 10_000 / 2;
    return { feeRate, slipRate, halfSpreadRate, impactRate: slipRate + halfSpreadRate };
  }

  async closePosition(
    positionId: string,
    reason: ScalpTradeRecord['exitReason'],
    explicitPrice?: number
  ): Promise<ScalpTradeRecord> {
    const idx = this.state.positions.findIndex((p) => p.id === positionId);
    if (idx === -1) throw new Error('Scalp paper position not found.');
    const pos = this.state.positions[idx];
    const rawPrice =
      explicitPrice && explicitPrice > 0
        ? explicitPrice
        : (await this.fetchTickerFn(pos.symbol, true)).price;

    const useMakerTpExit =
      reason === 'TAKE_PROFIT' &&
      this.state.makerConfig.enabled &&
      pos.executionMode === 'maker_limit';
    const isEmergencyTaker =
      !useMakerTpExit &&
      this.state.makerConfig.enabled &&
      pos.executionMode === 'maker_limit';
    const { feeRate, slipRate, halfSpreadRate, impactRate } = this.getFeeRates();
    const exitFeeRate = isEmergencyTaker
      ? this.state.makerConfig.emergencyExitFeeBps / 10_000
      : useMakerTpExit
        ? this.state.config.costs.makerFeeBps / 10_000
        : feeRate;
    const exitSlipRate = isEmergencyTaker
      ? this.state.makerConfig.emergencyExitSlippageBps / 10_000
      : useMakerTpExit
        ? 0
        : slipRate;
    const exitHalfSpread = useMakerTpExit ? 0 : halfSpreadRate;
    const exitImpactRate = useMakerTpExit ? 0 : exitSlipRate + exitHalfSpread;

    const exitPrice = pos.side === 'LONG' ? rawPrice * (1 - exitImpactRate) : rawPrice * (1 + exitImpactRate);
    const exitFeeUsd = pos.quantity * exitPrice * exitFeeRate;
    const exitSlipUsd = rawPrice * exitSlipRate * pos.quantity;
    const exitSpreadUsd = rawPrice * exitHalfSpread * pos.quantity;

    const nowMs = Date.now();
    const holdMinutes = Math.max(0.5, (nowMs - pos.entryTime) / 60_000);
    const fundingPeriods = holdMinutes / (8 * 60);
    const fundingRate8h = this.state.config.costs.fundingRate8hBps / 10_000;
    const fundingUsd =
      pos.notionalUsd * computeSignedFundingFraction(fundingRate8h, fundingPeriods, pos.side);

    const adverseSelectionUsd = pos.adverseSelectionUsd ?? 0;
    const grossPnlUsd =
      pos.side === 'LONG' ? (rawPrice - pos.entryPrice) * pos.quantity : (pos.entryPrice - rawPrice) * pos.quantity;
    const feesUsd = pos.entryFeeUsd + exitFeeUsd;
    const spreadUsd = pos.entrySpreadUsd + exitSpreadUsd;
    const slippageUsd = pos.entrySlippageUsd + exitSlipUsd;
    const netPnlUsd =
      (pos.side === 'LONG' ? (exitPrice - pos.entryPrice) * pos.quantity : (pos.entryPrice - exitPrice) * pos.quantity) -
      feesUsd -
      fundingUsd -
      adverseSelectionUsd;

    if (useMakerTpExit) this.state.makerStats.makerTpExits += 1;
    else if (isEmergencyTaker) this.state.makerStats.emergencyTakerExits += 1;
    this.state.makerStats.totalAdverseSelectionUsd += adverseSelectionUsd;

    const executionModel: ScalpTradeRecord['executionModel'] =
      pos.executionMode === 'maker_limit'
        ? this.state.makerConfig.enabled
          ? 'realistic_maker_limit_sim'
          : 'naive_touch_baseline'
        : 'taker_market_sim';

    const trade: ScalpTradeRecord = {
      id: `spt_${crypto.randomUUID().slice(0, 10)}`,
      symbol: pos.symbol,
      interval: pos.interval,
      style: pos.style,
      entryRegime: pos.entryRegime,
      side: pos.side,
      executionMode: pos.executionMode,
      executionModel,
      marketType: 'usd_m_perpetual',
      entryTime: pos.entryTime,
      exitTime: nowMs,
      utcDay: new Date(nowMs).toISOString().slice(0, 10),
      entryRawPrice: pos.entryPrice,
      exitRawPrice: rawPrice,
      entryPrice: pos.entryPrice,
      exitPrice,
      quantity: pos.quantity,
      notionalUsd: pos.notionalUsd,
      grossPnlUsd,
      entryFeeUsd: pos.entryFeeUsd,
      exitFeeUsd,
      feesUsd,
      spreadUsd,
      slippageUsd,
      fundingUsd,
      fundingSource: 'estimated_fallback',
      adverseSelectionUsd,
      entryWasMaker: pos.entryWasMaker ?? pos.executionMode === 'maker_limit',
      exitWasMaker: useMakerTpExit,
      netPnlUsd,
      returnPct: pos.notionalUsd > 0 ? (netPnlUsd / pos.notionalUsd) * 100 : 0,
      targetNetProfitPct: pos.targetNetProfitPct,
      barsHeld: Math.max(1, Math.round((nowMs - pos.entryTime) / INTERVAL_MS[pos.interval])),
      holdMinutes,
      exitReason: reason,
    };

    this.state.positions.splice(idx, 1);
    this.state.trades.unshift(trade);
    if (this.state.trades.length > 500) this.state.trades.length = 500;

    if (netPnlUsd <= 0) {
      this.state.runtime.consecutiveLosses += 1;
      if (this.state.runtime.consecutiveLosses >= this.state.config.risk.consecutiveLossesForCooldown) {
        const cooldownMs = this.state.config.risk.cooldownBarsAfterLosses * INTERVAL_MS[this.state.runtime.interval];
        this.state.runtime.cooldownUntilMs = nowMs + cooldownMs;
        this.state.runtime.consecutiveLosses = 0;
        this.logEvent('COOLDOWN', `Cooldown engaged for ${Math.round(cooldownMs / 60_000)}m after consecutive losses.`);
      }
    } else {
      this.state.runtime.consecutiveLosses = 0;
    }

    this.logEvent(
      'ORDER_CLOSED',
      `Closed ${pos.side} ${pos.symbol} (${reason}, ${pos.style}) net ${netPnlUsd >= 0 ? '+' : ''}$${netPnlUsd.toFixed(2)} (${trade.returnPct >= 0 ? '+' : ''}${trade.returnPct.toFixed(2)}%).`,
      pos.symbol
    );
    this.saveState();
    return trade;
  }

  async runTick(): Promise<{ status: string; evaluated: number; actions: string[] }> {
    if (this.isTicking) {
      return { status: 'Skipped — scalp tick already in progress', evaluated: 0, actions: [] };
    }
    this.isTicking = true;
    const actions: string[] = [];
    let evaluated = 0;

    try {
      const nowMs = Date.now();
      const cfg = this.state.config;
      const interval = this.state.runtime.interval;

      // 1. Mark-to-market & exit management (SL / TP / TIME_STOP)
      for (const pos of [...this.state.positions]) {
        try {
          const ticker = await this.fetchTickerFn(pos.symbol, true);
          const p = ticker.price;
          pos.currentPrice = p;
          const rawPnl =
            pos.side === 'LONG' ? (p - pos.entryPrice) * pos.quantity : (pos.entryPrice - p) * pos.quantity;
          pos.unrealizedPnlUsd = rawPnl - pos.entryFeeUsd;
          pos.unrealizedPnlPct = pos.notionalUsd > 0 ? (pos.unrealizedPnlUsd / pos.notionalUsd) * 100 : 0;
          pos.lastUpdated = nowMs;

          const hitSl =
            (pos.side === 'LONG' && p <= pos.stopLossPrice) ||
            (pos.side === 'SHORT' && p >= pos.stopLossPrice);
          const hitTp =
            (pos.side === 'LONG' && p >= pos.takeProfitPrice) ||
            (pos.side === 'SHORT' && p <= pos.takeProfitPrice);
          const maxHoldMs = cfg.maxHoldBars * INTERVAL_MS[pos.interval];
          const timeExpired = nowMs - pos.entryTime >= maxHoldMs;

          if (hitSl) {
            await this.closePosition(pos.id, 'STOP_LOSS', p);
            actions.push(`Closed ${pos.side} ${pos.symbol} STOP_LOSS`);
          } else if (hitTp && !(this.state.makerConfig.enabled && pos.executionMode === 'maker_limit')) {
            await this.closePosition(pos.id, 'TAKE_PROFIT', p);
            actions.push(`Closed ${pos.side} ${pos.symbol} TAKE_PROFIT`);
          } else if (timeExpired) {
            await this.closePosition(pos.id, 'TIME_STOP', p);
            actions.push(`Closed ${pos.side} ${pos.symbol} TIME_STOP`);
          }
        } catch (err) {
          this.logEvent('ERROR', `Ticker error on ${pos.symbol}: ${err instanceof Error ? err.message : String(err)}`, pos.symbol);
        }
      }

      // 2. Portfolio safety checks
      const realizedAll = this.state.trades.reduce((a, t) => a + t.netPnlUsd, 0);
      const unrealizedAll = this.state.positions.reduce((a, p) => a + p.unrealizedPnlUsd, 0);
      const equityNow = Math.max(100, this.state.startingCapitalUsd + realizedAll + unrealizedAll);
      if (equityNow > this.state.peakEquityUsd) this.state.peakEquityUsd = equityNow;
      const ddPct =
        this.state.peakEquityUsd > 0
          ? Math.max(0, ((this.state.peakEquityUsd - equityNow) / this.state.peakEquityUsd) * 100)
          : 0;
      const today = this.computeTodayStats();

      if (ddPct >= cfg.risk.maxDrawdownPct) {
        this.state.runtime.emergencyPaused = true;
        this.state.runtime.pauseReason = `Scalp max drawdown breaker (${ddPct.toFixed(2)}% >= ${cfg.risk.maxDrawdownPct}%).`;
        this.state.rejections.drawdownBreaker += 1;
        this.logEvent('CIRCUIT_BREAKER', this.state.runtime.pauseReason);
      }

      const dailyLossLimitUsd = equityNow * (cfg.risk.dailyLossLimitPct / 100);
      const dailyLossHalted = today.todayRealizedPnlUsd <= -dailyLossLimitUsd;
      const inCooldown =
        this.state.runtime.cooldownUntilMs !== null && nowMs < this.state.runtime.cooldownUntilMs;

      // 3. Evaluate monitored symbols on completed short-horizon candles
      for (const symbol of this.state.runtime.symbols) {
        evaluated += 1;
        try {
          const klines = await this.fetchKlinesFn(symbol, interval, 220, true);
          assertPerpetualMarketData(klines.marketType, `ScalpPaperStore.runTick(${symbol} ${interval})`);
          const closed: OhlcvCandle[] = klines.candles.filter((c) => c.closed);
          if (closed.length < 60) continue;

          const lastIdx = closed.length - 1;
          const lastBar = closed[lastIdx];
          const ind = buildScalpIndicators(closed, cfg.filters.vwapWindow);
          const volSma = ind.volSma20[lastIdx] ?? lastBar.volume;
          const barVolRatio = volSma > 0 ? lastBar.volume / volSma : 1;
          const barKey = `${symbol}:${interval}:${lastBar.closeTime}`;
          const isNewClosedBar = !this.state.evaluatedCandleKeys.includes(barKey);
          let closedSymbolThisBar = false;

          // 3a. Realistic maker TP check for existing open position on newly closed bar
          const openPos = this.state.positions.find((p) => p.symbol === symbol);
          if (openPos && isNewClosedBar && this.state.makerConfig.enabled && openPos.executionMode === 'maker_limit') {
            const makerTpFilled = doesMakerTpFill({
              side: openPos.side,
              tpPrice: openPos.takeProfitPrice,
              bar: lastBar,
              volumeRatio: barVolRatio,
              cfg: this.state.makerConfig,
            });
            if (makerTpFilled) {
              await this.closePosition(openPos.id, 'TAKE_PROFIT', openPos.takeProfitPrice);
              actions.push(`Maker TP filled ${openPos.side} ${symbol}`);
              closedSymbolThisBar = true;
            }
          }

          // 3b. Advance any resting pending maker order strictly once per closed bar (skip if closed this bar)
          const pendingIdx = this.state.pendingOrders.findIndex((o) => o.symbol === symbol);
          if (pendingIdx !== -1 && isNewClosedBar && !closedSymbolThisBar) {
            const pending = this.state.pendingOrders[pendingIdx];
            pending.ageBars += 1;
            const sim = simulateMakerOrderBar({
              order: pending,
              bar: lastBar,
              volumeRatio: barVolRatio,
              cfg: this.state.makerConfig,
            });
            if (sim.outcome === 'FULL' || sim.outcome === 'PARTIAL') {
              const requestedNotional = pending.requestedNotionalUsd ?? pending.targetNotionalUsd;
              const openNotional = this.state.positions.reduce((a, p) => a + p.notionalUsd, 0);
              const cashAvail = Math.max(0, equityNow - openNotional);
              const incNotional = Math.min(cashAvail * 0.95, pending.targetNotionalUsd * sim.fillFraction);
              const remainingNotionalUsd = Math.max(0, requestedNotional - incNotional);
              if (incNotional >= 15 && !this.state.positions.some((p) => p.symbol === symbol)) {
                const makerFeeRate = cfg.costs.makerFeeBps / 10_000;
                const fillPrice = sim.fillPrice;
                const qty = incNotional / fillPrice;
                const entryFeeUsd = incNotional * makerFeeRate;
                const adverseSelectionUsd = incNotional * (sim.adverseSelectionBps / 10_000);
                const tpFrac = pending.targetGrossPct / 100;
                const slFrac = pending.stopGrossPct / 100;
                const fillRatio = requestedNotional > 0 ? incNotional / requestedNotional : 1;

                const pos: ScalpPaperPosition = {
                  id: `spp_${crypto.randomUUID().slice(0, 10)}`,
                  idempotencyKey: pending.idempotencyKey,
                  symbol,
                  interval,
                  style: pending.style,
                  entryRegime: pending.entryRegime,
                  side: pending.side,
                  executionMode: 'maker_limit',
                  entryTime: Date.now(),
                  entryPrice: fillPrice,
                  currentPrice: lastBar.close,
                  quantity: qty,
                  notionalUsd: incNotional,
                  stopLossPrice:
                    pending.side === 'LONG' ? Math.max(fillPrice * 0.05, fillPrice * (1 - slFrac)) : fillPrice * (1 + slFrac),
                  takeProfitPrice:
                    pending.side === 'LONG' ? fillPrice * (1 + tpFrac) : Math.max(fillPrice * 0.05, fillPrice * (1 - tpFrac)),
                  targetNetProfitPct: pending.targetNetProfitPct,
                  entryFeeUsd,
                  entrySpreadUsd: 0,
                  entrySlippageUsd: 0,
                  adverseSelectionUsd,
                  entryWasMaker: true,
                  unrealizedPnlUsd: -entryFeeUsd - adverseSelectionUsd,
                  unrealizedPnlPct: (-(entryFeeUsd + adverseSelectionUsd) / incNotional) * 100,
                  lastUpdated: Date.now(),
                };
                this.state.positions.unshift(pos);
                this.state.executedIdempotencyKeys.push(pending.idempotencyKey);
                if (this.state.executedIdempotencyKeys.length > 1000) {
                  this.state.executedIdempotencyKeys = this.state.executedIdempotencyKeys.slice(-1000);
                }
                this.state.fillRatios.push(fillRatio);
                if (this.state.fillRatios.length > 300) this.state.fillRatios = this.state.fillRatios.slice(-300);
                this.state.barsToFillList.push(pending.ageBars);
                if (this.state.barsToFillList.length > 300) this.state.barsToFillList = this.state.barsToFillList.slice(-300);
                if (sim.outcome === 'FULL') {
                  this.state.makerStats.fullFills += 1;
                } else {
                  this.state.makerStats.partialFills += 1;
                }
                if (remainingNotionalUsd > 0.01) {
                  this.state.makerStats.partialRemaindersCancelled =
                    (this.state.makerStats.partialRemaindersCancelled ?? 0) + 1;
                  this.state.makerStats.totalRemainderCancelledUsd =
                    (this.state.makerStats.totalRemainderCancelledUsd ?? 0) + remainingNotionalUsd;
                }
                actions.push(`Filled ${sim.outcome} maker ${pending.side} ${symbol} @ ${fillPrice.toFixed(2)}`);
                this.logEvent(
                  'ORDER_OPENED',
                  remainingNotionalUsd > 0.01
                    ? `${sim.reason} (remainder $${remainingNotionalUsd.toFixed(2)} cancelled)`
                    : `${sim.reason}`,
                  symbol
                );
              } else {
                this.state.makerStats.cancelledOrders += 1;
                this.state.makerStats.missedFills += 1;
                if (sim.outcome === 'PARTIAL') {
                  this.state.makerStats.partialRemaindersCancelled =
                    (this.state.makerStats.partialRemaindersCancelled ?? 0) + 1;
                  this.state.makerStats.totalRemainderCancelledUsd =
                    (this.state.makerStats.totalRemainderCancelledUsd ?? 0) + requestedNotional;
                }
              }
              this.state.pendingOrders.splice(pendingIdx, 1);
            } else if (sim.outcome === 'EXPIRED') {
              this.state.makerStats.expiredOrders += 1;
              this.state.makerStats.missedFills += 1;
              this.state.pendingOrders.splice(pendingIdx, 1);
              this.logEvent('FILTER_REJECT', sim.reason, symbol);
            } else if (sim.outcome === 'CANCELLED') {
              this.state.makerStats.cancelledOrders += 1;
              this.state.makerStats.missedFills += 1;
              this.state.pendingOrders.splice(pendingIdx, 1);
              this.logEvent('FILTER_REJECT', sim.reason, symbol);
            } else if (sim.outcome === 'REPLACED' && sim.newLimitPrice) {
              pending.limitPrice = sim.newLimitPrice;
              pending.replacements += 1;
              this.state.makerStats.replacedOrders += 1;
              this.logEvent('CONTROL', sim.reason, symbol);
            }
          }

          const evalRes = evaluateScalpBar({
            candles: closed,
            ind,
            idx: lastIdx,
            interval,
            cfg,
          });

          this.state.latestDecisions[symbol] = {
            symbol,
            interval,
            timestamp: lastBar.closeTime,
            regime: evalRes.regime,
            vwap: evalRes.vwap,
            vwapZScore: evalRes.vwapZ,
            atrPct: evalRes.atrPct,
            volumeRatio: evalRes.volumeRatio,
            rangePct: evalRes.rangePct,
            selectedStyle: evalRes.candidate?.style ?? null,
            signal: evalRes.candidate?.side ?? 'FLAT',
            status: evalRes.reason,
            costBreakdown: evalRes.costBreakdown,
          };

          if (!isNewClosedBar) continue;
          this.state.evaluatedCandleKeys.push(barKey);
          if (this.state.evaluatedCandleKeys.length > 600) {
            this.state.evaluatedCandleKeys = this.state.evaluatedCandleKeys.slice(-600);
          }

          if (closedSymbolThisBar) continue;
          if (this.state.runtime.emergencyPaused) continue;
          if (dailyLossHalted) {
            this.state.rejections.dailyLossLimit += 1;
            this.state.executionRejections.dailyLossLimit += 1;
            continue;
          }
          if (today.dailyProfitLocked) {
            this.state.rejections.dailyProfitLock += 1;
            this.state.executionRejections.dailyProfitLock += 1;
            continue;
          }
          if (inCooldown) {
            this.state.rejections.cooldown += 1;
            this.state.executionRejections.cooldown += 1;
            continue;
          }
          if (today.todayTradesCount >= cfg.risk.maxTradesPerDay) {
            this.state.rejections.frequencyCap += 1;
            this.state.executionRejections.frequencyCap += 1;
            continue;
          }

          if (!evalRes.candidate) {
            if (evalRes.rejectType) {
              this.state.rejections[evalRes.rejectType] += 1;
              if (evalRes.rejectType === 'costGate') this.state.executionRejections.costGate += 1;
              else if (evalRes.rejectType === 'liquiditySpread') this.state.executionRejections.liquiditySpread += 1;
              else if (evalRes.rejectType === 'volatility') this.state.executionRejections.volatility += 1;
              else this.state.executionRejections.noSignal += 1;
            }
            if (evalRes.rejectType === 'costGate' || evalRes.rejectType === 'liquiditySpread') {
              this.logEvent('FILTER_REJECT', evalRes.reason, symbol);
            }
            continue;
          }

          const existing = this.state.positions.find((p) => p.symbol === symbol);
          const hasPending = this.state.pendingOrders.some((o) => o.symbol === symbol);
          if (existing || hasPending) continue;
          if (this.state.positions.length + this.state.pendingOrders.length >= cfg.risk.maxConcurrentPositions) continue;

          const cand = evalRes.candidate;
          const sameSideCount =
            this.state.positions.filter((p) => p.side === cand.side).length +
            this.state.pendingOrders.filter((o) => o.side === cand.side).length;
          if (sameSideCount >= cfg.risk.maxCorrelationExposure) continue;

          // 3c. Entry quality gates: causal HTF bias, momentum exhaustion, false breakout
          const htf = computeCausalHtfTrend(closed, lastIdx, interval);
          const htfConflicts =
            (cand.style === 'short_momentum' || cand.style === 'micro_trend' || cand.style === 'ema_pullback') &&
            ((cand.side === 'LONG' && htf.bias === 'BEAR') || (cand.side === 'SHORT' && htf.bias === 'BULL'));
          if (htfConflicts) {
            this.state.executionRejections.htfFilter += 1;
            this.state.rejections.noSignal += 1;
            this.state.latestDecisions[symbol].status = `Rejected by HTF ${htf.bias} bias against ${cand.side} (${cand.style}).`;
            this.logEvent('FILTER_REJECT', this.state.latestDecisions[symbol].status, symbol);
            continue;
          }

          const hz = detectEntryQualityHazard({
            candles: closed,
            ind,
            idx: lastIdx,
            side: cand.side,
            style: cand.style,
          });
          if (hz.hazard) {
            this.state.executionRejections[hz.hazard] += 1;
            this.state.rejections.noSignal += 1;
            this.state.latestDecisions[symbol].status = hz.reason;
            this.logEvent('FILTER_REJECT', hz.reason, symbol);
            continue;
          }

          // 3d. Pre-trade Net Expectancy Engine
          const pastRealistic = this.state.trades as RealisticScalpTradeRecord[];
          const exp = evaluateNetExpectancy({
            candidate: cand,
            interval,
            cfg,
            makerCfg: this.state.makerConfig,
            pastTrades: pastRealistic,
            asOfTimeMs: closed[lastIdx].closeTime,
            minConfidence: 0.48,
          });
          if (!exp.allowed) {
            if (exp.reason.includes('Low confidence')) this.state.executionRejections.lowConfidence += 1;
            else if (exp.reason.includes('cost ratio') || exp.reason.includes('R:R')) this.state.executionRejections.costGate += 1;
            else this.state.executionRejections.negativeExpectancy += 1;
            this.state.rejections.costGate += 1;
            this.state.latestDecisions[symbol].status = `Expectancy block: ${exp.reason}`;
            this.logEvent('FILTER_REJECT', `Expectancy block: ${exp.reason}`, symbol);
            continue;
          }

          const idemKey = `${symbol}:${interval}:${lastBar.closeTime}:${cand.side}`;
          if (this.state.executedIdempotencyKeys.includes(idemKey)) continue;

          const ticker = await this.fetchTickerFn(symbol, true);
          const rawPrice = ticker.price;
          const openNotional =
            this.state.positions.reduce((a, p) => a + p.notionalUsd, 0) +
            this.state.pendingOrders.reduce((a, o) => a + o.targetNotionalUsd, 0);
          const cashAvail = Math.max(0, equityNow - openNotional);
          const remainingExp = Math.max(0, equityNow * (cfg.risk.maxTotalExposurePct / 100) - openNotional);
          const slFrac = Math.max(0.001, cand.stopGrossPct / 100);
          const volScale = evalRes.atrPct > 0.6 ? Math.max(0.5, 0.6 / evalRes.atrPct) : 1.0;
          const riskSized = (equityNow * ((cfg.risk.riskPerTradePct * volScale) / 100)) / slFrac;
          const maxSingle = equityNow * (cfg.risk.maxPositionPct / 100);
          const notionalUsd = Math.min(cashAvail * 0.95, remainingExp, maxSingle, riskSized);
          if (notionalUsd < 20) continue;

          if (this.state.makerConfig.enabled && cfg.costs.executionMode === 'maker_limit') {
            const limitPrice = computeMakerLimitPrice(lastBar.close, cand.side, this.state.makerConfig);
            const atrVal = ind.atr10[lastIdx] ?? lastBar.close * 0.002;
            const order: PendingMakerOrder = {
              id: `pmo_${crypto.randomUUID().slice(0, 10)}`,
              idempotencyKey: idemKey,
              symbol,
              interval,
              style: cand.style,
              entryRegime: evalRes.regime,
              side: cand.side,
              limitPrice,
              targetNotionalUsd: notionalUsd,
              requestedNotionalUsd: notionalUsd,
              remainingNotionalUsd: notionalUsd,
              partialFillCount: 0,
              filledNotionalUsd: 0,
              filledQty: 0,
              targetGrossPct: cand.targetGrossPct,
              stopGrossPct: cand.stopGrossPct,
              targetNetProfitPct: cfg.targetNetProfitPct,
              createdAtBarTime: lastBar.closeTime,
              createdAtMs: Date.now(),
              ageBars: 0,
              replacements: 0,
              signalAtr: atrVal,
              confidence: cand.confidence,
              expectedNetEdgePct: exp.expectedNetPnlPct,
            };
            this.state.pendingOrders.unshift(order);
            this.state.makerStats.ordersSubmitted += 1;
            actions.push(`Posted maker limit ${cand.side} ${symbol} @ ${limitPrice.toFixed(2)} (exp +${exp.expectedNetPnlPct.toFixed(3)}%)`);
            this.logEvent(
              'CONTROL',
              `Posted resting maker limit ${cand.side} ${symbol} $${notionalUsd.toFixed(0)} @ ${limitPrice.toFixed(2)} (${cand.style}, exp net +${exp.expectedNetPnlPct.toFixed(3)}%).`,
              symbol
            );
          } else {
            const { feeRate, slipRate, halfSpreadRate, impactRate } = this.getFeeRates();
            const entryPrice = cand.side === 'LONG' ? rawPrice * (1 + impactRate) : rawPrice * (1 - impactRate);
            const quantity = notionalUsd / entryPrice;
            const entryFeeUsd = notionalUsd * feeRate;
            const entrySlipUsd = rawPrice * slipRate * quantity;
            const entrySpreadUsd = rawPrice * halfSpreadRate * quantity;
            const tpFrac = cand.targetGrossPct / 100;
            const pos: ScalpPaperPosition = {
              id: `spp_${crypto.randomUUID().slice(0, 10)}`,
              idempotencyKey: idemKey,
              symbol,
              interval,
              style: cand.style,
              entryRegime: evalRes.regime,
              side: cand.side,
              executionMode: cfg.costs.executionMode,
              entryTime: Date.now(),
              entryPrice,
              currentPrice: rawPrice,
              quantity,
              notionalUsd,
              stopLossPrice:
                cand.side === 'LONG' ? Math.max(rawPrice * 0.05, rawPrice * (1 - slFrac)) : rawPrice * (1 + slFrac),
              takeProfitPrice:
                cand.side === 'LONG' ? rawPrice * (1 + tpFrac) : Math.max(rawPrice * 0.05, rawPrice * (1 - tpFrac)),
              targetNetProfitPct: cfg.targetNetProfitPct,
              entryFeeUsd,
              entrySpreadUsd,
              entrySlippageUsd: entrySlipUsd,
              adverseSelectionUsd: 0,
              entryWasMaker: false,
              unrealizedPnlUsd: -entryFeeUsd,
              unrealizedPnlPct: (-entryFeeUsd / notionalUsd) * 100,
              lastUpdated: Date.now(),
            };
            this.state.positions.unshift(pos);
            this.state.executedIdempotencyKeys.push(idemKey);
            if (this.state.executedIdempotencyKeys.length > 1000) {
              this.state.executedIdempotencyKeys = this.state.executedIdempotencyKeys.slice(-1000);
            }
            actions.push(`Opened ${cand.side} ${symbol} via ${cand.style} (+${cfg.targetNetProfitPct.toFixed(2)}% net TP)`);
            this.logEvent(
              'ORDER_OPENED',
              `Opened ${cand.side} ${symbol} $${notionalUsd.toFixed(0)} (${cand.style}, ${cfg.costs.executionMode}, TP +${cfg.targetNetProfitPct.toFixed(2)}% net).`,
              symbol
            );
          }
        } catch (err) {
          const msg = `${symbol}: ${err instanceof Error ? err.message : String(err)}`;
          this.state.runtime.lastError = msg;
          this.logEvent('ERROR', msg, symbol);
        }
      }

      this.state.runtime.lastTickAt = Date.now();
      this.state.runtime.cyclesCompleted += 1;
      this.state.runtime.lastTickStatus =
        actions.length > 0
          ? actions[0]
          : `Evaluated ${evaluated} assets (${interval}, ${cfg.costs.executionMode}) — PAPER mode.`;
      this.saveState();
      return { status: this.state.runtime.lastTickStatus, evaluated, actions };
    } finally {
      this.isTicking = false;
    }
  }

  async runComparisonBacktest(
    symbolRaw: string,
    interval: ScalpInterval,
    limit = 900,
    configOverride?: Partial<ScalpConfig>
  ): Promise<ScalpComparisonReport> {
    const symbol = normalizeSymbol(symbolRaw);
    const klines = await this.fetchKlinesFn(symbol, interval, Math.max(220, Math.min(1000, limit)));
    assertPerpetualMarketData(klines.marketType, `runComparisonBacktest(${symbol} ${interval})`);
    const fut = klines as Partial<FuturesKlinesResponse>;
    const cfg = configOverride
      ? createDefaultScalpConfig({
          ...this.state.config,
          ...configOverride,
          costs: { ...this.state.config.costs, ...(configOverride.costs ?? {}) },
          enabledStyles: { ...this.state.config.enabledStyles, ...(configOverride.enabledStyles ?? {}) },
          filters: { ...this.state.config.filters, ...(configOverride.filters ?? {}) },
        })
      : this.state.config;
    const report = runScalpComparison({
      symbol,
      interval,
      source: klines.source,
      marketType: klines.marketType,
      candles: klines.candles,
      fundingHistory: fut.fundingHistory,
      fundingHistoryStatus: fut.fundingHistoryStatus,
      fundingHistoryNote: fut.fundingHistoryNote,
      config: cfg,
      adaptiveBaseConfig: this.getAdaptiveConfig?.(),
      startingBalanceUsd: this.state.startingCapitalUsd,
    });
    this.state.lastComparison = report;
    this.saveState();
    return report;
  }

  async runOptimization(symbolRaw: string, interval: ScalpInterval, limit = 900): Promise<ScalpOptimizationReport> {
    const symbol = normalizeSymbol(symbolRaw);
    const klines = await this.fetchKlinesFn(symbol, interval, Math.max(220, Math.min(1000, limit)));
    assertPerpetualMarketData(klines.marketType, `runOptimization(${symbol} ${interval})`);
    const report = runScalpTargetOptimization({
      symbol,
      interval,
      source: klines.source,
      candles: klines.candles,
      baseConfig: this.state.config,
      startingBalanceUsd: this.state.startingCapitalUsd,
    });
    this.state.lastOptimization = report;
    this.saveState();
    return report;
  }

  async runMatrix(
    symbols = this.state.runtime.symbols,
    intervals: ScalpInterval[] = ['1m', '3m', '5m', '15m'],
    limit = 800
  ): Promise<ScalpMatrixReport> {
    const report = await runScalpMatrix({
      symbols,
      intervals,
      config: this.state.config,
      startingBalanceUsd: this.state.startingCapitalUsd,
      limit: Math.max(220, Math.min(1000, limit)),
      fetchKlinesFn: this.fetchKlinesFn,
    });
    this.state.lastMatrix = report;
    this.saveState();
    return report;
  }

  async runExecutionOptimization(
    symbolRaw: string,
    interval: ScalpInterval,
    limit = 1000
  ): Promise<ExecutionOptimizationReport> {
    const symbol = normalizeSymbol(symbolRaw);
    const klines = await this.fetchKlinesFn(symbol, interval, Math.max(280, Math.min(1000, limit)));
    assertPerpetualMarketData(klines.marketType, `runExecutionOptimization(${symbol} ${interval})`);
    const fut = klines as Partial<FuturesKlinesResponse>;
    const report = runExecutionOptimizationSuite({
      symbol,
      interval,
      source: klines.source,
      marketType: klines.marketType,
      candles: klines.candles,
      fundingHistory: fut.fundingHistory,
      fundingHistoryStatus: fut.fundingHistoryStatus,
      fundingHistoryNote: fut.fundingHistoryNote,
      baseConfig: this.state.config,
      makerConfig: this.state.makerConfig,
      adaptiveConfig: this.getAdaptiveConfig?.(),
      startingBalanceUsd: this.state.startingCapitalUsd,
    });
    this.state.lastExecutionReport = report;
    this.logEvent(
      'CONTROL',
      `Execution audit ${symbol} ${interval}: ${report.verdict} (TP +${report.selectedTargetNetPct}%, SL ${report.selectedStopLossRatio}×, full ${report.full.netRoiPct >= 0 ? '+' : ''}${report.full.netRoiPct.toFixed(2)}%).`,
      symbol
    );
    this.saveState();
    return report;
  }

  async runExecutionMatrixReport(
    symbols = this.state.runtime.symbols,
    intervals: ScalpInterval[] = ['1m', '3m', '5m', '15m'],
    limit = 900
  ): Promise<ExecutionMatrixReport> {
    const report = await runExecutionMatrix({
      symbols,
      intervals,
      limit: Math.max(280, Math.min(1000, limit)),
      baseConfig: this.state.config,
      makerConfig: this.state.makerConfig,
      adaptiveConfig: this.getAdaptiveConfig?.(),
      fetchKlinesFn: this.fetchKlinesFn,
    });
    this.state.lastExecutionMatrix = report;
    this.logEvent('CONTROL', report.summary);
    this.saveState();
    return report;
  }

  getCostPreview(interval: ScalpInterval) {
    return computeScalpCostBreakdown(this.state.config, interval, 'LONG');
  }
}
