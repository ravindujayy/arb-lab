import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  AiAssistantMessage,
  AiEngineRuntime,
  AiPaperPosition,
  AiPaperTrade,
  AiPlatformState,
  AiPortfolioSummary,
  BacktestResult,
  MarketInterval,
  OptimizationReport,
  PortfolioRiskConfig,
  StrategyConfig,
  StrategyExplanation,
  StrategyRecord,
  StrategyStatus,
} from '../../src/aiTypes.ts';
import { isGeminiConfigured } from './geminiService.ts';
import { DEFAULT_SYMBOLS, fetchMarketKlines, fetchMarketTicker, normalizeSymbol } from './marketData.ts';
import { computeATR } from './indicators.ts';
import { evaluateBarSignals, StrategySeriesCache, validateStrategyConfig } from './strategyEngine.ts';

const DATA_DIR = path.resolve(process.cwd(), 'data');
const STATE_FILE = path.join(DATA_DIR, 'ai-trading-state.json');

interface PersistedAiState {
  symbols: string[];
  strategies: StrategyRecord[];
  backtests: BacktestResult[];
  optimizations: OptimizationReport[];
  positions: AiPaperPosition[];
  trades: AiPaperTrade[];
  peakEquityUsd: number;
  risk: PortfolioRiskConfig;
  engine: AiEngineRuntime;
  assistantHistory: AiAssistantMessage[];
  updatedAt: string;
}

