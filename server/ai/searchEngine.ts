import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  ExchangeSource,
  MarketInterval,
  MarketKlinesResponse,
  SearchCandidateResult,
  SearchJobConfig,
  SearchJobRecord,
  SearchJobSummary,
  StrategyConfig,
  StrategyFamily,
} from '../../src/aiTypes.ts';
import { computeStrategyRiskScore, runBacktestOnCandles } from './backtester.ts';
import { fetchMarketKlines, normalizeSymbol } from './marketData.ts';
import {
  computeMultiObjectiveScore,
  computeOverfitting,
  computeRegimeStabilityScore,
} from './optimizer.ts';

const DATA_DIR = path.resolve(process.cwd(), 'data');
const JOBS_FILE = path.join(DATA_DIR, 'strategy-search-jobs.json');
const MAX_JOBS_STORED = 25;
const MAX_COMBINATIONS_CAP = 200;
const MAX_CONCURRENCY_CAP = 4;

export const DEFAULT_FAMILIES: StrategyFamily[] = [
  'adx_ema_trend',
  'ema_cross',
  'rsi_reversion',
  'macd_trend',
  'bb_reversion',
  'supertrend',
  'multi_indicator',
];

const VALID_FAMILIES = new Set<StrategyFamily>(DEFAULT_FAMILIES);
const VALID_INTERVALS = new Set<MarketInterval>(['15m', '1h', '4h', '1d']);

export interface StrategyCandidateSpec {
  strategyId: string;
  paramHash: string;
  family: StrategyFamily;
  label: string;
  params: Record<string, number | string | boolean>;
  config: StrategyConfig;
}

export function computeParamHash(
  family: StrategyFamily,
  symbol: string,
  interval: MarketInterval,
  params: Record<string, number | string | boolean>
): string {
  const sortedEntries = Object.entries(params).sort(([a], [b]) => a.localeCompare(b));
  const canonical = JSON.stringify({ family, symbol, interval, params: sortedEntries });
  return crypto.createHash('sha256').update(canonical).digest('hex').slice(0, 16);
}

export function computeSearchDedupKey(cfg: SearchJobConfig): string {
  const sortedFamilies = [...cfg.families].sort().join(',');
  return `${cfg.symbol}|${cfg.interval}|${cfg.limit}|${sortedFamilies}|${cfg.maxCombinations}|${cfg.includeShort ? 'B' : 'L'}`;
}

function baseFees(isPerp: boolean) {
  return {
    makerBps: isPerp ? 6 : 10,
    takerBps: 10,
    slippageBps: 5,
    spreadBps: 2,
    fundingRate8hBps: isPerp ? 1 : 0,
  };
}

/**
 * Deterministic bounded strategy search space generator.
 * Returns unique candidates deduplicated by SHA-256 parameter hash.
 */
