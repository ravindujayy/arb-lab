import type {
  IndicatorName,
  MarketInterval,
  OhlcvCandle,
  RuleCondition,
  RuleGroup,
  RuleOperand,
  RuleOperator,
  StrategyConfig,
} from '../../src/aiTypes.ts';
import {
  computeADX,
  computeATR,
  computeBollingerBands,
  computeEMA,
  computeMACD,
  computeRSI,
  computeSMA,
  computeSuperTrend,
} from './indicators.ts';

const VALID_INTERVALS = new Set<MarketInterval>(['1m', '5m', '15m', '1h', '4h', '1d']);
const VALID_OPERATORS = new Set<RuleOperator>([
  'gt',
  'gte',
  'lt',
  'lte',
  'crosses_above',
  'crosses_below',
  'eq',
]);
const VALID_INDICATORS = new Set<IndicatorName>([
  'price',
  'open',
  'high',
  'low',
  'volume',
  'sma',
  'ema',
  'rsi',
  'macd',
  'macd_signal',
  'macd_hist',
  'atr',
  'adx',
  'plus_di',
  'minus_di',
  'supertrend',
  'supertrend_dir',
  'bb_upper',
  'bb_middle',
  'bb_lower',
  'bb_pct_b',
  'volume_sma',
  'volume_ratio',
]);

