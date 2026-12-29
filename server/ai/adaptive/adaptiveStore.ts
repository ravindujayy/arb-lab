import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { MarketInterval, OhlcvCandle } from '../../../src/aiTypes.ts';
import type {
  AdaptationEvent,
  AdaptiveAiState,
  AdaptiveBacktestResult,
  AdaptiveEngineEvent,
  AdaptiveEnsembleConfig,
  AdaptivePaperPosition,
  AdaptivePaperRuntime,
  AdaptivePaperSummary,
  AdaptiveTradeRecord,
  AdaptiveValidationReport,
  EnsembleDecision,
  MultiAssetResearchReport,
  SpecialistId,
} from '../../../src/adaptiveTypes.ts';
import { buildIndicatorSeries, computeATR } from '../indicators.ts';
import { fetchMarketKlines, fetchMarketTicker, INTERVAL_MS, normalizeSymbol } from '../marketData.ts';
import { computeRoundTripCostPct } from './costGate.ts';
import { cloneConfig, createDefaultAdaptiveConfig, sanitizeAdaptiveRiskConfig } from './defaults.ts';
import { AdaptiveDiscoveryManager } from './discovery.ts';
import {
  buildAdaptiveRegimeBreakdown,
  buildSpecialistBreakdown,
  runAdaptiveBacktest,
} from './ensembleEngine.ts';
import { buildCausalForecastSeries } from './forecastModel.ts';
import { buildCausalRegimeSeries } from './regimeDetector.ts';
import { selectEnsembleDecision, type SelectorState } from './selector.ts';
import { evaluateAllSpecialists } from './specialists.ts';
import { runAdaptiveValidation, runMultiAssetResearch } from './validator.ts';

const STATE_FILE = path.resolve(process.cwd(), 'data', 'adaptive-ai-state.json');

export function shouldPauseOnTotalDataFailure(monitoredSymbolCount: number, failedSymbolCount: number): boolean {
  return Number.isInteger(monitoredSymbolCount) && monitoredSymbolCount > 0 &&
    Number.isInteger(failedSymbolCount) && failedSymbolCount >= monitoredSymbolCount;
}

export function hasExecutedAdaptiveIntent(
  key: string,
  executedKeys: readonly string[],
  openPositions: readonly { idempotencyKey?: string }[],
): boolean {
  return executedKeys.includes(key) || openPositions.some((position) => position.idempotencyKey === key);
}

interface PersistedAdaptiveState {
  startingCapitalUsd: number;
  peakEquityUsd: number;
  activeConfig: AdaptiveEnsembleConfig;
  configVersions: AdaptiveEnsembleConfig[];
  runtime: AdaptivePaperRuntime;
  positions: AdaptivePaperPosition[];
  trades: AdaptiveTradeRecord[];
  latestDecisions: Record<string, EnsembleDecision>;
  selectorStates: Record<string, SelectorState>;
  evaluatedCandleKeys: string[];
  executedIdempotencyKeys: string[];
  lastBacktest: AdaptiveBacktestResult | null;
  lastValidation: AdaptiveValidationReport | null;
  lastMultiAssetReport: MultiAssetResearchReport | null;
  adaptationEvents: AdaptationEvent[];
  events: AdaptiveEngineEvent[];
  updatedAt: string;
}