export function buildBoundedSearchSpace(cfg: SearchJobConfig): StrategyCandidateSpec[] {
  const symbol = normalizeSymbol(cfg.symbol);
  const interval = cfg.interval;
  const direction = cfg.includeShort ? 'BOTH' : 'LONG';
  const marketType = cfg.includeShort ? 'perp' : 'spot';
  const specs: StrategyCandidateSpec[] = [];
  const seen = new Set<string>();

  const pushSpec = (
    family: StrategyFamily,
    label: string,
    params: Record<string, number | string | boolean>,
    strategyCfg: StrategyConfig
  ) => {
    const paramHash = computeParamHash(family, symbol, interval, params);
    if (seen.has(paramHash)) return;
    seen.add(paramHash);
    specs.push({
      strategyId: `disc_${paramHash.slice(0, 12)}`,
      paramHash,
      family,
      label,
      params,
      config: strategyCfg,
    });
  };

  for (const family of cfg.families) {
    if (family === 'adx_ema_trend') {
      for (const adx of [20, 22, 25]) {
        for (const [fast, slow] of [
          [12, 34],
          [20, 50],
        ] as const) {
          for (const [slAtr, tpAtr] of [
            [2.0, 4.5],
            [2.5, 5.5],
          ] as const) {
            pushSpec(
              family,
              `ADX>${adx} EMA${fast}/${slow} SL${slAtr}/TP${tpAtr}`,
              { adx, fast, slow, slAtr, tpAtr, dir: direction },
              {
                name: `ADX>${adx} EMA ${fast}/${slow} Trend`,
                description: `Trend-filtered ${direction} strategy requiring ADX > ${adx}, EMA ${fast}/${slow} alignment, and DI direction agreement.`,
                symbol,
                timeframe: interval,
                direction,
                marketType,
                entryLong: {
                  logic: 'AND',
                  conditions: [
                    { left: { kind: 'indicator', indicator: 'adx', period: 14 }, operator: 'gt', right: { kind: 'constant', value: adx } },
                    { left: { kind: 'indicator', indicator: 'ema', period: fast }, operator: 'gt', right: { kind: 'indicator', indicator: 'ema', period: slow } },
                    { left: { kind: 'indicator', indicator: 'plus_di', period: 14 }, operator: 'gt', right: { kind: 'indicator', indicator: 'minus_di', period: 14 } },
                  ],
                },
                exitLong: {
                  logic: 'OR',
                  conditions: [
                    { left: { kind: 'indicator', indicator: 'ema', period: fast }, operator: 'crosses_below', right: { kind: 'indicator', indicator: 'ema', period: slow } },
                  ],
                },
                entryShort: cfg.includeShort
                  ? {
                      logic: 'AND',
                      conditions: [
                        { left: { kind: 'indicator', indicator: 'adx', period: 14 }, operator: 'gt', right: { kind: 'constant', value: adx } },
                        { left: { kind: 'indicator', indicator: 'ema', period: fast }, operator: 'lt', right: { kind: 'indicator', indicator: 'ema', period: slow } },
                        { left: { kind: 'indicator', indicator: 'minus_di', period: 14 }, operator: 'gt', right: { kind: 'indicator', indicator: 'plus_di', period: 14 } },
                      ],
                    }
                  : undefined,
                exitShort: cfg.includeShort
                  ? {
                      logic: 'OR',
                      conditions: [
                        { left: { kind: 'indicator', indicator: 'ema', period: fast }, operator: 'crosses_above', right: { kind: 'indicator', indicator: 'ema', period: slow } },
                      ],
                    }
                  : undefined,
                risk: {
                  stopLossType: 'atr',
                  stopLossValue: slAtr,
                  takeProfitType: 'atr',
                  takeProfitValue: tpAtr,
                  riskPerTradePct: 1,
                  maxPositionPct: 25,
                  maxHoldBars: 120,
                },
                fees: baseFees(cfg.includeShort),
              }
            );
          }
        }
      }
    } else if (family === 'ema_cross') {
      for (const [fast, slow] of [
        [9, 21],
        [12, 26],
        [20, 50],
      ] as const) {
        for (const [slAtr, tpAtr] of [
          [1.8, 3.6],
          [2.5, 5.0],
        ] as const) {
          pushSpec(
            family,
            `EMA ${fast}/${slow} SL${slAtr}/TP${tpAtr}`,
            { fast, slow, slAtr, tpAtr, dir: direction },
            {
              name: `EMA ${fast}/${slow} Crossover`,
              description: `Classic EMA ${fast}/${slow} crossover with ATR stops.`,
              symbol,
              timeframe: interval,
              direction,
              marketType,
              entryLong: {
                logic: 'AND',
                conditions: [
                  { left: { kind: 'indicator', indicator: 'ema', period: fast }, operator: 'crosses_above', right: { kind: 'indicator', indicator: 'ema', period: slow } },
                ],
              },
              exitLong: {
                logic: 'OR',
                conditions: [
                  { left: { kind: 'indicator', indicator: 'ema', period: fast }, operator: 'crosses_below', right: { kind: 'indicator', indicator: 'ema', period: slow } },
                ],
              },
              entryShort: cfg.includeShort
                ? {
                    logic: 'AND',
                    conditions: [
                      { left: { kind: 'indicator', indicator: 'ema', period: fast }, operator: 'crosses_below', right: { kind: 'indicator', indicator: 'ema', period: slow } },
                    ],
                  }
                : undefined,
              exitShort: cfg.includeShort
                ? {
                    logic: 'OR',
                    conditions: [
                      { left: { kind: 'indicator', indicator: 'ema', period: fast }, operator: 'crosses_above', right: { kind: 'indicator', indicator: 'ema', period: slow } },
                    ],
                  }
                : undefined,
              risk: {
                stopLossType: 'atr',
                stopLossValue: slAtr,
                takeProfitType: 'atr',
                takeProfitValue: tpAtr,
                riskPerTradePct: 1,
                maxPositionPct: 25,
                maxHoldBars: 96,
              },
              fees: baseFees(cfg.includeShort),
            }
          );
        }
      }
    } else if (family === 'rsi_reversion') {
      for (const [low, high] of [
        [28, 72],
        [32, 68],
      ] as const) {
        for (const [slAtr, tpAtr] of [
          [1.8, 3.0],
          [2.2, 4.0],
        ] as const) {
          pushSpec(
            family,
            `RSI ${low}/${high} SL${slAtr}/TP${tpAtr}`,
            { low, high, slAtr, tpAtr, dir: direction },
            {
              name: `RSI ${low}/${high} Mean Reversion`,
              description: `Oscillator mean-reversion entering on RSI recovery from ${low}/${high}.`,
              symbol,
              timeframe: interval,
              direction,
              marketType,
              entryLong: {
                logic: 'AND',
                conditions: [
                  { left: { kind: 'indicator', indicator: 'rsi', period: 14 }, operator: 'crosses_above', right: { kind: 'constant', value: low } },
                ],
              },
              exitLong: {
                logic: 'OR',
                conditions: [
                  { left: { kind: 'indicator', indicator: 'rsi', period: 14 }, operator: 'gt', right: { kind: 'constant', value: 60 } },
                ],
              },
              entryShort: cfg.includeShort
                ? {
                    logic: 'AND',
                    conditions: [
                      { left: { kind: 'indicator', indicator: 'rsi', period: 14 }, operator: 'crosses_below', right: { kind: 'constant', value: high } },
                    ],
                  }
                : undefined,
              exitShort: cfg.includeShort
                ? {
                    logic: 'OR',
                    conditions: [
                      { left: { kind: 'indicator', indicator: 'rsi', period: 14 }, operator: 'lt', right: { kind: 'constant', value: 40 } },
                    ],
                  }
                : undefined,
              risk: {
                stopLossType: 'atr',
                stopLossValue: slAtr,
                takeProfitType: 'atr',
                takeProfitValue: tpAtr,
                riskPerTradePct: 0.8,
                maxPositionPct: 20,
                maxHoldBars: 48,
              },
              fees: baseFees(cfg.includeShort),
            }
          );
        }
      }
    } else if (family === 'macd_trend') {
      for (const adxGate of [0, 20]) {
        for (const [slAtr, tpAtr] of [
          [2.0, 4.0],
          [2.5, 5.5],
        ] as const) {
          pushSpec(
            family,
            `MACD 12/26/9${adxGate > 0 ? ` ADX>${adxGate}` : ''} SL${slAtr}/TP${tpAtr}`,
            { fast: 12, slow: 26, sig: 9, adxGate, slAtr, tpAtr, dir: direction },
            {
              name: `MACD Momentum${adxGate > 0 ? ` (ADX>${adxGate})` : ''}`,
              description: `MACD signal crossover${adxGate > 0 ? ` gated by ADX > ${adxGate}` : ''}.`,
              symbol,
              timeframe: interval,
              direction,
              marketType,
              entryLong: {
                logic: 'AND',
                conditions: [
                  { left: { kind: 'indicator', indicator: 'macd', fastPeriod: 12, slowPeriod: 26, signalPeriod: 9 }, operator: 'crosses_above', right: { kind: 'indicator', indicator: 'macd_signal', fastPeriod: 12, slowPeriod: 26, signalPeriod: 9 } },
                  ...(adxGate > 0
                    ? [{ left: { kind: 'indicator' as const, indicator: 'adx' as const, period: 14 }, operator: 'gt' as const, right: { kind: 'constant' as const, value: adxGate } }]
                    : []),
                ],
              },
              exitLong: {
                logic: 'OR',
                conditions: [
                  { left: { kind: 'indicator', indicator: 'macd', fastPeriod: 12, slowPeriod: 26, signalPeriod: 9 }, operator: 'crosses_below', right: { kind: 'indicator', indicator: 'macd_signal', fastPeriod: 12, slowPeriod: 26, signalPeriod: 9 } },
                ],
              },
              entryShort: cfg.includeShort
                ? {
                    logic: 'AND',
                    conditions: [
                      { left: { kind: 'indicator', indicator: 'macd', fastPeriod: 12, slowPeriod: 26, signalPeriod: 9 }, operator: 'crosses_below', right: { kind: 'indicator', indicator: 'macd_signal', fastPeriod: 12, slowPeriod: 26, signalPeriod: 9 } },
                      ...(adxGate > 0
                        ? [{ left: { kind: 'indicator' as const, indicator: 'adx' as const, period: 14 }, operator: 'gt' as const, right: { kind: 'constant' as const, value: adxGate } }]
                        : []),
                    ],
                  }
                : undefined,
              exitShort: cfg.includeShort
                ? {
                    logic: 'OR',
                    conditions: [
                      { left: { kind: 'indicator', indicator: 'macd', fastPeriod: 12, slowPeriod: 26, signalPeriod: 9 }, operator: 'crosses_above', right: { kind: 'indicator', indicator: 'macd_signal', fastPeriod: 12, slowPeriod: 26, signalPeriod: 9 } },
                    ],
                  }
                : undefined,
              risk: {
                stopLossType: 'atr',
                stopLossValue: slAtr,
                takeProfitType: 'atr',
                takeProfitValue: tpAtr,
                riskPerTradePct: 0.9,
                maxPositionPct: 22,
                maxHoldBars: 84,
              },
              fees: baseFees(cfg.includeShort),
            }
          );
        }
      }
    } else if (family === 'bb_reversion') {
      for (const sd of [2.0, 2.5]) {
        for (const adxMax of [25, 35]) {
          pushSpec(
            family,
            `BB(${sd}) ADX<${adxMax} Reversion`,
            { sd, adxMax, dir: direction },
            {
              name: `BB(${sd}) Reversion ADX<${adxMax}`,
              description: `Bollinger Band mean-reversion filtered to avoid extreme runaway trends (ADX < ${adxMax}).`,
              symbol,
              timeframe: interval,
              direction,
              marketType,
              entryLong: {
                logic: 'AND',
                conditions: [
                  { left: { kind: 'indicator', indicator: 'bb_pct_b', period: 20, stdDev: sd }, operator: 'lt', right: { kind: 'constant', value: 0.08 } },
                  { left: { kind: 'indicator', indicator: 'rsi', period: 14 }, operator: 'lt', right: { kind: 'constant', value: 36 } },
                  { left: { kind: 'indicator', indicator: 'adx', period: 14 }, operator: 'lt', right: { kind: 'constant', value: adxMax } },
                ],
              },
              exitLong: {
                logic: 'OR',
                conditions: [
                  { left: { kind: 'indicator', indicator: 'price' }, operator: 'gte', right: { kind: 'indicator', indicator: 'bb_middle', period: 20, stdDev: sd } },
                ],
              },
              entryShort: cfg.includeShort
                ? {
                    logic: 'AND',
                    conditions: [
                      { left: { kind: 'indicator', indicator: 'bb_pct_b', period: 20, stdDev: sd }, operator: 'gt', right: { kind: 'constant', value: 0.92 } },
                      { left: { kind: 'indicator', indicator: 'rsi', period: 14 }, operator: 'gt', right: { kind: 'constant', value: 64 } },
                      { left: { kind: 'indicator', indicator: 'adx', period: 14 }, operator: 'lt', right: { kind: 'constant', value: adxMax } },
                    ],
                  }
                : undefined,
              exitShort: cfg.includeShort
                ? {
                    logic: 'OR',
                    conditions: [
                      { left: { kind: 'indicator', indicator: 'price' }, operator: 'lte', right: { kind: 'indicator', indicator: 'bb_middle', period: 20, stdDev: sd } },
                    ],
                  }
                : undefined,
              risk: {
                stopLossType: 'atr',
                stopLossValue: 2.0,
                takeProfitType: 'atr',
                takeProfitValue: 3.4,
                riskPerTradePct: 0.75,
                maxPositionPct: 20,
                maxHoldBars: 48,
              },
              fees: baseFees(cfg.includeShort),
            }
          );
        }
      }
    } else if (family === 'supertrend') {
      for (const mult of [2.5, 3.0, 3.5]) {
        for (const adxMin of [0, 20]) {
          pushSpec(
            family,
            `SuperTrend(10,${mult})${adxMin > 0 ? ` ADX>${adxMin}` : ''}`,
            { period: 10, mult, adxMin, dir: direction },
            {
              name: `SuperTrend 10/${mult}${adxMin > 0 ? ` ADX>${adxMin}` : ''}`,
              description: `Volatility-trailing SuperTrend trend strategy${adxMin > 0 ? ` filtered by ADX > ${adxMin}` : ''}.`,
              symbol,
              timeframe: interval,
              direction,
              marketType,
              entryLong: {
                logic: 'AND',
                conditions: [
                  { left: { kind: 'indicator', indicator: 'supertrend_dir', period: 10, multiplier: mult }, operator: 'eq', right: { kind: 'constant', value: 1 } },
                  { left: { kind: 'indicator', indicator: 'ema', period: 20 }, operator: 'gt', right: { kind: 'indicator', indicator: 'ema', period: 50 } },
                  ...(adxMin > 0
                    ? [{ left: { kind: 'indicator' as const, indicator: 'adx' as const, period: 14 }, operator: 'gt' as const, right: { kind: 'constant' as const, value: adxMin } }]
                    : []),
                ],
              },
              exitLong: {
                logic: 'OR',
                conditions: [
                  { left: { kind: 'indicator', indicator: 'supertrend_dir', period: 10, multiplier: mult }, operator: 'eq', right: { kind: 'constant', value: -1 } },
                ],
              },
              entryShort: cfg.includeShort
                ? {
                    logic: 'AND',
                    conditions: [
                      { left: { kind: 'indicator', indicator: 'supertrend_dir', period: 10, multiplier: mult }, operator: 'eq', right: { kind: 'constant', value: -1 } },
                      { left: { kind: 'indicator', indicator: 'ema', period: 20 }, operator: 'lt', right: { kind: 'indicator', indicator: 'ema', period: 50 } },
                      ...(adxMin > 0
                        ? [{ left: { kind: 'indicator' as const, indicator: 'adx' as const, period: 14 }, operator: 'gt' as const, right: { kind: 'constant' as const, value: adxMin } }]
                        : []),
                    ],
                  }
                : undefined,
              exitShort: cfg.includeShort
                ? {
                    logic: 'OR',
                    conditions: [
                      { left: { kind: 'indicator', indicator: 'supertrend_dir', period: 10, multiplier: mult }, operator: 'eq', right: { kind: 'constant', value: 1 } },
                    ],
                  }
                : undefined,
              risk: {
                stopLossType: 'atr',
                stopLossValue: 2.5,
                takeProfitType: 'atr',
                takeProfitValue: 5.5,
                riskPerTradePct: 1,
                maxPositionPct: 25,
                maxHoldBars: 120,
              },
              fees: baseFees(cfg.includeShort),
            }
          );
        }
      }
    } else if (family === 'multi_indicator') {
      for (const adx of [20, 23]) {
        for (const [slAtr, tpAtr] of [
          [2.2, 4.8],
          [2.5, 5.8],
        ] as const) {
          pushSpec(
            family,
            `Multi ADX>${adx}+ST+EMA SL${slAtr}/TP${tpAtr}`,
            { adx, slAtr, tpAtr, dir: direction },
            {
              name: `Multi ADX>${adx} + SuperTrend + EMA`,
              description: `Multi-indicator confluence combining ADX > ${adx}, SuperTrend direction, and EMA 20/50 alignment.`,
              symbol,
              timeframe: interval,
              direction,
              marketType,
              entryLong: {
                logic: 'AND',
                conditions: [
                  { left: { kind: 'indicator', indicator: 'adx', period: 14 }, operator: 'gt', right: { kind: 'constant', value: adx } },
                  { left: { kind: 'indicator', indicator: 'supertrend_dir', period: 10, multiplier: 3 }, operator: 'eq', right: { kind: 'constant', value: 1 } },
                  { left: { kind: 'indicator', indicator: 'ema', period: 20 }, operator: 'gt', right: { kind: 'indicator', indicator: 'ema', period: 50 } },
                ],
              },
              exitLong: {
                logic: 'OR',
                conditions: [
                  { left: { kind: 'indicator', indicator: 'supertrend_dir', period: 10, multiplier: 3 }, operator: 'eq', right: { kind: 'constant', value: -1 } },
                ],
              },
              entryShort: cfg.includeShort
                ? {
                    logic: 'AND',
                    conditions: [
                      { left: { kind: 'indicator', indicator: 'adx', period: 14 }, operator: 'gt', right: { kind: 'constant', value: adx } },
                      { left: { kind: 'indicator', indicator: 'supertrend_dir', period: 10, multiplier: 3 }, operator: 'eq', right: { kind: 'constant', value: -1 } },
                      { left: { kind: 'indicator', indicator: 'ema', period: 20 }, operator: 'lt', right: { kind: 'indicator', indicator: 'ema', period: 50 } },
                    ],
                  }
                : undefined,
              exitShort: cfg.includeShort
                ? {
                    logic: 'OR',
                    conditions: [
                      { left: { kind: 'indicator', indicator: 'supertrend_dir', period: 10, multiplier: 3 }, operator: 'eq', right: { kind: 'constant', value: 1 } },
                    ],
                  }
                : undefined,
              risk: {
                stopLossType: 'atr',
                stopLossValue: slAtr,
                takeProfitType: 'atr',
                takeProfitValue: tpAtr,
                riskPerTradePct: 1,
                maxPositionPct: 25,
                maxHoldBars: 120,
              },
              fees: baseFees(cfg.includeShort),
            }
          );
        }
      }
    }
  }

  return specs.slice(0, Math.max(1, Math.min(MAX_COMBINATIONS_CAP, cfg.maxCombinations)));
}