function createStarterTemplates(): StrategyRecord[] {
  const now = new Date().toISOString();
  const emaPullback: StrategyConfig = {
    name: 'EMA Trend Pullback (Template)',
    description:
      'Long-only trend-following template that enters when EMA 20 is above EMA 50 and RSI recovers above 42 with a higher-timeframe EMA 50 trend filter.',
    symbol: 'BTCUSDT',
    timeframe: '1h',
    direction: 'LONG',
    marketType: 'spot',
    trendFilter: {
      enabled: true,
      timeframe: '1d',
      emaPeriod: 50,
      requireAboveForLong: true,
      requireBelowForShort: false,
    },
    entryLong: {
      logic: 'AND',
      conditions: [
        { left: { kind: 'indicator', indicator: 'ema', period: 20 }, operator: 'gt', right: { kind: 'indicator', indicator: 'ema', period: 50 } },
        { left: { kind: 'indicator', indicator: 'rsi', period: 14 }, operator: 'crosses_above', right: { kind: 'constant', value: 42 } },
      ],
    },
    exitLong: {
      logic: 'OR',
      conditions: [
        { left: { kind: 'indicator', indicator: 'rsi', period: 14 }, operator: 'gt', right: { kind: 'constant', value: 72 } },
        { left: { kind: 'indicator', indicator: 'ema', period: 20 }, operator: 'crosses_below', right: { kind: 'indicator', indicator: 'ema', period: 50 } },
      ],
    },
    risk: {
      stopLossType: 'atr',
      stopLossValue: 2,
      takeProfitType: 'atr',
      takeProfitValue: 4,
      riskPerTradePct: 1,
      maxPositionPct: 25,
      maxHoldBars: 96,
    },
    fees: {
      makerBps: 10,
      takerBps: 10,
      slippageBps: 5,
      fundingRate8hBps: 0,
    },
  };

  const bbMeanReversion: StrategyConfig = {
    name: 'Bollinger Mean Reversion (Template)',
    description:
      'Range-oriented template that looks for oversold closes below the lower Bollinger Band with confirming RSI recovery.',
    symbol: 'ETHUSDT',
    timeframe: '1h',
    direction: 'LONG',
    marketType: 'spot',
    entryLong: {
      logic: 'AND',
      conditions: [
        { left: { kind: 'indicator', indicator: 'bb_pct_b', period: 20, stdDev: 2 }, operator: 'lt', right: { kind: 'constant', value: 0.1 } },
        { left: { kind: 'indicator', indicator: 'rsi', period: 14 }, operator: 'lt', right: { kind: 'constant', value: 35 } },
      ],
    },
    exitLong: {
      logic: 'OR',
      conditions: [
        { left: { kind: 'indicator', indicator: 'price' }, operator: 'gte', right: { kind: 'indicator', indicator: 'bb_middle', period: 20, stdDev: 2 } },
        { left: { kind: 'indicator', indicator: 'rsi', period: 14 }, operator: 'gt', right: { kind: 'constant', value: 62 } },
      ],
    },
    risk: {
      stopLossType: 'percent',
      stopLossValue: 2.2,
      takeProfitType: 'percent',
      takeProfitValue: 3.8,
      riskPerTradePct: 0.75,
      maxPositionPct: 20,
      maxHoldBars: 48,
    },
    fees: {
      makerBps: 10,
      takerBps: 10,
      slippageBps: 5,
      fundingRate8hBps: 0,
    },
  };

  const macdBreakout: StrategyConfig = {
    name: 'SuperTrend + MACD Momentum (Template)',
    description:
      'Bidirectional research template combining SuperTrend direction with MACD histogram flips on perpetual-style paper markets.',
    symbol: 'SOLUSDT',
    timeframe: '4h',
    direction: 'BOTH',
    marketType: 'perp',
    entryLong: {
      logic: 'AND',
      conditions: [
        { left: { kind: 'indicator', indicator: 'supertrend_dir', period: 10, multiplier: 3 }, operator: 'eq', right: { kind: 'constant', value: 1 } },
        { left: { kind: 'indicator', indicator: 'macd_hist', fastPeriod: 12, slowPeriod: 26, signalPeriod: 9 }, operator: 'crosses_above', right: { kind: 'constant', value: 0 } },
      ],
    },
    exitLong: {
      logic: 'OR',
      conditions: [
        { left: { kind: 'indicator', indicator: 'supertrend_dir', period: 10, multiplier: 3 }, operator: 'eq', right: { kind: 'constant', value: -1 } },
      ],
    },
    entryShort: {
      logic: 'AND',
      conditions: [
        { left: { kind: 'indicator', indicator: 'supertrend_dir', period: 10, multiplier: 3 }, operator: 'eq', right: { kind: 'constant', value: -1 } },
        { left: { kind: 'indicator', indicator: 'macd_hist', fastPeriod: 12, slowPeriod: 26, signalPeriod: 9 }, operator: 'crosses_below', right: { kind: 'constant', value: 0 } },
      ],
    },
    exitShort: {
      logic: 'OR',
      conditions: [
        { left: { kind: 'indicator', indicator: 'supertrend_dir', period: 10, multiplier: 3 }, operator: 'eq', right: { kind: 'constant', value: 1 } },
      ],
    },
    risk: {
      stopLossType: 'atr',
      stopLossValue: 2.2,
      takeProfitType: 'atr',
      takeProfitValue: 4.5,
      riskPerTradePct: 0.8,
      maxPositionPct: 20,
      maxHoldBars: 60,
    },
    fees: {
      makerBps: 6,
      takerBps: 10,
      slippageBps: 6,
      fundingRate8hBps: 1,
    },
  };

  return [
    {
      id: 'tpl_ema_pullback',
      version: 1,
      status: 'DRAFT',
      source: 'template',
      config: emaPullback,
      explanation: {
        entryRationale: 'Enters LONG on pullbacks within an established uptrend once short-term momentum recovers.',
        exitRationale: 'Exits on RSI overbought reading, trend cross-down, or ATR-based stop/target.',
        marketRegime: 'Trending bull markets.',
        majorRisks: ['Late trend reversals', 'Extended drawdowns if daily EMA lags sharp selloffs'],
        weaknesses: ['Whipsaws during sideways chop; requires backtest verification before paper trading.'],
      },
      createdAt: now,
      updatedAt: now,
      versions: [{ version: 1, createdAt: now, note: 'Initial research template', config: emaPullback }],
    },
    {
      id: 'tpl_bb_reversion',
      version: 1,
      status: 'DRAFT',
      source: 'template',
      config: bbMeanReversion,
      explanation: {
        entryRationale: 'Buys statistically stretched dips below the lower Bollinger Band when RSI is oversold.',
        exitRationale: 'Takes profit back near the Bollinger middle band or when RSI rebounds.',
        marketRegime: 'Mean-reverting / ranging markets.',
        majorRisks: ['Catching falling knives during strong downtrends'],
        weaknesses: ['No higher-timeframe trend filter by default; vulnerable in breakdowns.'],
      },
      createdAt: now,
      updatedAt: now,
      versions: [{ version: 1, createdAt: now, note: 'Initial research template', config: bbMeanReversion }],
    },
    {
      id: 'tpl_supertrend_macd',
      version: 1,
      status: 'DRAFT',
      source: 'template',
      config: macdBreakout,
      explanation: {
        entryRationale: 'Trades both LONG and SHORT momentum turns aligned with SuperTrend direction.',
        exitRationale: 'Exits when SuperTrend flips direction or ATR stop/target hits.',
        marketRegime: 'High-momentum directional swings.',
        majorRisks: ['Consecutive whipsaw stops in tight ranges', 'Funding drag on multi-day positions'],
        weaknesses: ['4h signals can lag rapid intrabar reversals.'],
      },
      createdAt: now,
      updatedAt: now,
      versions: [{ version: 1, createdAt: now, note: 'Initial research template', config: macdBreakout }],
    },
  ];
}

function defaultState(): PersistedAiState {
  const startCap = 10_000;
  return {
    symbols: [...DEFAULT_SYMBOLS],
    strategies: createStarterTemplates(),
    backtests: [],
    optimizations: [],
    positions: [],
    trades: [],
    peakEquityUsd: startCap,
    risk: {
      aiStartingCapitalUsd: startCap,
      aiAllocationUsd: startCap,
      aiMaxRiskPerTradePct: 1.5,
      aiMaxPositionSizeUsd: 2_500,
      aiMaxDailyLossUsd: 300,
      aiMaxSimultaneousTrades: 3,
      aiMaxDrawdownPct: 12,
      aiPaused: false,
      aiPauseReason: null,
      arbAllocationUsd: 2_500,
      arbMaxDailyLossWeth: 0.02,
      arbMaxDrawdownPct: 8,
      arbPaused: false,
      arbPauseReason: null,
    },
    engine: {
      autoEnabled: false,
      lastTickAt: null,
      lastTickStatus: 'Stopped (enable Auto AI Paper Runner to evaluate PAPER TRADING strategies on real closed candles)',
      cyclesCompleted: 0,
      lastError: null,
      liveModeLocked: true,
    },
    assistantHistory: [],
    updatedAt: new Date().toISOString(),
  };
}