function clamp(n: number, min: number, max: number, fallback: number): number {
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function validateOperand(op: unknown): RuleOperand {
  if (!op || typeof op !== 'object') {
    throw new Error('Rule operand must be an object.');
  }
  const obj = op as Record<string, unknown>;
  if (obj.kind === 'constant') {
    const val = Number(obj.value);
    if (!Number.isFinite(val)) throw new Error('Constant rule operand must be a finite number.');
    return { kind: 'constant', value: val };
  }
  if (obj.kind === 'indicator') {
    const indicator = String(obj.indicator) as IndicatorName;
    if (!VALID_INDICATORS.has(indicator)) {
      throw new Error(`Unsupported indicator: ${String(obj.indicator)}`);
    }
    const clean: RuleOperand = { kind: 'indicator', indicator };
    if (obj.period !== undefined) clean.period = Math.round(clamp(Number(obj.period), 2, 300, 14));
    if (obj.fastPeriod !== undefined) clean.fastPeriod = Math.round(clamp(Number(obj.fastPeriod), 2, 100, 12));
    if (obj.slowPeriod !== undefined) clean.slowPeriod = Math.round(clamp(Number(obj.slowPeriod), 5, 200, 26));
    if (obj.signalPeriod !== undefined) clean.signalPeriod = Math.round(clamp(Number(obj.signalPeriod), 2, 100, 9));
    if (obj.multiplier !== undefined) clean.multiplier = clamp(Number(obj.multiplier), 0.5, 10, 3);
    if (obj.stdDev !== undefined) clean.stdDev = clamp(Number(obj.stdDev), 0.5, 5, 2);
    return clean;
  }
  throw new Error(`Invalid rule operand kind: ${String(obj.kind)}`);
}

function validateRuleGroup(group: unknown): RuleGroup | undefined {
  if (!group) return undefined;
  if (typeof group !== 'object') throw new Error('Rule group must be an object.');
  const obj = group as Record<string, unknown>;
  const logic = obj.logic === 'OR' ? 'OR' : 'AND';
  const rawConditions = Array.isArray(obj.conditions) ? obj.conditions : [];
  if (rawConditions.length === 0) return undefined;
  const conditions: RuleCondition[] = rawConditions.slice(0, 8).map((item) => {
    if (!item || typeof item !== 'object') throw new Error('Rule condition must be an object.');
    const c = item as Record<string, unknown>;
    const operator = String(c.operator) as RuleOperator;
    if (!VALID_OPERATORS.has(operator)) {
      throw new Error(`Unsupported operator: ${String(c.operator)}`);
    }
    return {
      left: validateOperand(c.left),
      operator,
      right: validateOperand(c.right),
    };
  });
  return { logic, conditions };
}

export function validateStrategyConfig(raw: unknown): StrategyConfig {
  if (!raw || typeof raw !== 'object') {
    throw new Error('Strategy configuration must be an object.');
  }
  const obj = raw as Record<string, unknown>;
  const name = String(obj.name || '').trim().slice(0, 80);
  if (!name) throw new Error('Strategy name is required.');
  const description = String(obj.description || '').trim().slice(0, 400);
  const symbol = String(obj.symbol || 'BTCUSDT')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '');
  if (!symbol || symbol.length < 5) throw new Error('Valid market symbol is required.');

  const timeframe = VALID_INTERVALS.has(obj.timeframe as MarketInterval)
    ? (obj.timeframe as MarketInterval)
    : '1h';

  const direction =
    obj.direction === 'LONG' || obj.direction === 'SHORT' || obj.direction === 'BOTH'
      ? obj.direction
      : 'LONG';

  const marketType = obj.marketType === 'perp' ? 'perp' : 'spot';

  const entryLong = validateRuleGroup(obj.entryLong);
  const exitLong = validateRuleGroup(obj.exitLong);
  const entryShort = validateRuleGroup(obj.entryShort);
  const exitShort = validateRuleGroup(obj.exitShort);

  if ((direction === 'LONG' || direction === 'BOTH') && !entryLong) {
    throw new Error('LONG or BOTH strategies require at least one entryLong condition.');
  }
  if ((direction === 'SHORT' || direction === 'BOTH') && !entryShort) {
    throw new Error('SHORT or BOTH strategies require at least one entryShort condition.');
  }

  const rawRisk = (obj.risk && typeof obj.risk === 'object' ? obj.risk : {}) as Record<string, unknown>;
  const rawFees = (obj.fees && typeof obj.fees === 'object' ? obj.fees : {}) as Record<string, unknown>;
  const rawTrend = (obj.trendFilter && typeof obj.trendFilter === 'object'
    ? obj.trendFilter
    : null) as Record<string, unknown> | null;

  return {
    name,
    description,
    symbol,
    timeframe,
    direction,
    marketType,
    trendFilter: rawTrend
      ? {
          enabled: Boolean(rawTrend.enabled),
          timeframe: VALID_INTERVALS.has(rawTrend.timeframe as MarketInterval)
            ? (rawTrend.timeframe as MarketInterval)
            : '1d',
          emaPeriod: Math.round(clamp(Number(rawTrend.emaPeriod ?? 50), 10, 200, 50)),
          requireAboveForLong: rawTrend.requireAboveForLong !== false,
          requireBelowForShort: rawTrend.requireBelowForShort !== false,
        }
      : undefined,
    entryLong,
    exitLong,
    entryShort,
    exitShort,
    risk: {
      stopLossType: rawRisk.stopLossType === 'atr' ? 'atr' : 'percent',
      stopLossValue: clamp(Number(rawRisk.stopLossValue ?? 2), 0.2, 25, 2),
      takeProfitType: rawRisk.takeProfitType === 'atr' ? 'atr' : 'percent',
      takeProfitValue: clamp(Number(rawRisk.takeProfitValue ?? 4), 0.3, 50, 4),
      riskPerTradePct: clamp(Number(rawRisk.riskPerTradePct ?? 1), 0.1, 10, 1),
      maxPositionPct: clamp(Number(rawRisk.maxPositionPct ?? 25), 1, 100, 25),
      trailingStopPct:
        rawRisk.trailingStopPct !== undefined && Number(rawRisk.trailingStopPct) > 0
          ? clamp(Number(rawRisk.trailingStopPct), 0.2, 25, 2)
          : undefined,
      maxHoldBars:
        rawRisk.maxHoldBars !== undefined && Number(rawRisk.maxHoldBars) > 0
          ? Math.round(clamp(Number(rawRisk.maxHoldBars), 2, 500, 72))
          : undefined,
    },
    fees: {
      makerBps: clamp(Number(rawFees.makerBps ?? 10), 0, 100, 10),
      takerBps: clamp(Number(rawFees.takerBps ?? 10), 0, 100, 10),
      slippageBps: clamp(Number(rawFees.slippageBps ?? 5), 0, 100, 5),
      spreadBps: clamp(Number(rawFees.spreadBps ?? 2), 0, 50, 2),
      fundingRate8hBps: clamp(Number(rawFees.fundingRate8hBps ?? 1), -20, 50, 1),
    },
  };
}

export class StrategySeriesCache {
  private readonly candles: OhlcvCandle[];
  private readonly closes: number[];
  private readonly volumes: number[];
  private readonly cache = new Map<string, Array<number | null>>();