function sanitizeJobConfig(raw: Partial<SearchJobConfig>): SearchJobConfig {
  const symbol = normalizeSymbol(raw.symbol || 'BTCUSDT');
  const interval: MarketInterval =
    raw.interval && VALID_INTERVALS.has(raw.interval) ? raw.interval : '4h';
  const limit = Math.max(180, Math.min(1000, Math.round(Number(raw.limit) || 600)));
  const startingBalanceUsd = Math.max(500, Math.min(1_000_000, Number(raw.startingBalanceUsd) || 10_000));
  const rawFamilies = Array.isArray(raw.families) ? raw.families : DEFAULT_FAMILIES;
  const families = rawFamilies.filter((f): f is StrategyFamily => VALID_FAMILIES.has(f));
  const maxCombinations = Math.max(
    1,
    Math.min(MAX_COMBINATIONS_CAP, Math.round(Number(raw.maxCombinations) || 42))
  );
  const concurrency = Math.max(
    1,
    Math.min(MAX_CONCURRENCY_CAP, Math.round(Number(raw.concurrency) || 1))
  );

  return {
    symbol,
    interval,
    limit,
    startingBalanceUsd,
    families: families.length > 0 ? [...new Set(families)] : [...DEFAULT_FAMILIES],
    maxCombinations,
    concurrency,
    includeShort: raw.includeShort !== false,
  };
}