export class AiTradingStore {
  private readonly stateFilePath: string;
  private state: PersistedAiState;
  private timer: NodeJS.Timeout | null = null;
  private isTicking = false;
  private lastEvaluatedCandleByStrategy = new Map<string, number>();

  constructor(stateFilePath: string = STATE_FILE) {
    this.stateFilePath = stateFilePath;
    this.state = this.loadState();
  }

  private loadState(): PersistedAiState {
    try {
      if (fs.existsSync(this.stateFilePath)) {
        const raw = fs.readFileSync(this.stateFilePath, 'utf8');
        const parsed = JSON.parse(raw) as Partial<PersistedAiState>;
        const base = defaultState();
        return {
          ...base,
          ...parsed,
          risk: { ...base.risk, ...(parsed.risk ?? {}) },
          engine: { ...base.engine, ...(parsed.engine ?? {}), liveModeLocked: true },
          symbols:
            Array.isArray(parsed.symbols) && parsed.symbols.length > 0
              ? parsed.symbols
              : base.symbols,
          strategies:
            Array.isArray(parsed.strategies) && parsed.strategies.length > 0
              ? parsed.strategies
              : base.strategies,
          backtests: Array.isArray(parsed.backtests) ? parsed.backtests : [],
          optimizations: Array.isArray(parsed.optimizations) ? parsed.optimizations : [],
          positions: Array.isArray(parsed.positions) ? parsed.positions : [],
          trades: Array.isArray(parsed.trades) ? parsed.trades : [],
          assistantHistory: Array.isArray(parsed.assistantHistory) ? parsed.assistantHistory : [],
        };
      }
    } catch {
      // Fall back cleanly if corrupt file exists
    }
    const fresh = defaultState();
    this.saveState(fresh);
    return fresh;
  }