  constructor(candles: OhlcvCandle[]) {
    this.candles = candles;
    this.closes = candles.map((c) => c.close);
    this.volumes = candles.map((c) => c.volume);
  }

  private getOrCompute(key: string, fn: () => Array<number | null>): Array<number | null> {
    let series = this.cache.get(key);
    if (!series) {
      series = fn();
      this.cache.set(key, series);
    }
    return series;
  }

  getOperandValue(operand: RuleOperand, index: number): number | null {
    if (index < 0 || index >= this.candles.length) return null;
    if (operand.kind === 'constant') return operand.value;

    const p = operand.period;
    switch (operand.indicator) {
      case 'price':
        return this.candles[index].close;
      case 'open':
        return this.candles[index].open;
      case 'high':
        return this.candles[index].high;
      case 'low':
        return this.candles[index].low;
      case 'volume':
        return this.candles[index].volume;
      case 'sma':
        return this.getOrCompute(`sma:${p ?? 20}`, () => computeSMA(this.closes, p ?? 20))[index];
      case 'ema':
        return this.getOrCompute(`ema:${p ?? 20}`, () => computeEMA(this.closes, p ?? 20))[index];
      case 'rsi':
        return this.getOrCompute(`rsi:${p ?? 14}`, () => computeRSI(this.closes, p ?? 14))[index];
      case 'macd': {
        const f = operand.fastPeriod ?? 12;
        const s = operand.slowPeriod ?? 26;
        const sig = operand.signalPeriod ?? 9;
        return this.getOrCompute(`macd:${f}:${s}:${sig}`, () => computeMACD(this.closes, f, s, sig).macd)[index];
      }
      case 'macd_signal': {
        const f = operand.fastPeriod ?? 12;
        const s = operand.slowPeriod ?? 26;
        const sig = operand.signalPeriod ?? 9;
        return this.getOrCompute(`macds:${f}:${s}:${sig}`, () => computeMACD(this.closes, f, s, sig).signal)[index];
      }
      case 'macd_hist': {
        const f = operand.fastPeriod ?? 12;
        const s = operand.slowPeriod ?? 26;
        const sig = operand.signalPeriod ?? 9;
        return this.getOrCompute(`macdh:${f}:${s}:${sig}`, () => computeMACD(this.closes, f, s, sig).histogram)[index];
      }
      case 'atr':
        return this.getOrCompute(`atr:${p ?? 14}`, () => computeATR(this.candles, p ?? 14))[index];
      case 'adx':
        return this.getOrCompute(`adx:${p ?? 14}`, () => computeADX(this.candles, p ?? 14).adx)[index];
      case 'plus_di':
        return this.getOrCompute(`pdi:${p ?? 14}`, () => computeADX(this.candles, p ?? 14).plusDi)[index];
      case 'minus_di':
        return this.getOrCompute(`mdi:${p ?? 14}`, () => computeADX(this.candles, p ?? 14).minusDi)[index];
      case 'supertrend': {
        const m = operand.multiplier ?? 3;
        return this.getOrCompute(`st:${p ?? 10}:${m}`, () => computeSuperTrend(this.candles, p ?? 10, m).value)[index];
      }
      case 'supertrend_dir': {
        const m = operand.multiplier ?? 3;
        return this.getOrCompute(`std:${p ?? 10}:${m}`, () => computeSuperTrend(this.candles, p ?? 10, m).direction)[index];
      }
      case 'bb_upper': {
        const sd = operand.stdDev ?? 2;
        return this.getOrCompute(`bbu:${p ?? 20}:${sd}`, () => computeBollingerBands(this.closes, p ?? 20, sd).upper)[index];
      }
      case 'bb_middle': {
        const sd = operand.stdDev ?? 2;
        return this.getOrCompute(`bbm:${p ?? 20}:${sd}`, () => computeBollingerBands(this.closes, p ?? 20, sd).middle)[index];
      }
      case 'bb_lower': {
        const sd = operand.stdDev ?? 2;
        return this.getOrCompute(`bbl:${p ?? 20}:${sd}`, () => computeBollingerBands(this.closes, p ?? 20, sd).lower)[index];
      }
      case 'bb_pct_b': {
        const sd = operand.stdDev ?? 2;
        return this.getOrCompute(`bbp:${p ?? 20}:${sd}`, () => computeBollingerBands(this.closes, p ?? 20, sd).pctB)[index];
      }
      case 'volume_sma':
        return this.getOrCompute(`vsma:${p ?? 20}`, () => computeSMA(this.volumes, p ?? 20))[index];
      case 'volume_ratio': {
        const vSma = this.getOrCompute(`vsma:${p ?? 20}`, () => computeSMA(this.volumes, p ?? 20))[index];
        if (vSma === null || vSma <= 0) return null;
        return this.volumes[index] / vSma;
      }
    }
  }