function defaultPersistedState(): PersistedAdaptiveState {
  const cfg = createDefaultAdaptiveConfig();
  return {
    startingCapitalUsd: 10_000,
    peakEquityUsd: 10_000,
    activeConfig: cfg,
    configVersions: [cloneConfig(cfg)],
    runtime: {
      autoEnabled: true,
      emergencyPaused: false,
      pauseReason: null,
      symbols: ['BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'BNBUSDT'],
      primaryInterval: '4h',
      tickIntervalMs: 60_000,
      lastTickAt: null,
      lastTickStatus: 'Initialized — monitoring closed candles in PAPER mode (LIVE permanently locked)',
      cyclesCompleted: 0,
      lastError: null,
      liveModeLocked: true,
    },
    positions: [],
    trades: [],
    latestDecisions: {},
    selectorStates: {},
    evaluatedCandleKeys: [],
    executedIdempotencyKeys: [],
    lastBacktest: null,
    lastValidation: null,
    lastMultiAssetReport: null,
    adaptationEvents: [],
    events: [],
    updatedAt: new Date().toISOString(),
  };
}

export interface AdaptiveStoreOptions {
  stateFilePath?: string;
  discoveryStateFilePath?: string;
  fetchKlinesFn?: typeof fetchMarketKlines;
  fetchTickerFn?: typeof fetchMarketTicker;
}

export class AdaptiveAiStore {
  private readonly stateFilePath: string;
  private readonly fetchKlinesFn: typeof fetchMarketKlines;
  private readonly fetchTickerFn: typeof fetchMarketTicker;
  readonly discovery: AdaptiveDiscoveryManager;
  private state: PersistedAdaptiveState;
  private timer: NodeJS.Timeout | null = null;
  private isTicking = false;

  constructor(options: AdaptiveStoreOptions = {}) {
    this.stateFilePath = options.stateFilePath ?? STATE_FILE;
    this.fetchKlinesFn = options.fetchKlinesFn ?? fetchMarketKlines;
    this.fetchTickerFn = options.fetchTickerFn ?? fetchMarketTicker;
    this.discovery = new AdaptiveDiscoveryManager({
      stateFilePath: options.discoveryStateFilePath,
      fetchKlinesFn: this.fetchKlinesFn,
    });
    this.state = this.loadState();
  }

  private loadState(): PersistedAdaptiveState {
    try {
      if (fs.existsSync(this.stateFilePath)) {
        const parsed = JSON.parse(
          fs.readFileSync(this.stateFilePath, 'utf8')
        ) as Partial<PersistedAdaptiveState>;
        const base = defaultPersistedState();
        return {
          ...base,
          ...parsed,
          activeConfig: parsed.activeConfig
            ? {
                ...base.activeConfig,
                ...parsed.activeConfig,
                risk: sanitizeAdaptiveRiskConfig(parsed.activeConfig.risk, base.activeConfig.risk),
              }
            : base.activeConfig,
          configVersions:
            Array.isArray(parsed.configVersions) && parsed.configVersions.length > 0
              ? parsed.configVersions
              : base.configVersions,
          runtime: {
            ...base.runtime,
            ...(parsed.runtime ?? {}),
            liveModeLocked: true,
          },
          positions: Array.isArray(parsed.positions) ? parsed.positions : [],
          trades: Array.isArray(parsed.trades) ? parsed.trades : [],
          latestDecisions: parsed.latestDecisions ?? {},
          selectorStates: parsed.selectorStates ?? {},
          evaluatedCandleKeys: Array.isArray(parsed.evaluatedCandleKeys)
            ? parsed.evaluatedCandleKeys.slice(-500)
            : [],
          executedIdempotencyKeys: Array.isArray(parsed.executedIdempotencyKeys)
            ? parsed.executedIdempotencyKeys.filter((key): key is string => typeof key === 'string' && key.length > 0)
            : [],
          adaptationEvents: Array.isArray(parsed.adaptationEvents) ? parsed.adaptationEvents : [],
          events: Array.isArray(parsed.events) ? parsed.events : [],
        };
      }
    } catch {
      // Recover cleanly with default state
    }
    const fresh = defaultPersistedState();
    this.saveState(fresh);
    return fresh;
  }

  private saveState(target: PersistedAdaptiveState = this.state): boolean {
    try {
      const dir = path.dirname(this.stateFilePath);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      target.updatedAt = new Date().toISOString();
      const tmp = `${this.stateFilePath}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(target, null, 2), 'utf8');
      fs.renameSync(tmp, this.stateFilePath);
      return true;
    } catch (err) {
      console.error('Failed to persist adaptive AI state:', err);
      return false;
    }
  }

  private logEvent(
    type: AdaptiveEngineEvent['type'],
    message: string,
    symbol?: string
  ): void {
    this.state.events.unshift({
      id: `aev_${crypto.randomUUID().slice(0, 8)}`,
      timestamp: new Date().toISOString(),
      type,
      symbol,
      message,
    });
    if (this.state.events.length > 150) this.state.events.length = 150;
  }

  startScheduler(): void {
    this.discovery.recoverOnStartup();
    if (this.timer) return;
    // Initial check shortly after startup so UI has live regime & signal data
    setTimeout(() => {
      if (this.state.runtime.autoEnabled && !this.state.runtime.emergencyPaused) {
        void this.runTick();
      }
    }, 4_000).unref();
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

  computeSummary(): AdaptivePaperSummary {
    const startCap = this.state.startingCapitalUsd;
    const realized = this.state.trades.reduce((a, t) => a + t.netPnlUsd, 0);
    const totalFeesUsd = this.state.trades.reduce((a, t) => a + t.feesUsd, 0);
    const totalSpreadUsd = this.state.trades.reduce((a, t) => a + t.spreadUsd, 0);
    const totalSlippageUsd = this.state.trades.reduce((a, t) => a + t.slippageUsd, 0);
    const totalFundingUsd = this.state.trades.reduce((a, t) => a + t.fundingUsd, 0);
    const openNotionalUsd = this.state.positions.reduce((a, p) => a + p.notionalUsd, 0);
    const unrealizedPnlUsd = this.state.positions.reduce((a, p) => a + p.unrealizedPnlUsd, 0);
    const cashBalanceUsd = startCap + realized - openNotionalUsd;
    const totalEquityUsd = startCap + realized + unrealizedPnlUsd;

    if (totalEquityUsd > this.state.peakEquityUsd) this.state.peakEquityUsd = totalEquityUsd;
    const peakEquityUsd = Math.max(startCap, this.state.peakEquityUsd);
    const currentDrawdownPct =
      peakEquityUsd > 0 ? Math.max(0, ((peakEquityUsd - totalEquityUsd) / peakEquityUsd) * 100) : 0;

    const startOfDay = new Date();
    startOfDay.setUTCHours(0, 0, 0, 0);
    const todayRealizedPnlUsd = this.state.trades
      .filter((t) => t.exitTime >= startOfDay.getTime())
      .reduce((a, t) => a + t.netPnlUsd, 0);

    const wins = this.state.trades.filter((t) => t.netPnlUsd > 0);
    const losses = this.state.trades.filter((t) => t.netPnlUsd <= 0);
    const winSum = wins.reduce((a, t) => a + t.netPnlUsd, 0);
    const lossAbs = Math.abs(losses.reduce((a, t) => a + t.netPnlUsd, 0));

    return {
      startingCapitalUsd: startCap,
      cashBalanceUsd,
      openNotionalUsd,
      exposurePct: totalEquityUsd > 0 ? (openNotionalUsd / totalEquityUsd) * 100 : 0,
      unrealizedPnlUsd,
      realizedPnlUsd: realized,
      totalEquityUsd,
      totalReturnPct: startCap > 0 ? ((totalEquityUsd - startCap) / startCap) * 100 : 0,
      todayRealizedPnlUsd,
      peakEquityUsd,
      currentDrawdownPct,
      totalFeesUsd,
      totalSpreadUsd,
      totalSlippageUsd,
      totalFundingUsd,
      openPositionsCount: this.state.positions.length,
      closedTradesCount: this.state.trades.length,
      winRatePct: this.state.trades.length > 0 ? (wins.length / this.state.trades.length) * 100 : 0,
      profitFactor: lossAbs > 0 ? winSum / lossAbs : null,
      bySpecialist: buildSpecialistBreakdown(this.state.trades),
      byRegime: buildAdaptiveRegimeBreakdown(this.state.trades),
    };
  }

  getState(): AdaptiveAiState {
    return {
      activeConfig: this.state.activeConfig,
      configVersions: this.state.configVersions.slice(0, 20),
      runtime: this.state.runtime,
      summary: this.computeSummary(),
      positions: this.state.positions,
      trades: this.state.trades.slice(0, 200),
      latestDecisions: this.state.latestDecisions,
      lastBacktest: this.state.lastBacktest,
      lastValidation: this.state.lastValidation,
      lastMultiAssetReport: this.state.lastMultiAssetReport,
      adaptationEvents: this.state.adaptationEvents.slice(0, 40),
      events: this.state.events.slice(0, 80),
      discoveryJobs: this.discovery.listJobs(),
      totalConfigsTestedAllTime: this.discovery.getTotalConfigsTested(),
      liveModeLocked: true,
      updatedAt: this.state.updatedAt,
    };
  }

  setAutoEnabled(enabled: boolean): AdaptiveAiState {
    this.state.runtime.autoEnabled = enabled;
    this.state.runtime.lastTickStatus = enabled
      ? 'Running — monitoring closed candles across configured symbols (PAPER only)'
      : 'Stopped by user';
    this.logEvent(enabled ? 'RESUME' : 'PAUSE', `Adaptive AI runner ${enabled ? 'enabled' : 'paused'}.`);
    this.saveState();
    return this.getState();
  }

  setEmergencyPause(paused: boolean, reason?: string): AdaptiveAiState {
    this.state.runtime.emergencyPaused = paused;
    this.state.runtime.pauseReason = paused ? reason || 'Manual emergency pause engaged.' : null;
    this.logEvent(
      paused ? 'PAUSE' : 'RESUME',
      paused ? `Emergency pause engaged: ${this.state.runtime.pauseReason}` : 'Emergency pause cleared.'
    );
    this.saveState();
    return this.getState();
  }

  setPrimaryInterval(interval: MarketInterval): AdaptiveAiState {
    if (interval !== '1h' && interval !== '4h' && interval !== '1d') {
      throw new Error('Supported intervals for Adaptive AI are 1h, 4h, or 1d.');
    }
    this.state.runtime.primaryInterval = interval;
    this.saveState();
    return this.getState();
  }

  applyConfig(cfg: AdaptiveEnsembleConfig, reason: string): AdaptiveAiState {
    const prev = this.state.activeConfig;
    const next = cloneConfig(cfg);
    // NEVER allow online adaptation or candidate import to silently loosen hard risk limits
    next.risk = sanitizeAdaptiveRiskConfig(prev.risk, createDefaultAdaptiveConfig().risk);
    next.version = prev.version + 1;
    next.createdAt = new Date().toISOString();
    this.state.activeConfig = next;
    this.state.configVersions.unshift(cloneConfig(next));
    if (this.state.configVersions.length > 25) this.state.configVersions.length = 25;
    this.logEvent('ADAPTATION', `Applied config v${next.version}: ${reason}`);
    this.saveState();
    return this.getState();
  }

  rollbackToVersion(version: number): AdaptiveAiState {
    const found = this.state.configVersions.find((v) => v.version === version);
    if (!found) throw new Error(`Config version v${version} not found.`);
    const restored = cloneConfig(found);
    restored.risk = sanitizeAdaptiveRiskConfig(restored.risk, this.state.activeConfig.risk);
    restored.version = this.state.activeConfig.version + 1;
    restored.createdAt = new Date().toISOString();
    this.state.activeConfig = restored;
    this.state.configVersions.unshift(cloneConfig(restored));
    this.logEvent('ROLLBACK', `Rolled back parameters to snapshot from v${version} (saved as v${restored.version}).`);
    this.saveState();
    return this.getState();
  }

  private checkCircuitBreakers(): string | null {
    if (this.state.runtime.emergencyPaused) {
      return this.state.runtime.pauseReason || 'Emergency pause active.';
    }
    const summary = this.computeSummary();
    const risk = this.state.activeConfig.risk;
    const dailyLimitUsd = summary.totalEquityUsd * (risk.dailyLossLimitPct / 100);
    if (summary.todayRealizedPnlUsd <= -dailyLimitUsd) {
      this.state.runtime.emergencyPaused = true;
      this.state.runtime.pauseReason = `Daily loss circuit breaker (${summary.todayRealizedPnlUsd.toFixed(2)} USD <= -$${dailyLimitUsd.toFixed(2)}).`;
      this.logEvent('CIRCUIT_BREAKER', this.state.runtime.pauseReason);
      this.saveState();
      return this.state.runtime.pauseReason;
    }
    if (summary.currentDrawdownPct >= risk.maxDrawdownPct) {
      this.state.runtime.emergencyPaused = true;
      this.state.runtime.pauseReason = `Max drawdown circuit breaker (${summary.currentDrawdownPct.toFixed(2)}% >= ${risk.maxDrawdownPct}%).`;
      this.logEvent('CIRCUIT_BREAKER', this.state.runtime.pauseReason);
      this.saveState();
      return this.state.runtime.pauseReason;
    }
    return null;
  }

  /**
   * Safe online adaptation strictly from completed historical trades.
   * Never mutates risk limits, never looks at open trades, clamps weights in [0.4, 1.6],
   * and logs a versioned AdaptationEvent with full rollback capability.
   */
  private maybeAdaptFromCompletedTrade(trade: AdaptiveTradeRecord): void {
    const specTrades = this.state.trades.filter((t) => t.specialistId === trade.specialistId);
    // Require at least 3 completed trades and only adapt on every 3rd completion (prevents knee-jerk churn)
    if (specTrades.length < 3 || specTrades.length % 3 !== 0) return;

    const recent = specTrades.slice(0, 9);
    const meanRet = recent.reduce((a, t) => a + t.returnPct, 0) / recent.length;
    const prevCfg = this.state.activeConfig;
    const prevWeight = prevCfg.weights[trade.specialistId];
    const delta = meanRet > 0.35 ? 0.05 : meanRet < -0.35 ? -0.06 : 0;
    if (delta === 0) return;

    const nextWeight = Number(Math.max(0.4, Math.min(1.6, prevWeight + delta)).toFixed(3));
    if (Math.abs(nextWeight - prevWeight) < 0.005) return;

    const nextCfg = cloneConfig(prevCfg);
    nextCfg.version = prevCfg.version + 1;
    nextCfg.createdAt = new Date().toISOString();
    nextCfg.weights[trade.specialistId] = nextWeight;

    this.state.activeConfig = nextCfg;
    this.state.configVersions.unshift(cloneConfig(nextCfg));
    if (this.state.configVersions.length > 25) this.state.configVersions.length = 25;

    const ev: AdaptationEvent = {
      id: `adpt_${crypto.randomUUID().slice(0, 8)}`,
      timestamp: new Date().toISOString(),
      configVersionFrom: prevCfg.version,
      configVersionTo: nextCfg.version,
      reason: `Completed ${recent.length} trades for ${trade.specialistId} with avg net return ${meanRet >= 0 ? '+' : ''}${meanRet.toFixed(2)}%. Adjusted weight within bounded range [0.4, 1.6].`,
      changes: [{ field: `weights.${trade.specialistId}`, before: prevWeight, after: nextWeight }],
      triggerSpecialist: trade.specialistId,
      completedTradesObserved: specTrades.length,
    };
    this.state.adaptationEvents.unshift(ev);
    this.logEvent('ADAPTATION', `v${prevCfg.version}→v${nextCfg.version}: weights.${trade.specialistId} ${prevWeight} → ${nextWeight}`);
  }

  async closePosition(
    positionId: string,
    reason: AdaptiveTradeRecord['exitReason'],
    explicitPrice?: number
  ): Promise<AdaptiveTradeRecord> {
    const idx = this.state.positions.findIndex((p) => p.id === positionId);
    if (idx === -1) throw new Error('Adaptive paper position not found.');
    const pos = this.state.positions[idx];
    const rawPrice =
      explicitPrice && explicitPrice > 0
        ? explicitPrice
        : (await this.fetchTickerFn(pos.symbol, true)).price;

    const costs = this.state.activeConfig.costs;
    const feeRate = costs.takerBps / 10_000;
    const slipRate = costs.slippageBps / 10_000;
    const halfSpreadRate = costs.spreadBps / 10_000 / 2;
    const impact = slipRate + halfSpreadRate;

    const exitPrice = pos.side === 'LONG' ? rawPrice * (1 - impact) : rawPrice * (1 + impact);
    const exitFeeUsd = pos.quantity * exitPrice * feeRate;
    const exitSlipUsd = rawPrice * slipRate * pos.quantity;
    const exitSpreadUsd = rawPrice * halfSpreadRate * pos.quantity;

    const nowMs = Date.now();
    const holdHours = Math.max(0.05, (nowMs - pos.entryTime) / (60 * 60 * 1000));
    const fundingPeriods = holdHours / 8;
    const fundingUsd =
      pos.notionalUsd * (costs.fundingRate8hBps / 10_000) * fundingPeriods * (pos.side === 'LONG' ? 1 : -0.5);

    const grossPnlUsd =
      pos.side === 'LONG'
        ? (rawPrice - pos.entryPrice) * pos.quantity
        : (pos.entryPrice - rawPrice) * pos.quantity;
    const feesUsd = pos.entryFeeUsd + exitFeeUsd;
    const spreadUsd = pos.entrySpreadUsd + exitSpreadUsd;
    const slippageUsd = pos.entrySlippageUsd + exitSlipUsd;
    const netPnlUsd =
      (pos.side === 'LONG'
        ? (exitPrice - pos.entryPrice) * pos.quantity
        : (pos.entryPrice - exitPrice) * pos.quantity) -
      feesUsd -
      fundingUsd;

    const intervalMs = INTERVAL_MS[pos.interval];
    const trade: AdaptiveTradeRecord = {
      id: `atr_${crypto.randomUUID().slice(0, 10)}`,
      symbol: pos.symbol,
      interval: pos.interval,
      specialistId: pos.specialistId,
      entryRegime: pos.entryRegime,
      side: pos.side,
      entryTime: pos.entryTime,
      exitTime: nowMs,
      entryBarIndex: 0,
      exitBarIndex: 0,
      entryPrice: pos.entryPrice,
      exitPrice,
      quantity: pos.quantity,
      notionalUsd: pos.notionalUsd,
      grossPnlUsd,
      feesUsd,
      spreadUsd,
      slippageUsd,
      fundingUsd,
      netPnlUsd,
      returnPct: pos.notionalUsd > 0 ? (netPnlUsd / pos.notionalUsd) * 100 : 0,
      barsHeld: Math.max(1, Math.round((nowMs - pos.entryTime) / intervalMs)),
      holdHours,
      exitReason: reason,
      confidence: pos.confidence,
      expectedEdgePct: pos.expectedEdgePct,
    };

    this.state.positions.splice(idx, 1);
    this.state.trades.unshift(trade);
    if (this.state.trades.length > 500) this.state.trades.length = 500;
    this.logEvent(
      'ORDER_CLOSED',
      `Closed ${pos.side} ${pos.symbol} (${reason}, ${pos.specialistId}) net ${netPnlUsd >= 0 ? '+' : ''}$${netPnlUsd.toFixed(2)}`,
      pos.symbol
    );
    this.maybeAdaptFromCompletedTrade(trade);
    this.checkCircuitBreakers();
    this.saveState();
    return trade;
  }

  /**
   * Idempotent order entry shared with backtester sizing/cost assumptions.
   */
  private async openPositionFromDecision(params: {
    symbol: string;
    interval: MarketInterval;
    decision: EnsembleDecision;
    barCloseTime: number;
    atr: number;
    rawPrice: number;
  }): Promise<AdaptivePaperPosition | null> {
    const { symbol, interval, decision, barCloseTime, atr, rawPrice } = params;
    if (decision.finalSignal === 'FLAT' || !decision.selectedSpecialist) return null;

    const idempotencyKey = `${symbol}:${interval}:${barCloseTime}:${decision.finalSignal}`;
    if (hasExecutedAdaptiveIntent(idempotencyKey, this.state.executedIdempotencyKeys, this.state.positions)) {
      return null; // Duplicate paper intent prevented, including an already-open position.
    }

    const risk = this.state.activeConfig.risk;
    const summary = this.computeSummary();
    if (this.state.positions.length >= risk.maxConcurrentPositions) {
      this.logEvent('RISK_BLOCK', `Max concurrent positions (${risk.maxConcurrentPositions}) reached.`, symbol);
      return null;
    }

    // Correlation concentration guard: avoid stacking > maxCorrelationExposure simultaneous positions in same direction
    const sameSideCount = this.state.positions.filter((p) => p.side === decision.finalSignal).length;
    if (sameSideCount >= risk.maxCorrelationExposure) {
      this.logEvent(
        'RISK_BLOCK',
        `Correlation cap: already holding ${sameSideCount} ${decision.finalSignal} crypto position(s).`,
        symbol
      );
      return null;
    }

    const slDist = atr * decision.stopDistAtr;
    const tpDist = atr * decision.tpDistAtr;
    const slFrac = Math.max(0.003, slDist / rawPrice);
    const volPenalty = decision.regime.regime === 'HIGH_VOLATILITY' ? 0.5 : 1.0;
    const effRiskPct = risk.riskPerTradePct * Math.min(1.1, decision.sizeMultiplier) * volPenalty;
    const maxTotalUsd = summary.totalEquityUsd * (risk.maxTotalExposurePct / 100);
    const remainingExposureUsd = Math.max(0, maxTotalUsd - summary.openNotionalUsd);
    const maxSingleUsd = summary.totalEquityUsd * (risk.maxPositionPct / 100);
    const riskSizedUsd = (summary.totalEquityUsd * (effRiskPct / 100)) / slFrac;
    const notionalUsd = Math.min(
      summary.cashBalanceUsd * 0.95,
      remainingExposureUsd,
      maxSingleUsd,
      riskSizedUsd
    );

    if (notionalUsd < 15) {
      this.logEvent('RISK_BLOCK', `Order skipped: available risk-adjusted notional $${notionalUsd.toFixed(2)} < $15.`, symbol);
      return null;
    }

    const costs = this.state.activeConfig.costs;
    const feeRate = costs.takerBps / 10_000;
    const slipRate = costs.slippageBps / 10_000;
    const halfSpreadRate = costs.spreadBps / 10_000 / 2;
    const impact = slipRate + halfSpreadRate;

    const side = decision.finalSignal;
    const entryPrice = side === 'LONG' ? rawPrice * (1 + impact) : rawPrice * (1 - impact);
    const quantity = notionalUsd / entryPrice;
    const entryFeeUsd = notionalUsd * feeRate;
    const entrySlippageUsd = rawPrice * slipRate * quantity;
    const entrySpreadUsd = rawPrice * halfSpreadRate * quantity;

    const pos: AdaptivePaperPosition = {
      id: `apos_${crypto.randomUUID().slice(0, 10)}`,
      idempotencyKey,
      symbol,
      interval,
      specialistId: decision.selectedSpecialist,
      entryRegime: decision.regime.regime,
      side,
      entryTime: Date.now(),
      entryPrice,
      currentPrice: rawPrice,
      quantity,
      notionalUsd,
      stopLossPrice: side === 'LONG' ? Math.max(entryPrice * 0.05, entryPrice - slDist) : entryPrice + slDist,
      takeProfitPrice: side === 'LONG' ? entryPrice + tpDist : Math.max(entryPrice * 0.05, entryPrice - tpDist),
      trailingStopAtr: decision.trailingStopAtr,
      highWaterPrice: rawPrice,
      lowWaterPrice: rawPrice,
      entryFeeUsd,
      entrySpreadUsd,
      entrySlippageUsd,
      unrealizedPnlUsd: -entryFeeUsd,
      unrealizedPnlPct: (-entryFeeUsd / notionalUsd) * 100,
      confidence: decision.confidence,
      expectedEdgePct: decision.costGate.expectedEdgeAfterCostsPct,
      lastUpdated: Date.now(),
    };

    this.state.positions.unshift(pos);
    this.state.executedIdempotencyKeys.push(idempotencyKey);
    // Never report a paper entry as successful unless its idempotency key and position
    // have been persisted. Roll back the in-memory mutation on a persistence failure.
    if (!this.saveState()) {
      this.state.positions = this.state.positions.filter((position) => position.id !== pos.id);
      this.state.executedIdempotencyKeys = this.state.executedIdempotencyKeys.filter((key) => key !== idempotencyKey);
      return null;
    }
    this.logEvent(
      'ORDER_OPENED',
      `Opened ${side} ${symbol} ${notionalUsd.toFixed(0)} via ${decision.selectedSpecialist} (${decision.regime.regime}, edge +${decision.costGate.expectedEdgeAfterCostsPct.toFixed(2)}%).`,
      symbol
    );
    this.saveState();
    return pos;
  }

  async runTick(): Promise<{ status: string; evaluated: number; actions: string[] }> {
    if (this.isTicking) {
      return { status: 'Skipped — adaptive tick already in progress', evaluated: 0, actions: [] };
    }
    this.isTicking = true;
    const actions: string[] = [];
    let evaluated = 0;

    try {
      // 1. Mark-to-market open positions & execute SL/TP/trailing stop
      for (const pos of [...this.state.positions]) {
        try {
          const ticker = await this.fetchTickerFn(pos.symbol, true);
          const p = ticker.price;
          pos.currentPrice = p;
          if (p > pos.highWaterPrice) pos.highWaterPrice = p;
          if (p < pos.lowWaterPrice) pos.lowWaterPrice = p;
          const rawPnl =
            pos.side === 'LONG' ? (p - pos.entryPrice) * pos.quantity : (pos.entryPrice - p) * pos.quantity;
          pos.unrealizedPnlUsd = rawPnl - pos.entryFeeUsd;
          pos.unrealizedPnlPct = pos.notionalUsd > 0 ? (pos.unrealizedPnlUsd / pos.notionalUsd) * 100 : 0;
          pos.lastUpdated = Date.now();

          const hitSl =
            (pos.side === 'LONG' && p <= pos.stopLossPrice) ||
            (pos.side === 'SHORT' && p >= pos.stopLossPrice);
          const hitTp =
            (pos.side === 'LONG' && p >= pos.takeProfitPrice) ||
            (pos.side === 'SHORT' && p <= pos.takeProfitPrice);

          if (hitSl) {
            const isTrail =
              pos.trailingStopAtr !== null &&
              ((pos.side === 'LONG' && pos.stopLossPrice > pos.entryPrice) ||
                (pos.side === 'SHORT' && pos.stopLossPrice < pos.entryPrice));
            await this.closePosition(pos.id, isTrail ? 'TRAILING_STOP' : 'STOP_LOSS', p);
            actions.push(`Closed ${pos.side} ${pos.symbol} on ${isTrail ? 'TRAILING_STOP' : 'STOP_LOSS'}`);
          } else if (hitTp) {
            await this.closePosition(pos.id, 'TAKE_PROFIT', p);
            actions.push(`Closed ${pos.side} ${pos.symbol} on TAKE_PROFIT`);
          }
        } catch (err) {
          this.logEvent('ERROR', `Ticker error on ${pos.symbol}: ${err instanceof Error ? err.message : String(err)}`, pos.symbol);
        }
      }

      const breaker = this.checkCircuitBreakers();
      if (breaker) {
        this.state.runtime.lastTickAt = Date.now();
        this.state.runtime.cyclesCompleted += 1;
        this.state.runtime.lastTickStatus = `Paused: ${breaker}`;
        this.saveState();
        return { status: this.state.runtime.lastTickStatus, evaluated, actions };
      }

      // 2. Evaluate each monitored symbol using the EXACT same ensemble engine as backtesting
      const interval = this.state.runtime.primaryInterval;
      const cfg = this.state.activeConfig;
      const evalErrors: string[] = [];

      for (const symbol of this.state.runtime.symbols) {
        evaluated += 1;
        try {
          const klines = await this.fetchKlinesFn(symbol, interval, 350, true);
          const closed: OhlcvCandle[] = klines.candles.filter((c) => c.closed);
          if (closed.length < 60) continue;

          const lastIdx = closed.length - 1;
          const lastBar = closed[lastIdx];
          const series = buildIndicatorSeries(closed);
          const regimes = buildCausalRegimeSeries(closed, series);
          const rtCost = computeRoundTripCostPct(cfg.costs, interval, 'LONG');
          const forecast = buildCausalForecastSeries(closed, series, {
            horizonBars: cfg.forecastHorizonBars,
            retrainEveryBars: cfg.forecastRetrainEveryBars,
            roundTripCostPct: rtCost.totalEstimatedCostPct,
          });

          const prevSel = this.state.selectorStates[symbol] ?? {
            activeSpecialist: null,
            barsSinceSwitch: 0,
          };

          const specialists = evaluateAllSpecialists({
            candles: closed,
            series,
            index: lastIdx,
            regime: regimes[lastIdx],
            forecast: forecast.predictions[lastIdx],
            config: cfg,
          });

          const { decision, nextSelectorState } = selectEnsembleDecision({
            timestamp: lastBar.closeTime,
            symbol,
            interval,
            regime: regimes[lastIdx],
            specialists,
            forecast: forecast.predictions[lastIdx],
            pastTrades: this.state.trades,
            config: cfg,
            selectorState: prevSel,
            dataStale: klines.validation.isStale,
          });

          this.state.latestDecisions[symbol] = decision;

          const barKey = `${symbol}:${interval}:${lastBar.closeTime}`;
          const alreadyEvaluated = this.state.evaluatedCandleKeys.includes(barKey);
          if (alreadyEvaluated) continue;

          this.state.selectorStates[symbol] = nextSelectorState;
          if (decision.switched && decision.selectedSpecialist) {
            this.logEvent('SWITCH', decision.switchReason, symbol);
          }

          // Update trailing stop on open position for this symbol using completed ATR
          const atr = computeATR(closed, 14)[lastIdx] ?? lastBar.close * 0.015;
          const existing = this.state.positions.find((p) => p.symbol === symbol);
          if (existing && existing.trailingStopAtr !== null && cfg.risk.trailingStopEnabled) {
            if (existing.side === 'LONG') {
              const trail = existing.highWaterPrice - atr * existing.trailingStopAtr;
              if (trail > existing.stopLossPrice) existing.stopLossPrice = trail;
            } else {
              const trail = existing.lowWaterPrice + atr * existing.trailingStopAtr;
              if (trail < existing.stopLossPrice) existing.stopLossPrice = trail;
            }
          }

          if (existing) {
            const shouldFlip =
              (existing.side === 'LONG' && decision.finalSignal === 'SHORT') ||
              (existing.side === 'SHORT' && decision.finalSignal === 'LONG');
            if (shouldFlip) {
              await this.closePosition(existing.id, 'SIGNAL');
              actions.push(`Signal exit ${existing.side} ${symbol}`);
            }
          } else if (decision.finalSignal !== 'FLAT') {
            const ticker = await this.fetchTickerFn(symbol, true);
            const opened = await this.openPositionFromDecision({
              symbol,
              interval,
              decision,
              barCloseTime: lastBar.closeTime,
              atr,
              rawPrice: ticker.price,
            });
            if (opened) {
              actions.push(`Opened ${opened.side} ${symbol} via ${opened.specialistId}`);
            }
          } else if (decision.blockedBy && decision.blockedBy.startsWith('Rejected:')) {
            this.logEvent('COST_REJECT', decision.blockedBy, symbol);
          }

          this.state.evaluatedCandleKeys.push(barKey);
          if (this.state.evaluatedCandleKeys.length > 500) {
            this.state.evaluatedCandleKeys = this.state.evaluatedCandleKeys.slice(-500);
          }
        } catch (err) {
          const msg = `${symbol}: ${err instanceof Error ? err.message : String(err)}`;
          evalErrors.push(msg);
          this.logEvent('ERROR', msg, symbol);
        }
      }

      this.state.runtime.lastTickAt = Date.now();
      this.state.runtime.cyclesCompleted += 1;
      this.state.runtime.lastError = evalErrors.length > 0 ? evalErrors[0] : null;

      // Fail closed on a total market-data/ticker outage for the entire monitored universe.
      // Partial failures remain visible in lastError and are retried next cycle.
      if (shouldPauseOnTotalDataFailure(this.state.runtime.symbols.length, evalErrors.length)) {
        this.state.runtime.emergencyPaused = true;
        this.state.runtime.pauseReason = `Market data unavailable for all ${this.state.runtime.symbols.length} monitored symbols; entries paused pending manual recovery. First error: ${evalErrors[0]}`;
        this.logEvent('CIRCUIT_BREAKER', this.state.runtime.pauseReason);
        this.state.runtime.lastTickStatus = `Paused: ${this.state.runtime.pauseReason}`;
      } else {
        this.state.runtime.lastTickStatus =
          actions.length > 0
            ? actions[0]
            : `Evaluated ${evaluated} assets (${interval}) — regimes & signals updated (PAPER mode).`;
      }
      this.saveState();
      return { status: this.state.runtime.lastTickStatus, evaluated, actions };
    } finally {
      this.isTicking = false;
    }
  }

  async runBacktest(symbolRaw: string, interval: MarketInterval, limit = 650): Promise<AdaptiveBacktestResult> {
    const symbol = normalizeSymbol(symbolRaw);
    const klines = await this.fetchKlinesFn(symbol, interval, limit);
    const result = runAdaptiveBacktest({
      symbol,
      interval,
      source: klines.source,
      candles: klines.candles,
      config: this.state.activeConfig,
      startingBalanceUsd: this.state.startingCapitalUsd,
    });
    this.state.lastBacktest = result;
    this.saveState();
    return result;
  }

  async runValidation(symbolRaw: string, interval: MarketInterval, limit = 750): Promise<AdaptiveValidationReport> {
    const symbol = normalizeSymbol(symbolRaw);
    const klines = await this.fetchKlinesFn(symbol, interval, limit);
    const report = runAdaptiveValidation({
      symbol,
      interval,
      source: klines.source,
      candles: klines.candles,
      config: this.state.activeConfig,
      startingBalanceUsd: this.state.startingCapitalUsd,
      configsTested: Math.max(1, this.discovery.getTotalConfigsTested()),
    });
    this.state.lastValidation = report;
    this.saveState();
    return report;
  }

  async runMultiAsset(
    symbols = this.state.runtime.symbols,
    intervals: MarketInterval[] = ['1h', '4h', '1d'],
    limit = 650
  ): Promise<MultiAssetResearchReport> {
    const report = await runMultiAssetResearch({
      symbols,
      intervals,
      config: this.state.activeConfig,
      startingBalanceUsd: this.state.startingCapitalUsd,
      limit,
      fetchKlinesFn: this.fetchKlinesFn,
    });
    this.state.lastMultiAssetReport = report;
    this.saveState();
    return report;
  }
}