  private saveState(target: PersistedAiState = this.state): void {
    try {
      const dir = path.dirname(this.stateFilePath);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
      target.updatedAt = new Date().toISOString();
      const tmp = `${this.stateFilePath}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(target, null, 2), 'utf8');
      fs.renameSync(tmp, this.stateFilePath);
    } catch (err) {
      console.error('Failed to persist AI trading state:', err);
    }
  }

  startScheduler(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      if (this.state.engine.autoEnabled) {
        this.runEngineTick().catch((err) => {
          this.state.engine.lastError = err instanceof Error ? err.message : String(err);
          this.saveState();
        });
      }
    }, 60_000);
  }

  stopScheduler(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  computeSummary(): AiPortfolioSummary {
    const startingCapitalUsd = this.state.risk.aiStartingCapitalUsd;
    const realizedPnlUsd = this.state.trades.reduce((a, t) => a + t.netPnlUsd, 0);
    const totalFeesUsd = this.state.trades.reduce((a, t) => a + t.feesUsd, 0);
    const totalSlippageUsd = this.state.trades.reduce((a, t) => a + t.slippageUsd, 0);
    const openNotionalUsd = this.state.positions.reduce((a, p) => a + p.notionalUsd, 0);
    const unrealizedPnlUsd = this.state.positions.reduce((a, p) => a + p.unrealizedPnlUsd, 0);
    const cashBalanceUsd = startingCapitalUsd + realizedPnlUsd - openNotionalUsd;
    const totalEquityUsd = startingCapitalUsd + realizedPnlUsd + unrealizedPnlUsd;

    if (totalEquityUsd > this.state.peakEquityUsd) {
      this.state.peakEquityUsd = totalEquityUsd;
    }
    const peakEquityUsd = Math.max(startingCapitalUsd, this.state.peakEquityUsd);
    const currentDrawdownPct =
      peakEquityUsd > 0 ? Math.max(0, ((peakEquityUsd - totalEquityUsd) / peakEquityUsd) * 100) : 0;

    const startOfDay = new Date();
    startOfDay.setUTCHours(0, 0, 0, 0);
    const todayRealizedPnlUsd = this.state.trades
      .filter((t) => t.exitTime >= startOfDay.getTime())
      .reduce((a, t) => a + t.netPnlUsd, 0);

    const wins = this.state.trades.filter((t) => t.netPnlUsd > 0).length;
    const winRatePct = this.state.trades.length > 0 ? (wins / this.state.trades.length) * 100 : 0;

    return {
      startingCapitalUsd,
      cashBalanceUsd,
      openNotionalUsd,
      unrealizedPnlUsd,
      realizedPnlUsd,
      totalEquityUsd,
      totalReturnPct:
        startingCapitalUsd > 0 ? ((totalEquityUsd - startingCapitalUsd) / startingCapitalUsd) * 100 : 0,
      todayRealizedPnlUsd,
      peakEquityUsd,
      currentDrawdownPct,
      totalFeesUsd,
      totalSlippageUsd,
      openPositionsCount: this.state.positions.length,
      closedTradesCount: this.state.trades.length,
      winRatePct,
    };
  }

  getState(): AiPlatformState {
    return {
      symbols: [...this.state.symbols],
      strategies: this.state.strategies,
      backtests: this.state.backtests.slice(0, 30),
      optimizations: this.state.optimizations.slice(0, 20),
      positions: this.state.positions,
      trades: this.state.trades.slice(0, 200),
      risk: this.state.risk,
      engine: this.state.engine,
      assistantHistory: this.state.assistantHistory.slice(-40),
      summary: this.computeSummary(),
      geminiConfigured: isGeminiConfigured(),
      liveModeLocked: true,
      updatedAt: this.state.updatedAt,
    };
  }

  addSymbol(raw: string): string[] {
    const sym = normalizeSymbol(raw);
    if (!this.state.symbols.includes(sym)) {
      this.state.symbols.push(sym);
      this.saveState();
    }
    return [...this.state.symbols];
  }

  createStrategy(input: {
    config: StrategyConfig;
    explanation: StrategyExplanation;
    source: StrategyRecord['source'];
    originalPrompt?: string;
    parentStrategyId?: string;
  }): StrategyRecord {
    const validated = validateStrategyConfig(input.config);
    const now = new Date().toISOString();
    const record: StrategyRecord = {
      id: `strat_${crypto.randomUUID().slice(0, 10)}`,
      version: 1,
      status: 'DRAFT',
      source: input.source,
      config: validated,
      explanation: input.explanation,
      createdAt: now,
      updatedAt: now,
      originalPrompt: input.originalPrompt,
      parentStrategyId: input.parentStrategyId,
      versions: [{ version: 1, createdAt: now, note: 'Initial version created', config: validated }],
    };
    this.state.strategies.unshift(record);
    this.saveState();
    return record;
  }

  updateStrategy(id: string, rawConfig: unknown, note = 'Updated strategy rules'): StrategyRecord {
    const idx = this.state.strategies.findIndex((s) => s.id === id);
    if (idx === -1) throw new Error('Strategy not found.');
    const validated = validateStrategyConfig(rawConfig);
    const existing = this.state.strategies[idx];
    const nextVersion = existing.version + 1;
    const now = new Date().toISOString();
    const updated: StrategyRecord = {
      ...existing,
      version: nextVersion,
      config: validated,
      updatedAt: now,
      versions: [
        { version: nextVersion, createdAt: now, note, config: validated },
        ...existing.versions.slice(0, 19),
      ],
    };
    this.state.strategies[idx] = updated;
    this.saveState();
    return updated;
  }

  updateStrategyStatus(id: string, status: StrategyStatus): StrategyRecord {
    const allowed: StrategyStatus[] = [
      'DRAFT',
      'TESTING',
      'VALIDATED',
      'PAPER TRADING',
      'PAUSED',
      'REJECTED',
    ];
    if (!allowed.includes(status)) {
      throw new Error(`Invalid strategy status: ${status}`);
    }
    const strat = this.state.strategies.find((s) => s.id === id);
    if (!strat) throw new Error('Strategy not found.');
    strat.status = status;
    strat.updatedAt = new Date().toISOString();
    this.saveState();
    return strat;
  }

  deleteStrategy(id: string): void {
    const hasOpen = this.state.positions.some((p) => p.strategyId === id);
    if (hasOpen) {
      throw new Error('Close open paper positions for this strategy before deleting it.');
    }
    this.state.strategies = this.state.strategies.filter((s) => s.id !== id);
    this.saveState();
  }

  recordBacktest(result: BacktestResult): void {
    this.state.backtests.unshift(result);
    if (this.state.backtests.length > 50) this.state.backtests.length = 50;
    if (result.strategyId) {
      const strat = this.state.strategies.find((s) => s.id === result.strategyId);
      if (strat) {
        strat.lastBacktestId = result.id;
        strat.lastBacktestSummary = result.metrics;
        if (strat.status === 'DRAFT') strat.status = 'TESTING';
        strat.updatedAt = new Date().toISOString();
      }
    }
    this.saveState();
  }

  recordOptimization(report: OptimizationReport): void {
    this.state.optimizations.unshift(report);
    if (this.state.optimizations.length > 30) this.state.optimizations.length = 30;
    if (report.strategyId) {
      const strat = this.state.strategies.find((s) => s.id === report.strategyId);
      if (strat) {
        strat.lastOptimizationId = report.id;
        strat.updatedAt = new Date().toISOString();
      }
    }
    this.saveState();
  }

  updateRiskConfig(patch: Partial<PortfolioRiskConfig>): PortfolioRiskConfig {
    const r = this.state.risk;
    if (patch.aiStartingCapitalUsd !== undefined && Number.isFinite(patch.aiStartingCapitalUsd)) {
      r.aiStartingCapitalUsd = Math.max(100, Math.min(10_000_000, patch.aiStartingCapitalUsd));
    }
    if (patch.aiAllocationUsd !== undefined && Number.isFinite(patch.aiAllocationUsd)) {
      r.aiAllocationUsd = Math.max(100, Math.min(10_000_000, patch.aiAllocationUsd));
    }
    if (patch.aiMaxRiskPerTradePct !== undefined && Number.isFinite(patch.aiMaxRiskPerTradePct)) {
      r.aiMaxRiskPerTradePct = Math.max(0.1, Math.min(10, patch.aiMaxRiskPerTradePct));
    }
    if (patch.aiMaxPositionSizeUsd !== undefined && Number.isFinite(patch.aiMaxPositionSizeUsd)) {
      r.aiMaxPositionSizeUsd = Math.max(25, Math.min(10_000_000, patch.aiMaxPositionSizeUsd));
    }
    if (patch.aiMaxDailyLossUsd !== undefined && Number.isFinite(patch.aiMaxDailyLossUsd)) {
      r.aiMaxDailyLossUsd = Math.max(10, Math.min(1_000_000, patch.aiMaxDailyLossUsd));
    }
    if (patch.aiMaxSimultaneousTrades !== undefined && Number.isFinite(patch.aiMaxSimultaneousTrades)) {
      r.aiMaxSimultaneousTrades = Math.max(1, Math.min(20, Math.round(patch.aiMaxSimultaneousTrades)));
    }
    if (patch.aiMaxDrawdownPct !== undefined && Number.isFinite(patch.aiMaxDrawdownPct)) {
      r.aiMaxDrawdownPct = Math.max(1, Math.min(50, patch.aiMaxDrawdownPct));
    }
    if (typeof patch.aiPaused === 'boolean') {
      r.aiPaused = patch.aiPaused;
      if (!patch.aiPaused) r.aiPauseReason = null;
    }
    if (patch.arbAllocationUsd !== undefined && Number.isFinite(patch.arbAllocationUsd)) {
      r.arbAllocationUsd = Math.max(100, Math.min(10_000_000, patch.arbAllocationUsd));
    }
    if (patch.arbMaxDailyLossWeth !== undefined && Number.isFinite(patch.arbMaxDailyLossWeth)) {
      r.arbMaxDailyLossWeth = Math.max(0.0001, Math.min(10, patch.arbMaxDailyLossWeth));
    }
    if (patch.arbMaxDrawdownPct !== undefined && Number.isFinite(patch.arbMaxDrawdownPct)) {
      r.arbMaxDrawdownPct = Math.max(1, Math.min(50, patch.arbMaxDrawdownPct));
    }
    if (typeof patch.arbPaused === 'boolean') {
      r.arbPaused = patch.arbPaused;
      if (!patch.arbPaused) r.arbPauseReason = null;
    }
    this.saveState();
    return { ...this.state.risk };
  }

  setAutoEnabled(enabled: boolean): AiEngineRuntime {
    this.state.engine.autoEnabled = enabled;
    this.state.engine.lastTickStatus = enabled
      ? 'Running — monitoring PAPER TRADING strategies on real closed candles'
      : 'Stopped by user';
    this.saveState();
    return { ...this.state.engine };
  }

  appendAssistantMessages(userText: string, assistantMsg: AiAssistantMessage): void {
    this.state.assistantHistory.push({
      id: `msg_${crypto.randomUUID().slice(0, 8)}`,
      role: 'user',
      content: userText,
      createdAt: new Date().toISOString(),
    });
    this.state.assistantHistory.push(assistantMsg);
    if (this.state.assistantHistory.length > 50) {
      this.state.assistantHistory = this.state.assistantHistory.slice(-50);
    }
    this.saveState();
  }

  private enforceRiskLimits(): string | null {
    const summary = this.computeSummary();
    if (this.state.risk.aiPaused) {
      return this.state.risk.aiPauseReason || 'AI Trading Engine is paused.';
    }
    if (summary.todayRealizedPnlUsd <= -Math.abs(this.state.risk.aiMaxDailyLossUsd)) {
      this.state.risk.aiPaused = true;
      this.state.risk.aiPauseReason = `Daily loss circuit breaker triggered (${summary.todayRealizedPnlUsd.toFixed(2)} USD <= -$${this.state.risk.aiMaxDailyLossUsd.toFixed(2)}).`;
      this.saveState();
      return this.state.risk.aiPauseReason;
    }
    if (summary.currentDrawdownPct >= this.state.risk.aiMaxDrawdownPct) {
      this.state.risk.aiPaused = true;
      this.state.risk.aiPauseReason = `Max drawdown circuit breaker triggered (${summary.currentDrawdownPct.toFixed(2)}% >= ${this.state.risk.aiMaxDrawdownPct.toFixed(2)}%).`;
      this.saveState();
      return this.state.risk.aiPauseReason;
    }
    return null;
  }

  async openPaperPosition(input: {
    strategyId?: string;
    strategyName?: string;
    symbol: string;
    interval?: MarketInterval;
    side: 'LONG' | 'SHORT';
    marketType?: 'spot' | 'perp';
    notionalUsd: number;
    stopLossPct?: number;
    takeProfitPct?: number;
    stopLossPrice?: number | null;
    takeProfitPrice?: number | null;
    feeBps?: number;
    slippageBps?: number;
    source: 'auto' | 'manual';
    explicitRawPrice?: number;
  }): Promise<AiPaperPosition> {
    const blocked = this.enforceRiskLimits();
    if (blocked) throw new Error(blocked);

    const symbol = normalizeSymbol(input.symbol);
    const summary = this.computeSummary();

    if (this.state.positions.length >= this.state.risk.aiMaxSimultaneousTrades) {
      throw new Error(
        `Max simultaneous AI trades reached (${this.state.risk.aiMaxSimultaneousTrades}).`
      );
    }

    const notionalUsd = Math.max(10, Math.min(input.notionalUsd, this.state.risk.aiMaxPositionSizeUsd));
    if (notionalUsd > summary.cashBalanceUsd) {
      throw new Error(
        `Insufficient AI paper cash balance ($${summary.cashBalanceUsd.toFixed(2)} available, requested $${notionalUsd.toFixed(2)}).`
      );
    }

    const rawPrice =
      input.explicitRawPrice && input.explicitRawPrice > 0
        ? input.explicitRawPrice
        : (await fetchMarketTicker(symbol, true)).price;
    const slippageRate = (input.slippageBps ?? 5) / 10_000;
    const feeRate = (input.feeBps ?? 10) / 10_000;
    const fillPrice =
      input.side === 'LONG' ? rawPrice * (1 + slippageRate) : rawPrice * (1 - slippageRate);
    const quantity = notionalUsd / fillPrice;
    const entryFeeUsd = notionalUsd * feeRate;
    const entrySlippageUsd = Math.abs(fillPrice - rawPrice) * quantity;

    let stopLossPrice: number | null = input.stopLossPrice ?? null;
    let takeProfitPrice: number | null = input.takeProfitPrice ?? null;
    if (stopLossPrice === null && input.stopLossPct && input.stopLossPct > 0) {
      stopLossPrice =
        input.side === 'LONG'
          ? fillPrice * (1 - input.stopLossPct / 100)
          : fillPrice * (1 + input.stopLossPct / 100);
    }
    if (takeProfitPrice === null && input.takeProfitPct && input.takeProfitPct > 0) {
      takeProfitPrice =
        input.side === 'LONG'
          ? fillPrice * (1 + input.takeProfitPct / 100)
          : fillPrice * (1 - input.takeProfitPct / 100);
    }

    // Enforce per-trade risk budget when a stop loss is set
    if (stopLossPrice !== null && fillPrice > 0) {
      const stopDistancePct = (Math.abs(fillPrice - stopLossPrice) / fillPrice) * 100;
      const dollarRiskUsd = notionalUsd * (stopDistancePct / 100);
      const maxAllowedRiskUsd =
        Math.max(100, summary.totalEquityUsd) * (this.state.risk.aiMaxRiskPerTradePct / 100);
      if (dollarRiskUsd > maxAllowedRiskUsd * 1.02) {
        throw new Error(
          `Order risk ($${dollarRiskUsd.toFixed(2)}) exceeds max risk per trade (${this.state.risk.aiMaxRiskPerTradePct}% = $${maxAllowedRiskUsd.toFixed(2)}). Reduce size or tighten stop loss.`
        );
      }
    }

    const ticker = { price: rawPrice };

    const pos: AiPaperPosition = {
      id: `pos_${crypto.randomUUID().slice(0, 10)}`,
      strategyId: input.strategyId ?? 'manual_ai',
      strategyName: input.strategyName ?? 'Manual AI Paper Order',
      symbol,
      interval: input.interval ?? '1h',
      side: input.side,
      marketType: input.marketType ?? (input.side === 'SHORT' ? 'perp' : 'spot'),
      status: 'OPEN',
      entryTime: Date.now(),
      entryPrice: fillPrice,
      currentPrice: ticker.price,
      quantity,
      notionalUsd,
      stopLossPrice,
      takeProfitPrice,
      unrealizedPnlUsd:
        input.side === 'LONG'
          ? (ticker.price - fillPrice) * quantity - entryFeeUsd
          : (fillPrice - ticker.price) * quantity - entryFeeUsd,
      unrealizedPnlPct:
        notionalUsd > 0
          ? (((input.side === 'LONG' ? ticker.price - fillPrice : fillPrice - ticker.price) * quantity -
              entryFeeUsd) /
              notionalUsd) *
            100
          : 0,
      entryFeeUsd,
      entrySlippageUsd,
      source: input.source,
      lastUpdated: Date.now(),
    };

    this.state.positions.unshift(pos);
    this.saveState();
    return pos;
  }

  async closePaperPosition(
    positionId: string,
    reason: AiPaperTrade['exitReason'] = 'MANUAL',
    explicitRawPrice?: number
  ): Promise<AiPaperTrade> {
    const idx = this.state.positions.findIndex((p) => p.id === positionId);
    if (idx === -1) throw new Error('Open position not found.');
    const pos = this.state.positions[idx];

    const rawPrice =
      explicitRawPrice && explicitRawPrice > 0
        ? explicitRawPrice
        : (await fetchMarketTicker(pos.symbol, true)).price;

    const strat = this.state.strategies.find((s) => s.id === pos.strategyId);
    const feeRate = (strat?.config.fees.takerBps ?? 10) / 10_000;
    const slippageRate = (strat?.config.fees.slippageBps ?? 5) / 10_000;

    const exitPrice =
      pos.side === 'LONG' ? rawPrice * (1 - slippageRate) : rawPrice * (1 + slippageRate);
    const exitFeeUsd = pos.quantity * exitPrice * feeRate;
    const exitSlippageUsd = Math.abs(exitPrice - rawPrice) * pos.quantity;

    const grossPnlUsd =
      pos.side === 'LONG'
        ? (rawPrice - pos.entryPrice) * pos.quantity
        : (pos.entryPrice - rawPrice) * pos.quantity;
    const feesUsd = pos.entryFeeUsd + exitFeeUsd;
    const slippageUsd = pos.entrySlippageUsd + exitSlippageUsd;
    const netPnlUsd =
      (pos.side === 'LONG'
        ? (exitPrice - pos.entryPrice) * pos.quantity
        : (pos.entryPrice - exitPrice) * pos.quantity) - feesUsd;

    const trade: AiPaperTrade = {
      id: `tr_${crypto.randomUUID().slice(0, 10)}`,
      positionId: pos.id,
      strategyId: pos.strategyId,
      strategyName: pos.strategyName,
      symbol: pos.symbol,
      interval: pos.interval,
      side: pos.side,
      marketType: pos.marketType,
      source: pos.source,
      entryTime: pos.entryTime,
      exitTime: Date.now(),
      entryPrice: pos.entryPrice,
      exitPrice,
      quantity: pos.quantity,
      notionalUsd: pos.notionalUsd,
      grossPnlUsd,
      feesUsd,
      slippageUsd,
      netPnlUsd,
      returnPct: pos.notionalUsd > 0 ? (netPnlUsd / pos.notionalUsd) * 100 : 0,
      exitReason: reason,
      simulated: true,
    };

    this.state.positions.splice(idx, 1);
    this.state.trades.unshift(trade);
    this.enforceRiskLimits();
    this.saveState();
    return trade;
  }

  async runEngineTick(): Promise<{ status: string; evaluated: number; actions: string[] }> {
    if (this.isTicking) {
      return { status: 'Skipped — tick already running', evaluated: 0, actions: [] };
    }
    this.isTicking = true;
    const actions: string[] = [];
    let evaluated = 0;

    try {
      // 1. Mark-to-market open positions & check SL/TP using real live tickers
      for (const pos of [...this.state.positions]) {
        try {
          const ticker = await fetchMarketTicker(pos.symbol, true);
          pos.currentPrice = ticker.price;
          const rawPnl =
            pos.side === 'LONG'
              ? (ticker.price - pos.entryPrice) * pos.quantity
              : (pos.entryPrice - ticker.price) * pos.quantity;
          pos.unrealizedPnlUsd = rawPnl - pos.entryFeeUsd;
          pos.unrealizedPnlPct = pos.notionalUsd > 0 ? (pos.unrealizedPnlUsd / pos.notionalUsd) * 100 : 0;
          pos.lastUpdated = Date.now();

          if (pos.stopLossPrice !== null) {
            const hitSl =
              (pos.side === 'LONG' && ticker.price <= pos.stopLossPrice) ||
              (pos.side === 'SHORT' && ticker.price >= pos.stopLossPrice);
            if (hitSl) {
              await this.closePaperPosition(pos.id, 'STOP_LOSS', ticker.price);
              actions.push(`Closed ${pos.side} ${pos.symbol} on STOP_LOSS at $${ticker.price.toFixed(2)}`);
              continue;
            }
          }
          if (pos.takeProfitPrice !== null) {
            const hitTp =
              (pos.side === 'LONG' && ticker.price >= pos.takeProfitPrice) ||
              (pos.side === 'SHORT' && ticker.price <= pos.takeProfitPrice);
            if (hitTp) {
              await this.closePaperPosition(pos.id, 'TAKE_PROFIT', ticker.price);
              actions.push(`Closed ${pos.side} ${pos.symbol} on TAKE_PROFIT at $${ticker.price.toFixed(2)}`);
              continue;
            }
          }
        } catch (err) {
          actions.push(`Ticker check failed for ${pos.symbol}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }

      const riskBlock = this.enforceRiskLimits();
      if (riskBlock) {
        this.state.engine.lastTickAt = Date.now();
        this.state.engine.cyclesCompleted += 1;
        this.state.engine.lastTickStatus = `Paused by risk limit: ${riskBlock}`;
        this.saveState();
        return { status: this.state.engine.lastTickStatus, evaluated, actions };
      }

      // 2. Evaluate active PAPER TRADING strategies on latest closed candle
      const activeStrats = this.state.strategies.filter((s) => s.status === 'PAPER TRADING');
      const evalErrors: string[] = [];
      for (const strat of activeStrats) {
        evaluated += 1;
        try {
          const klines = await fetchMarketKlines(strat.config.symbol, strat.config.timeframe, 220, true);
          const closed = klines.candles.filter((c) => c.closed);
          if (closed.length < 30) continue;
          const lastBar = closed[closed.length - 1];
          const prevEvaluated = this.lastEvaluatedCandleByStrategy.get(strat.id);
          if (prevEvaluated === lastBar.closeTime) continue;

          let htfCandles = null;
          if (strat.config.trendFilter?.enabled) {
            const htf = await fetchMarketKlines(strat.config.symbol, strat.config.trendFilter.timeframe, 120);
            htfCandles = htf.candles.filter((c) => c.closed);
          }

          const cache = new StrategySeriesCache(closed);
          const signals = evaluateBarSignals(strat.config, cache, closed.length - 1, lastBar.closeTime, htfCandles);

          const existingPos = this.state.positions.find(
            (p) => p.strategyId === strat.id && p.symbol === strat.config.symbol
          );

          if (existingPos) {
            const shouldExit =
              (existingPos.side === 'LONG' && (signals.exitLong || signals.enterShort)) ||
              (existingPos.side === 'SHORT' && (signals.exitShort || signals.enterLong));
            if (shouldExit) {
              await this.closePaperPosition(existingPos.id, 'SIGNAL');
              actions.push(`Signal exit: closed ${existingPos.side} ${existingPos.symbol} (${strat.config.name})`);
            }
          } else if (signals.enterLong || signals.enterShort) {
            const side: 'LONG' | 'SHORT' = signals.enterLong ? 'LONG' : 'SHORT';
            const summary = this.computeSummary();
            const atr = computeATR(closed, 14)[closed.length - 1] ?? lastBar.close * 0.015;
            const slDist =
              strat.config.risk.stopLossType === 'atr'
                ? atr * strat.config.risk.stopLossValue
                : lastBar.close * (strat.config.risk.stopLossValue / 100);
            const tpDist =
              strat.config.risk.takeProfitType === 'atr'
                ? atr * strat.config.risk.takeProfitValue
                : lastBar.close * (strat.config.risk.takeProfitValue / 100);
            const slFraction = Math.max(0.003, slDist / lastBar.close);
            const riskPct = Math.min(strat.config.risk.riskPerTradePct, this.state.risk.aiMaxRiskPerTradePct);
            const notionalUsd = Math.min(
              summary.cashBalanceUsd * 0.95,
              this.state.risk.aiMaxPositionSizeUsd,
              (summary.totalEquityUsd * (riskPct / 100)) / slFraction,
              summary.totalEquityUsd * (strat.config.risk.maxPositionPct / 100)
            );
            if (notionalUsd >= 10) {
              const stopLossPrice =
                side === 'LONG' ? lastBar.close - slDist : lastBar.close + slDist;
              const takeProfitPrice =
                side === 'LONG' ? lastBar.close + tpDist : lastBar.close - tpDist;
              await this.openPaperPosition({
                strategyId: strat.id,
                strategyName: strat.config.name,
                symbol: strat.config.symbol,
                interval: strat.config.timeframe,
                side,
                marketType: strat.config.marketType,
                notionalUsd,
                stopLossPrice,
                takeProfitPrice,
                feeBps: strat.config.fees.takerBps,
                slippageBps: strat.config.fees.slippageBps,
                source: 'auto',
              });
              actions.push(`Opened ${side} ${strat.config.symbol} ($${notionalUsd.toFixed(0)}) via ${strat.config.name}`);
            }
          }
          // Mark closed candle as evaluated only after evaluation & order actions succeed
          this.lastEvaluatedCandleByStrategy.set(strat.id, lastBar.closeTime);
        } catch (err) {
          const msg = `Eval error (${strat.config.name}): ${err instanceof Error ? err.message : String(err)}`;
          evalErrors.push(msg);
          actions.push(msg);
        }
      }

      this.state.engine.lastTickAt = Date.now();
      this.state.engine.cyclesCompleted += 1;
      this.state.engine.lastError = evalErrors.length > 0 ? evalErrors[0] : null;
      this.state.engine.lastTickStatus =
        activeStrats.length === 0
          ? 'No strategies in PAPER TRADING status — promote a tested strategy to start automated paper evaluation.'
          : actions.length > 0
            ? actions[0]
            : `Evaluated ${evaluated} active strateg${evaluated === 1 ? 'y' : 'ies'} — no new triggers on latest closed bar.`;
      this.saveState();
      return { status: this.state.engine.lastTickStatus, evaluated, actions };
    } finally {
      this.isTicking = false;
    }
  }
}