function toSummary(job: SearchJobRecord): SearchJobSummary {
  const { completedHashes: _omit, ...rest } = job;
  return rest;
}

function yieldEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

export interface StrategySearchManagerOptions {
  stateFilePath?: string;
  fetchKlinesFn?: (
    symbol: string,
    interval: MarketInterval,
    limit: number,
    force?: boolean
  ) => Promise<MarketKlinesResponse>;
  /** Optional hook to test per-candidate failure isolation cleanly */
  evaluateOverrideFn?: (spec: StrategyCandidateSpec) => void;
}

export class StrategySearchManager {
  private readonly stateFilePath: string;
  private readonly fetchKlinesFn: NonNullable<StrategySearchManagerOptions['fetchKlinesFn']>;
  private readonly evaluateOverrideFn?: StrategySearchManagerOptions['evaluateOverrideFn'];
  private jobs: SearchJobRecord[] = [];
  private activeLoops = new Set<string>();
  private controlFlags = new Map<string, 'pause' | 'cancel'>();
  private allResultsByJob = new Map<string, SearchCandidateResult[]>();

  constructor(options: StrategySearchManagerOptions = {}) {
    this.stateFilePath = options.stateFilePath ?? JOBS_FILE;
    this.fetchKlinesFn = options.fetchKlinesFn ?? fetchMarketKlines;
    this.evaluateOverrideFn = options.evaluateOverrideFn;
    this.loadFromDisk();
  }