  evaluateCondition(cond: RuleCondition, index: number): boolean {
    const leftNow = this.getOperandValue(cond.left, index);
    const rightNow = this.getOperandValue(cond.right, index);
    if (leftNow === null || rightNow === null) return false;

    switch (cond.operator) {
      case 'gt':
        return leftNow > rightNow;
      case 'gte':
        return leftNow >= rightNow;
      case 'lt':
        return leftNow < rightNow;
      case 'lte':
        return leftNow <= rightNow;
      case 'eq':
        return Math.abs(leftNow - rightNow) < 1e-8;
      case 'crosses_above': {
        const leftPrev = this.getOperandValue(cond.left, index - 1);
        const rightPrev = this.getOperandValue(cond.right, index - 1);
        if (leftPrev === null || rightPrev === null) return false;
        return leftPrev <= rightPrev && leftNow > rightNow;
      }
      case 'crosses_below': {
        const leftPrev = this.getOperandValue(cond.left, index - 1);
        const rightPrev = this.getOperandValue(cond.right, index - 1);
        if (leftPrev === null || rightPrev === null) return false;
        return leftPrev >= rightPrev && leftNow < rightNow;
      }
    }
  }

  evaluateGroup(group: RuleGroup | undefined, index: number): boolean {
    if (!group || group.conditions.length === 0) return false;
    if (group.logic === 'OR') {
      return group.conditions.some((c) => this.evaluateCondition(c, index));
    }
    return group.conditions.every((c) => this.evaluateCondition(c, index));
  }
}

export function evaluateTrendFilter(
  config: StrategyConfig,
  side: 'LONG' | 'SHORT',
  htfCandles: OhlcvCandle[] | null,
  asOfTime: number
): boolean {
  if (!config.trendFilter?.enabled || !htfCandles || htfCandles.length < config.trendFilter.emaPeriod) {
    return true;
  }
  // Strictly only use higher-timeframe candles that closed before or at asOfTime (no look-ahead!)
  const closed = htfCandles.filter((c) => c.closeTime <= asOfTime);
  if (closed.length < config.trendFilter.emaPeriod) return true;
  const closes = closed.map((c) => c.close);
  const ema = computeEMA(closes, config.trendFilter.emaPeriod);
  const lastEma = ema[ema.length - 1];
  const lastClose = closes[closes.length - 1];
  if (lastEma === null) return true;
  if (side === 'LONG' && config.trendFilter.requireAboveForLong) return lastClose > lastEma;
  if (side === 'SHORT' && config.trendFilter.requireBelowForShort) return lastClose < lastEma;
  return true;
}

export function evaluateBarSignals(
  config: StrategyConfig,
  cache: StrategySeriesCache,
  index: number,
  candleTime: number,
  htfCandles: OhlcvCandle[] | null = null
): {
  enterLong: boolean;
  exitLong: boolean;
  enterShort: boolean;
  exitShort: boolean;
} {
  const allowLong = config.direction === 'LONG' || config.direction === 'BOTH';
  const allowShort = config.direction === 'SHORT' || config.direction === 'BOTH';

  const enterLong =
    allowLong &&
    cache.evaluateGroup(config.entryLong, index) &&
    evaluateTrendFilter(config, 'LONG', htfCandles, candleTime);
  const exitLong = allowLong && cache.evaluateGroup(config.exitLong, index);
  const enterShort =
    allowShort &&
    cache.evaluateGroup(config.entryShort, index) &&
    evaluateTrendFilter(config, 'SHORT', htfCandles, candleTime);
  const exitShort = allowShort && cache.evaluateGroup(config.exitShort, index);

  return { enterLong, exitLong, enterShort, exitShort };
}