  private loadFromDisk(): void {
    try {
      if (!fs.existsSync(this.stateFilePath)) return;
      const raw = fs.readFileSync(this.stateFilePath, 'utf8');
      const parsed = JSON.parse(raw) as { jobs?: SearchJobRecord[] };
      if (Array.isArray(parsed.jobs)) {
        this.jobs = parsed.jobs.slice(0, MAX_JOBS_STORED).map((j) => ({
          ...j,
          completedHashes: Array.isArray(j.completedHashes) ? j.completedHashes : [],
          errors: Array.isArray(j.errors) ? j.errors : [],
          topResults: Array.isArray(j.topResults) ? j.topResults : [],
          worstResults: Array.isArray(j.worstResults) ? j.worstResults : [],
          warnings: Array.isArray(j.warnings) ? j.warnings : [],
        }));
        for (const j of this.jobs) {
          this.allResultsByJob.set(j.id, [...j.topResults, ...j.worstResults].filter(
            (item, idx, arr) => arr.findIndex((x) => x.paramHash === item.paramHash) === idx
          ));
        }
      }
    } catch {
      this.jobs = [];
    }
  }

  private saveToDisk(): void {
    try {
      const dir = path.dirname(this.stateFilePath);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      const tmp = `${this.stateFilePath}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ jobs: this.jobs, updatedAt: new Date().toISOString() }, null, 2), 'utf8');
      fs.renameSync(tmp, this.stateFilePath);
    } catch (err) {
      console.error('Failed to persist strategy search jobs:', err);
    }
  }

  /**
   * Called once on server startup to safely resume any jobs interrupted in RUNNING/QUEUED state.
   */
  public recoverOnStartup(): void {
    for (const job of this.jobs) {
      if (job.status === 'RUNNING' || job.status === 'QUEUED') {
        this.scheduleJob(job.id);
      }
    }
  }

  public listJobs(): SearchJobSummary[] {
    return this.jobs.map(toSummary);
  }

  public getJob(jobId: string): SearchJobSummary | null {
    const job = this.jobs.find((j) => j.id === jobId);
    return job ? toSummary(job) : null;
  }

  public createJob(rawConfig: Partial<SearchJobConfig>): SearchJobSummary {
    const config = sanitizeJobConfig(rawConfig);
    const dedupKey = computeSearchDedupKey(config);

    // Prevent multiple identical active jobs from running concurrently
    const duplicateActive = this.jobs.find(
      (j) =>
        j.dedupKey === dedupKey &&
        (j.status === 'QUEUED' || j.status === 'RUNNING' || j.status === 'PAUSED')
    );
    if (duplicateActive) {
      throw new Error(
        `An identical strategy search job (${duplicateActive.id}) is already ${duplicateActive.status}. Wait for it to finish, resume it, or cancel it first.`
      );
    }

    const space = buildBoundedSearchSpace(config);
    const now = new Date().toISOString();
    const job: SearchJobRecord = {
      id: `srch_${crypto.randomUUID().slice(0, 10)}`,
      dedupKey,
      status: 'QUEUED',
      config,
      source: null,
      candleCount: 0,
      createdAt: now,
      startedAt: null,
      updatedAt: now,
      completedAt: null,
      totalCombinations: space.length,
      testedCount: 0,
      remainingCount: space.length,
      passedCount: 0,
      failedCount: 0,
      progressPct: 0,
      elapsedMs: 0,
      accumulatedRunMs: 0,
      etaMs: null,
      error: null,
      warnings: [],
      completedHashes: [],
      errors: [],
      topResults: [],
      worstResults: [],
    };

    this.jobs.unshift(job);
    this.jobs = this.jobs.slice(0, MAX_JOBS_STORED);
    this.allResultsByJob.set(job.id, []);
    this.saveToDisk();
    this.scheduleJob(job.id);
    return toSummary(job);
  }

  public pauseJob(jobId: string): SearchJobSummary {
    const job = this.jobs.find((j) => j.id === jobId);
    if (!job) throw new Error('Search job not found.');
    if (job.status === 'COMPLETED' || job.status === 'CANCELLED' || job.status === 'FAILED') {
      return toSummary(job);
    }
    this.controlFlags.set(jobId, 'pause');
    job.status = 'PAUSED';
    job.updatedAt = new Date().toISOString();
    this.saveToDisk();
    return toSummary(job);
  }

  public resumeJob(jobId: string): SearchJobSummary {
    const job = this.jobs.find((j) => j.id === jobId);
    if (!job) throw new Error('Search job not found.');
    if (job.status === 'COMPLETED' || job.status === 'CANCELLED') {
      return toSummary(job);
    }
    this.controlFlags.delete(jobId);
    job.status = 'QUEUED';
    job.error = null;
    job.updatedAt = new Date().toISOString();
    this.saveToDisk();
    this.scheduleJob(jobId);
    return toSummary(job);
  }

  public cancelJob(jobId: string): SearchJobSummary {
    const job = this.jobs.find((j) => j.id === jobId);
    if (!job) throw new Error('Search job not found.');
    if (job.status === 'COMPLETED' || job.status === 'CANCELLED') {
      return toSummary(job);
    }
    this.controlFlags.set(jobId, 'cancel');
    job.status = 'CANCELLED';
    job.completedAt = new Date().toISOString();
    job.etaMs = null;
    job.updatedAt = job.completedAt;
    this.saveToDisk();
    return toSummary(job);
  }

  public async waitForJob(jobId: string, timeoutMs = 15_000): Promise<SearchJobSummary | null> {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const job = this.jobs.find((j) => j.id === jobId);
      if (!job) return null;
      if (
        !this.activeLoops.has(jobId) &&
        (job.status === 'COMPLETED' || job.status === 'PAUSED' || job.status === 'CANCELLED' || job.status === 'FAILED')
      ) {
        return toSummary(job);
      }
      await new Promise((r) => setTimeout(r, 15));
    }
    return this.getJob(jobId);
  }

  private scheduleJob(jobId: string): void {
    if (this.activeLoops.has(jobId)) return;
    this.activeLoops.add(jobId);
    setImmediate(() => {
      void this.runJobLoop(jobId).finally(() => {
        this.activeLoops.delete(jobId);
      });
    });
  }

  private rankAndStoreResults(job: SearchJobRecord): void {
    const all = this.allResultsByJob.get(job.id) ?? [];
    const sorted = [...all].sort((a, b) => {
      if (a.passed !== b.passed) return a.passed ? -1 : 1;
      return b.score - a.score;
    });
    job.topResults = sorted.slice(0, 15);
    job.worstResults = [...all]
      .sort((a, b) => a.fullMetrics.netProfitUsd - b.fullMetrics.netProfitUsd)
      .slice(0, 5);
    job.passedCount = all.filter((r) => r.passed).length;
  }

  private async runJobLoop(jobId: string): Promise<void> {
    const job = this.jobs.find((j) => j.id === jobId);
    if (!job) return;
    if (this.controlFlags.get(jobId) === 'cancel') return;
    if (this.controlFlags.get(jobId) === 'pause') return;

    const runStartedAtMs = Date.now();
    const baseAccumMs = job.accumulatedRunMs;
    job.status = 'RUNNING';
    if (!job.startedAt) job.startedAt = new Date().toISOString();
    job.updatedAt = new Date().toISOString();
    this.saveToDisk();

    try {
      const klines = await this.fetchKlinesFn(
        job.config.symbol,
        job.config.interval,
        job.config.limit,
        false
      );
      const closedCandles = klines.candles.filter((c) => c.closed);
      const candles = closedCandles.length >= 90 ? closedCandles : klines.candles;
      job.source = klines.source as ExchangeSource;
      job.candleCount = candles.length;

      if (candles.length < 90) {
        job.status = 'FAILED';
        job.error = `Insufficient candle history (${candles.length} < 90 closed bars).`;
        job.completedAt = new Date().toISOString();
        job.updatedAt = job.completedAt;
        this.saveToDisk();
        return;
      }

      const space = buildBoundedSearchSpace(job.config);
      job.totalCombinations = space.length;
      const doneSet = new Set(job.completedHashes);
      const pending = space.filter((s) => !doneSet.has(s.paramHash));

      const trainEnd = Math.floor(candles.length * 0.5);
      const valEnd = Math.floor(candles.length * 0.75);
      const trainCandles = candles.slice(0, trainEnd);
      const valCandles = candles.slice(trainEnd, valEnd);
      const testCandles = candles.slice(valEnd);
      const minTrainTrades = candles.length >= 400 ? 6 : candles.length >= 250 ? 4 : 2;
      const minOosTrades = candles.length >= 400 ? 5 : candles.length >= 250 ? 3 : 2;

      const evalOne = (spec: StrategyCandidateSpec) => {
        if (this.evaluateOverrideFn) this.evaluateOverrideFn(spec);

        const full = runBacktestOnCandles({
          strategyId: spec.strategyId,
          config: spec.config,
          candles,
          source: klines.source,
          validation: klines.validation,
          startingBalanceUsd: job.config.startingBalanceUsd,
        });
        const train = runBacktestOnCandles({
          strategyId: spec.strategyId,
          config: spec.config,
          candles: trainCandles,
          source: klines.source,
          validation: klines.validation,
          startingBalanceUsd: job.config.startingBalanceUsd,
        });
        const val = runBacktestOnCandles({
          strategyId: spec.strategyId,
          config: spec.config,
          candles: valCandles,
          source: klines.source,
          validation: klines.validation,
          startingBalanceUsd: job.config.startingBalanceUsd,
        });
        const test = runBacktestOnCandles({
          strategyId: spec.strategyId,
          config: spec.config,
          candles: testCandles,
          source: klines.source,
          validation: klines.validation,
          startingBalanceUsd: job.config.startingBalanceUsd,
        });

        // 3 expanding walk-forward folds for consistency verification
        const foldSize = Math.floor(candles.length / 4);
        let activeFolds = 0;
        let positiveFolds = 0;
        for (let f = 0; f < 3; f++) {
          const teStart = foldSize * (f + 1);
          const teEnd = Math.min(candles.length, teStart + foldSize);
          if (teEnd - teStart < 20) continue;
          const wf = runBacktestOnCandles({
            config: spec.config,
            candles: candles.slice(teStart, teEnd),
            source: klines.source,
            validation: klines.validation,
            startingBalanceUsd: job.config.startingBalanceUsd,
          });
          if (wf.metrics.totalTrades > 0) {
            activeFolds += 1;
            if (wf.metrics.netProfitUsd > 0) positiveFolds += 1;
          }
        }
        const walkForwardConsistency =
          activeFolds > 0 ? Math.round((positiveFolds / activeFolds) * 100) : 0;

        const { score: overfittingScore, flag: overfittingFlag } = computeOverfitting(
          train.metrics,
          val.metrics,
          test.metrics
        );
        const regimeStabilityScore = computeRegimeStabilityScore(full.metrics);
        const combinedOosTrades = val.metrics.totalTrades + test.metrics.totalTrades;
        const combinedOosNet = val.metrics.netProfitUsd + test.metrics.netProfitUsd;
        const riskScore = computeStrategyRiskScore({
          maxDrawdownPct: Math.max(full.metrics.maxDrawdownPct, test.metrics.maxDrawdownPct),
          totalTrades: full.metrics.totalTrades,
          netProfitUsd: combinedOosNet,
          profitFactor: full.metrics.profitFactor,
          totalCostsUsd: full.metrics.totalCostsUsd,
          startingBalanceUsd: job.config.startingBalanceUsd,
        });

        const rejectionReasons: string[] = [];
        if (train.metrics.totalTrades < minTrainTrades) {
          rejectionReasons.push(`Low train sample (${train.metrics.totalTrades} < ${minTrainTrades})`);
        }
        if (combinedOosTrades < minOosTrades) {
          rejectionReasons.push(`Low OOS sample (${combinedOosTrades} < ${minOosTrades})`);
        }
        if (combinedOosNet <= 0) {
          rejectionReasons.push('Non-positive OOS net profit after costs');
        }
        if (full.metrics.netProfitUsd <= 0) {
          rejectionReasons.push('Negative full-sample net profit after costs');
        }
        if (overfittingFlag === 'HIGH') {
          rejectionReasons.push('High overfitting score');
        }
        if (full.metrics.maxDrawdownPct > 18) {
          rejectionReasons.push(`Excessive drawdown (${full.metrics.maxDrawdownPct.toFixed(1)}%)`);
        }
        if (full.metrics.totalTrades >= 8 && regimeStabilityScore < 25) {
          rejectionReasons.push('Unstable across market regimes');
        }
        if (activeFolds >= 2 && walkForwardConsistency < 50) {
          rejectionReasons.push(`Weak walk-forward consistency (${walkForwardConsistency}%)`);
        }

        const score = computeMultiObjectiveScore({
          train: train.metrics,
          val: val.metrics,
          test: test.metrics,
          regimeStabilityScore,
          walkForwardConsistency,
          overfittingScore,
        });

        const res: SearchCandidateResult = {
          strategyId: spec.strategyId,
          paramHash: spec.paramHash,
          family: spec.family,
          label: spec.label,
          params: spec.params,
          fullMetrics: full.metrics,
          trainMetrics: train.metrics,
          validationMetrics: val.metrics,
          testMetrics: test.metrics,
          walkForwardConsistency,
          regimeStabilityScore,
          recoveryFactor: full.metrics.recoveryFactor ?? null,
          riskScore,
          score: Number(score.toFixed(2)),
          overfittingScore,
          passed: rejectionReasons.length === 0,
          rejectionReasons,
          config: spec.config,
        };
        return res;
      };

      const workers = Math.max(1, Math.min(MAX_CONCURRENCY_CAP, job.config.concurrency));
      let cursor = 0;

      const workerFn = async () => {
        while (cursor < pending.length) {
          const flag = this.controlFlags.get(jobId);
          if (flag === 'pause' || flag === 'cancel') return;

          const idx = cursor;
          cursor += 1;
          const spec = pending[idx];
          if (!spec || doneSet.has(spec.paramHash)) continue;

          try {
            const candidateResult = evalOne(spec);
            const bucket = this.allResultsByJob.get(job.id) ?? [];
            if (!bucket.some((r) => r.paramHash === spec.paramHash)) {
              bucket.push(candidateResult);
              this.allResultsByJob.set(job.id, bucket);
            }
          } catch (err) {
            job.failedCount += 1;
            job.errors = [
              ...job.errors,
              {
                paramHash: spec.paramHash,
                label: spec.label,
                error: err instanceof Error ? err.message : String(err),
              },
            ].slice(-25);
          } finally {
            doneSet.add(spec.paramHash);
            job.completedHashes.push(spec.paramHash);
            job.testedCount = job.completedHashes.length;
            job.remainingCount = Math.max(0, job.totalCombinations - job.testedCount);
            job.progressPct =
              job.totalCombinations > 0
                ? Number(((job.testedCount / job.totalCombinations) * 100).toFixed(1))
                : 100;
            const totalElapsed = baseAccumMs + (Date.now() - runStartedAtMs);
            job.elapsedMs = totalElapsed;
            job.accumulatedRunMs = totalElapsed;
            job.etaMs =
              job.testedCount > 0 && job.remainingCount > 0
                ? Math.round((totalElapsed / job.testedCount) * job.remainingCount)
                : 0;
            job.updatedAt = new Date().toISOString();
            this.rankAndStoreResults(job);
            this.saveToDisk();
          }

          // Yield cooperatively so Arbitrage scanner & HTTP server remain responsive
          await yieldEventLoop();
        }
      };

      await Promise.all(Array.from({ length: workers }, () => workerFn()));

      const finalFlag = this.controlFlags.get(jobId);
      job.accumulatedRunMs = baseAccumMs + (Date.now() - runStartedAtMs);
      job.elapsedMs = job.accumulatedRunMs;
      if (finalFlag === 'cancel') {
        job.status = 'CANCELLED';
        job.etaMs = null;
        job.completedAt = new Date().toISOString();
      } else if (finalFlag === 'pause') {
        job.status = 'PAUSED';
      } else {
        job.status = 'COMPLETED';
        job.progressPct = 100;
        job.remainingCount = 0;
        job.etaMs = 0;
        job.completedAt = new Date().toISOString();
        if (job.passedCount === 0) {
          job.warnings.push(
            'No candidate strategy passed strict out-of-sample profitability, drawdown, and regime-stability checks.'
          );
        }
      }
      job.updatedAt = new Date().toISOString();
      this.saveToDisk();
    } catch (err) {
      job.accumulatedRunMs = baseAccumMs + (Date.now() - runStartedAtMs);
      job.elapsedMs = job.accumulatedRunMs;
      job.status = 'FAILED';
      job.error = err instanceof Error ? err.message : String(err);
      job.etaMs = null;
      job.updatedAt = new Date().toISOString();
      this.saveToDisk();
    }
  }
}
