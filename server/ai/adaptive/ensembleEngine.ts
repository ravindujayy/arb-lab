import crypto from 'node:crypto';
import type { ExchangeSource, MarketInterval, OhlcvCandle, StrategyConfig } from '../../../src/aiTypes.ts';
import type {
  AdaptiveBacktestResult,
  AdaptiveEnsembleConfig,
  AdaptiveMetrics,
  AdaptiveRegime,
  AdaptiveTradeRecord,
  BaselineComparisonRow,
  EnsembleDecision,
  RegimePerfRow,
  SpecialistId,
  SpecialistPerformanceRow,
} from '../../../src/adaptiveTypes.ts';
import { buildIndicatorSeries } from '../indicators.ts';
import { INTERVAL_MS } from '../marketData.ts';
import { runBacktestOnCandles } from '../backtester.ts';
import { computeRoundTripCostPct } from './costGate.ts';
import { buildCausalForecastSeries } from './forecastModel.ts';
import { buildCausalRegimeSeries } from './regimeDetector.ts';
import { selectEnsembleDecision, type SelectorState } from './selector.ts';
import { evaluateAllSpecialists } from './specialists.ts';

function stdDev(vals: number[]): number {
  if (vals.length < 2) return 0;
  const mean = vals.reduce((a, b) => a + b, 0) / vals.length;
  const v = vals.reduce((acc, x) => acc + (x - mean) ** 2, 0) / (vals.length - 1);
  return Math.sqrt(v);
}

function barsPerYear(interval: MarketInterval): number {
  return (365 * 24 * 60 * 60 * 1000) / INTERVAL_MS[interval];
}

export function buildSpecialistBreakdown(trades: AdaptiveTradeRecord[]): SpecialistPerformanceRow[] {
  const ids: SpecialistId[] = [
    'adx_ema_trend',
    'momentum_breakout',
    'range_mean_reversion',
    'volatility_adaptive',
    'ai_forecast',
  ];
  const out: SpecialistPerformanceRow[] = [];
  for (const id of ids) {
    const arr = trades.filter((t) => t.specialistId === id);
    if (arr.length === 0) {
      out.push({
        specialistId: id,
        trades: 0,
        winningTrades: 0,
        winRatePct: 0,
        netProfitUsd: 0,
        avgReturnPct: 0,
        profitFactor: null,
        maxDrawdownPct: 0,
        expectancyUsd: 0,
      });
      continue;
    }
    const wins = arr.filter((t) => t.netPnlUsd > 0);
    const losses = arr.filter((t) => t.netPnlUsd <= 0);
    const winSum = wins.reduce((a, t) => a + t.netPnlUsd, 0);
    const lossAbs = Math.abs(losses.reduce((a, t) => a + t.netPnlUsd, 0));
    const net = arr.reduce((a, t) => a + t.netPnlUsd, 0);
    let cum = 0;
    let peak = 0;
    let dd = 0;
    for (const t of arr) {
      cum += t.returnPct;
      if (cum > peak) peak = cum;
      if (peak - cum > dd) dd = peak - cum;
    }
    out.push({
      specialistId: id,
      trades: arr.length,
      winningTrades: wins.length,
      winRatePct: (wins.length / arr.length) * 100,
      netProfitUsd: net,
      avgReturnPct: arr.reduce((a, t) => a + t.returnPct, 0) / arr.length,
      profitFactor: lossAbs > 0 ? winSum / lossAbs : null,
      maxDrawdownPct: dd,
      expectancyUsd: net / arr.length,
    });
  }
  return out;
}

export function buildAdaptiveRegimeBreakdown(trades: AdaptiveTradeRecord[]): RegimePerfRow[] {
  const buckets = new Map<AdaptiveRegime, AdaptiveTradeRecord[]>();
  for (const t of trades) {
    const arr = buckets.get(t.entryRegime) ?? [];
    arr.push(t);
    buckets.set(t.entryRegime, arr);
  }
  const out: RegimePerfRow[] = [];
  for (const [regime, arr] of buckets.entries()) {
    const wins = arr.filter((t) => t.netPnlUsd > 0);
    const losses = arr.filter((t) => t.netPnlUsd <= 0);
    const winSum = wins.reduce((a, t) => a + t.netPnlUsd, 0);
    const lossAbs = Math.abs(losses.reduce((a, t) => a + t.netPnlUsd, 0));
    out.push({
      regime,
      trades: arr.length,
      winningTrades: wins.length,
      winRatePct: (wins.length / arr.length) * 100,
      netProfitUsd: arr.reduce((a, t) => a + t.netPnlUsd, 0),
      avgReturnPct: arr.reduce((a, t) => a + t.returnPct, 0) / arr.length,
      profitFactor: lossAbs > 0 ? winSum / lossAbs : null,
    });
  }
  out.sort((a, b) => b.netProfitUsd - a.netProfitUsd);
  return out;
}

export function computeAdaptiveMetrics(params: {
  startingBalanceUsd: number;
  endingBalanceUsd: number;
  buyAndHoldReturnPct: number;
  maxDrawdownPct: number;
  maxDrawdownUsd: number;
  trades: AdaptiveTradeRecord[];
  barReturns: number[];
  candleCount: number;
  interval: MarketInterval;
  barsInMarket: number;
  totalFeesUsd: number;
  totalSpreadUsd: number;
  totalSlippageUsd: number;
  totalFundingUsd: number;
  switchesCount: number;
  blockedByCostGate: number;
  blockedByRisk: number;
}): AdaptiveMetrics {
  const {
    startingBalanceUsd,
    endingBalanceUsd,
    buyAndHoldReturnPct,
    maxDrawdownPct,
    maxDrawdownUsd,
    trades,
    barReturns,
    candleCount,
    interval,
    barsInMarket,
    totalFeesUsd,
    totalSpreadUsd,
    totalSlippageUsd,
    totalFundingUsd,
    switchesCount,
    blockedByCostGate,
    blockedByRisk,
  } = params;

  const netProfitUsd = endingBalanceUsd - startingBalanceUsd;
  const netRoiPct = startingBalanceUsd > 0 ? (netProfitUsd / startingBalanceUsd) * 100 : 0;
  const years = candleCount / barsPerYear(interval);
  const annualizedReturnPct =
    years > 0.05 && endingBalanceUsd > 0 && startingBalanceUsd > 0
      ? (Math.pow(endingBalanceUsd / startingBalanceUsd, 1 / years) - 1) * 100
      : null;

  const wins = trades.filter((t) => t.netPnlUsd > 0);
  const losses = trades.filter((t) => t.netPnlUsd <= 0);
  const winSum = wins.reduce((a, t) => a + t.netPnlUsd, 0);
  const lossAbs = Math.abs(losses.reduce((a, t) => a + t.netPnlUsd, 0));
  const profitFactor = lossAbs > 0 ? winSum / lossAbs : null;
  const avgWinUsd = wins.length > 0 ? winSum / wins.length : null;
  const avgLossUsd = losses.length > 0 ? -lossAbs / losses.length : null;
  const expectancyUsd = trades.length > 0 ? netProfitUsd / trades.length : 0;
  const winRatePct = trades.length > 0 ? (wins.length / trades.length) * 100 : 0;
  const avgHoldHours =
    trades.length > 0 ? trades.reduce((a, t) => a + t.holdHours, 0) / trades.length : null;

  const ann = Math.sqrt(barsPerYear(interval));
  const meanBar = barReturns.length > 0 ? barReturns.reduce((a, b) => a + b, 0) / barReturns.length : 0;
  const sdBar = stdDev(barReturns);
  const sharpeRatio = trades.length >= 2 && sdBar > 1e-8 ? (meanBar / sdBar) * ann : null;

  // Standard downside semi-deviation Sortino
  const downsideSq =
    barReturns.length > 0
      ? barReturns.reduce((acc, r) => (r < 0 ? acc + r * r : acc), 0) / barReturns.length
      : 0;
  const downsideDev = Math.sqrt(downsideSq);
  const sortinoRatio = trades.length >= 2 && downsideDev > 1e-8 ? (meanBar / downsideDev) * ann : null;

  const calmarRatio =
    annualizedReturnPct !== null && maxDrawdownPct > 0.2
      ? annualizedReturnPct / maxDrawdownPct
      : null;
  const recoveryFactor = maxDrawdownUsd > 1 ? netProfitUsd / maxDrawdownUsd : null;

  return {
    startingBalanceUsd,
    endingBalanceUsd,
    netProfitUsd,
    netRoiPct,
    annualizedReturnPct,
    buyAndHoldReturnPct,
    profitFactor,
    sharpeRatio,
    sortinoRatio,
    calmarRatio,
    recoveryFactor,
    maxDrawdownPct,
    maxDrawdownUsd,
    winRatePct,
    expectancyUsd,
    avgWinUsd,
    avgLossUsd,
    totalTrades: trades.length,
    avgHoldHours,
    totalFeesUsd,
    totalSpreadUsd,
    totalSlippageUsd,
    totalFundingUsd,
    totalCostsUsd: totalFeesUsd + totalSpreadUsd + totalSlippageUsd + totalFundingUsd,
    exposurePct: candleCount > 0 ? (barsInMarket / candleCount) * 100 : 0,
    switchesCount,
    blockedByCostGate,
    blockedByRisk,
    bySpecialist: buildSpecialistBreakdown(trades),
    byRegime: buildAdaptiveRegimeBreakdown(trades),
  };
}

/**
 * Single shared causal simulation engine used for backtests, walk-forward folds,
 * strict validation, and discovery scoring.
 * Signal evaluated on completed bar `i-1`; execution fills at bar `i` open (ZERO look-ahead).
 */
export function runAdaptiveBacktest(params: {
  symbol: string;
  interval: MarketInterval;
  source: ExchangeSource;
  candles: OhlcvCandle[];
  config: AdaptiveEnsembleConfig;
  startingBalanceUsd: number;
  startIndex?: number;
  endIndex?: number;
  includeBaselines?: boolean;
  precomputedForecast?: ReturnType<typeof buildCausalForecastSeries>;
  precomputedRegimes?: ReturnType<typeof buildCausalRegimeSeries>;
  precomputedSeries?: ReturnType<typeof buildIndicatorSeries>;
}): AdaptiveBacktestResult {
  const {
    symbol,
    interval,
    source,
    config,
    startingBalanceUsd,
    includeBaselines = true,
  } = params;

  const candles = params.candles.filter((c) => c.closed);
  const safeCandles = candles.length >= 40 ? candles : params.candles;
  const startIdx = Math.max(35, params.startIndex ?? 35);
  const endIdx = Math.min(safeCandles.length - 1, params.endIndex ?? safeCandles.length - 1);

  const series = params.precomputedSeries ?? buildIndicatorSeries(safeCandles);
  const regimes = params.precomputedRegimes ?? buildCausalRegimeSeries(safeCandles, series);
  const rtCost = computeRoundTripCostPct(config.costs, interval, 'LONG');
  const forecastBundle =
    params.precomputedForecast ??
    buildCausalForecastSeries(safeCandles, series, {
      horizonBars: config.forecastHorizonBars,
      retrainEveryBars: config.forecastRetrainEveryBars,
      roundTripCostPct: rtCost.totalEstimatedCostPct,
    });

  const feeRate = config.costs.takerBps / 10_000;
  const slippageRate = config.costs.slippageBps / 10_000;
  const halfSpreadRate = config.costs.spreadBps / 10_000 / 2;
  const impactRate = slippageRate + halfSpreadRate;
  const fundingRate8h = config.costs.fundingRate8hBps / 10_000;
  const intervalHours = INTERVAL_MS[interval] / (60 * 60 * 1000);

  let cash = Math.max(100, startingBalanceUsd);
  let peakEquity = cash;
  let maxDrawdownUsd = 0;
  let maxDrawdownPct = 0;
  let barsInMarket = 0;
  let totalFeesUsd = 0;
  let totalSpreadUsd = 0;
  let totalSlippageUsd = 0;
  let totalFundingUsd = 0;
  let switchesCount = 0;
  let blockedByCostGate = 0;
  let blockedByRisk = 0;
  let dayStartUtc = '';
  let dailyRealizedUsd = 0;
  let circuitBreakerTripped = false;

  const trades: AdaptiveTradeRecord[] = [];
  const equityCurve: AdaptiveBacktestResult['equityCurve'] = [];
  const barReturns: number[] = [];
  let prevEquity = cash;

  const benchStartPrice = safeCandles[Math.min(startIdx, safeCandles.length - 1)]?.close || 1;
  const benchUnits = cash / benchStartPrice;

  let selectorState: SelectorState = { activeSpecialist: null, barsSinceSwitch: 0 };
  let lastDecision: EnsembleDecision | null = null;

  let open: {
    specialistId: SpecialistId;
    entryRegime: AdaptiveRegime;
    side: 'LONG' | 'SHORT';
    entryBarIndex: number;
    entryTime: number;
    entryRawPrice: number;
    entryPrice: number;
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
    confidence: number;
    expectedEdgePct: number;
  } | null = null;

  const closeOpen = (
    exitRawPrice: number,
    exitTime: number,
    exitIdx: number,
    exitReason: AdaptiveTradeRecord['exitReason']
  ) => {
    if (!open) return;
    const exitPrice =
      open.side === 'LONG' ? exitRawPrice * (1 - impactRate) : exitRawPrice * (1 + impactRate);
    const exitFeeUsd = open.quantity * exitPrice * feeRate;
    const exitSlippageUsd = exitRawPrice * slippageRate * open.quantity;
    const exitSpreadUsd = exitRawPrice * halfSpreadRate * open.quantity;
    const barsHeld = Math.max(1, exitIdx - open.entryBarIndex);
    const holdHours = barsHeld * intervalHours;
    const fundingPeriods = holdHours / 8;
    const fundingUsd =
      open.notionalUsd * fundingRate8h * fundingPeriods * (open.side === 'LONG' ? 1 : -0.5);

    const grossPnlUsd =
      open.side === 'LONG'
        ? (exitRawPrice - open.entryRawPrice) * open.quantity
        : (open.entryRawPrice - exitRawPrice) * open.quantity;
    const feesUsd = open.entryFeeUsd + exitFeeUsd;
    const spreadUsd = open.entrySpreadUsd + exitSpreadUsd;
    const slippageUsd = open.entrySlippageUsd + exitSlippageUsd;
    const netPnlUsd =
      (open.side === 'LONG'
        ? (exitPrice - open.entryPrice) * open.quantity
        : (open.entryPrice - exitPrice) * open.quantity) -
      feesUsd -
      fundingUsd;

    cash += open.notionalUsd + netPnlUsd;
    dailyRealizedUsd += netPnlUsd;
    totalFeesUsd += feesUsd;
    totalSpreadUsd += spreadUsd;
    totalSlippageUsd += slippageUsd;
    totalFundingUsd += fundingUsd;

    trades.push({
      id: `bt_${trades.length + 1}`,
      symbol,
      interval,
      specialistId: open.specialistId,
      entryRegime: open.entryRegime,
      side: open.side,
      entryTime: open.entryTime,
      exitTime,
      entryBarIndex: open.entryBarIndex,
      exitBarIndex: exitIdx,
      entryPrice: open.entryPrice,
      exitPrice,
      quantity: open.quantity,
      notionalUsd: open.notionalUsd,
      grossPnlUsd,
      feesUsd,
      spreadUsd,
      slippageUsd,
      fundingUsd,
      netPnlUsd,
      returnPct: open.notionalUsd > 0 ? (netPnlUsd / open.notionalUsd) * 100 : 0,
      barsHeld,
      holdHours,
      exitReason,
      confidence: open.confidence,
      expectedEdgePct: open.expectedEdgePct,
    });
    open = null;
  };

  for (let i = startIdx; i <= endIdx; i++) {
    const bar = safeCandles[i];
    const sigIdx = i - 1; // STRICTLY prior completed bar -> zero look-ahead
    const sigBar = safeCandles[sigIdx];
    const sigSeries = series[sigIdx];
    const sigRegime = regimes[sigIdx];
    const sigForecast = forecastBundle.predictions[sigIdx];

    const utcDay = new Date(bar.openTime).toISOString().slice(0, 10);
    if (utcDay !== dayStartUtc) {
      dayStartUtc = utcDay;
      dailyRealizedUsd = 0;
    }

    // 1. Evaluate ensemble strictly using completed bar `i - 1`
    const specialistSignals = evaluateAllSpecialists({
      candles: safeCandles,
      series,
      index: sigIdx,
      regime: sigRegime,
      forecast: sigForecast,
      config,
    });

    const { decision, nextSelectorState } = selectEnsembleDecision({
      timestamp: sigBar.closeTime,
      symbol,
      interval,
      regime: sigRegime,
      specialists: specialistSignals,
      forecast: sigForecast,
      pastTrades: trades,
      config,
      selectorState,
      dataStale: false,
    });
    if (decision.switched) switchesCount += 1;
    if (decision.blockedBy && decision.blockedBy.startsWith('Rejected:')) blockedByCostGate += 1;
    selectorState = nextSelectorState;
    lastDecision = decision;

    // 2. Manage open position (intrabar SL/TP/trailing/maxHold/opposite signal)
    if (open) {
      barsInMarket += 1;
      const barsHeld = i - open.entryBarIndex;
      const atrNow = sigSeries.atr14 ?? bar.open * 0.015;

      // Update trailing stop only AFTER position achieves +1.5x ATR favorable excursion
      if (open.trailingStopAtr !== null && config.risk.trailingStopEnabled) {
        if (open.side === 'LONG') {
          const favMove = open.highWaterPrice - open.entryPrice;
          if (favMove >= atrNow * 1.5) {
            const trail = open.highWaterPrice - atrNow * open.trailingStopAtr;
            if (trail > open.stopLossPrice) open.stopLossPrice = trail;
          }
        } else {
          const favMove = open.entryPrice - open.lowWaterPrice;
          if (favMove >= atrNow * 1.5) {
            const trail = open.lowWaterPrice + atrNow * open.trailingStopAtr;
            if (trail < open.stopLossPrice) open.stopLossPrice = trail;
          }
        }
      }

      // Prevent premature cross-specialist churn: exit on reversal only if same specialist
      // OR high-confidence reversal (>= 0.65) from an active trend/breakout specialist
      const ownerReversal = decision.selectedSpecialist === open.specialistId;
      const strongReversal =
        decision.confidence >= 0.65 &&
        (decision.selectedSpecialist === 'adx_ema_trend' ||
          decision.selectedSpecialist === 'momentum_breakout');
      if (
        (ownerReversal || strongReversal) &&
        ((open.side === 'LONG' && decision.finalSignal === 'SHORT') ||
          (open.side === 'SHORT' && decision.finalSignal === 'LONG'))
      ) {
        closeOpen(bar.open, bar.openTime, i, 'SIGNAL');
      } else if (barsHeld >= config.maxHoldBars) {
        closeOpen(bar.open, bar.openTime, i, 'MAX_HOLD');
      } else {
        // Conservative intrabar stop/target ordering (SL wins if both hit same bar)
        const hitSl =
          (open.side === 'LONG' && bar.low <= open.stopLossPrice) ||
          (open.side === 'SHORT' && bar.high >= open.stopLossPrice);
        const hitTp =
          (open.side === 'LONG' && bar.high >= open.takeProfitPrice) ||
          (open.side === 'SHORT' && bar.low <= open.takeProfitPrice);

        if (hitSl) {
          const reason: AdaptiveTradeRecord['exitReason'] =
            open.trailingStopAtr !== null &&
            ((open.side === 'LONG' && open.stopLossPrice > open.entryPrice) ||
              (open.side === 'SHORT' && open.stopLossPrice < open.entryPrice))
              ? 'TRAILING_STOP'
              : 'STOP_LOSS';
          closeOpen(open.stopLossPrice, bar.closeTime, i, reason);
        } else if (hitTp) {
          closeOpen(open.takeProfitPrice, bar.closeTime, i, 'TAKE_PROFIT');
        } else {
          if (bar.high > open.highWaterPrice) open.highWaterPrice = bar.high;
          if (bar.low < open.lowWaterPrice) open.lowWaterPrice = bar.low;
        }
      }
    }

    // 3. Open new position at bar[i].open if flat & permitted by risk controls
    const equityNow =
      cash +
      (open
        ? open.notionalUsd +
          (open.side === 'LONG'
            ? (bar.open - open.entryPrice) * open.quantity
            : (open.entryPrice - bar.open) * open.quantity) -
          open.entryFeeUsd
        : 0);

    const dailyLossBreached = dailyRealizedUsd <= -(equityNow * (config.risk.dailyLossLimitPct / 100));
    const ddPctNow = peakEquity > 0 ? ((peakEquity - equityNow) / peakEquity) * 100 : 0;
    if (ddPctNow >= config.risk.maxDrawdownPct) {
      circuitBreakerTripped = true;
    }

    if (!open && decision.finalSignal !== 'FLAT' && decision.selectedSpecialist) {
      if (circuitBreakerTripped || dailyLossBreached) {
        blockedByRisk += 1;
      } else {
        const atr = sigSeries.atr14 ?? bar.open * 0.015;
        const slDist = atr * decision.stopDistAtr;
        const tpDist = atr * decision.tpDistAtr;
        const slFrac = Math.max(0.003, slDist / bar.open);
        // Never Martingale: scale down in adverse regimes or high volatility
        const volPenalty = sigRegime.regime === 'HIGH_VOLATILITY' ? 0.5 : 1.0;
        const effRiskPct = config.risk.riskPerTradePct * Math.min(1.1, decision.sizeMultiplier) * volPenalty;
        const maxPosUsd = equityNow * (Math.min(config.risk.maxPositionPct, config.risk.maxTotalExposurePct) / 100);
        const riskSizedUsd = (equityNow * (effRiskPct / 100)) / slFrac;
        const notionalUsd = Math.min(cash * 0.96, maxPosUsd, riskSizedUsd);

        if (notionalUsd >= 15 && slDist > 0) {
          const side = decision.finalSignal;
          const entryPrice =
            side === 'LONG' ? bar.open * (1 + impactRate) : bar.open * (1 - impactRate);
          const quantity = notionalUsd / entryPrice;
          const entryFeeUsd = notionalUsd * feeRate;
          const entrySlippageUsd = bar.open * slippageRate * quantity;
          const entrySpreadUsd = bar.open * halfSpreadRate * quantity;
          cash -= notionalUsd;
          open = {
            specialistId: decision.selectedSpecialist,
            entryRegime: sigRegime.regime,
            side,
            entryBarIndex: i,
            entryTime: bar.openTime,
            entryRawPrice: bar.open,
            entryPrice,
            quantity,
            notionalUsd,
            stopLossPrice: side === 'LONG' ? Math.max(entryPrice * 0.05, entryPrice - slDist) : entryPrice + slDist,
            takeProfitPrice: side === 'LONG' ? entryPrice + tpDist : Math.max(entryPrice * 0.05, entryPrice - tpDist),
            trailingStopAtr: decision.trailingStopAtr,
            highWaterPrice: bar.high,
            lowWaterPrice: bar.low,
            entryFeeUsd,
            entrySpreadUsd,
            entrySlippageUsd,
            confidence: decision.confidence,
            expectedEdgePct: decision.costGate.expectedEdgeAfterCostsPct,
          };
        } else {
          blockedByRisk += 1;
        }
      }
    }

    // 4. Mark-to-market equity curve & drawdown
    const unrealized = open
      ? (open.side === 'LONG'
          ? (bar.close - open.entryPrice) * open.quantity
          : (open.entryPrice - bar.close) * open.quantity) - open.entryFeeUsd
      : 0;
    const equity = cash + (open ? open.notionalUsd + unrealized : 0);
    if (equity > peakEquity) peakEquity = equity;
    const ddUsd = Math.max(0, peakEquity - equity);
    const ddPct = peakEquity > 0 ? (ddUsd / peakEquity) * 100 : 0;
    if (ddUsd > maxDrawdownUsd) maxDrawdownUsd = ddUsd;
    if (ddPct > maxDrawdownPct) maxDrawdownPct = ddPct;
    if (prevEquity > 0) barReturns.push((equity - prevEquity) / prevEquity);
    prevEquity = equity;

    equityCurve.push({
      time: bar.closeTime,
      equityUsd: Number(equity.toFixed(2)),
      drawdownPct: Number(ddPct.toFixed(2)),
      benchmarkUsd: Number((benchUnits * bar.close).toFixed(2)),
    });
  }

  // Close open position at slice end
  if (open && endIdx >= startIdx) {
    closeOpen(safeCandles[endIdx].close, safeCandles[endIdx].closeTime, endIdx, 'END_OF_DATA');
  }

  const endClose = safeCandles[Math.min(endIdx, safeCandles.length - 1)]?.close || benchStartPrice;
  const buyAndHoldReturnPct = ((endClose - benchStartPrice) / benchStartPrice) * 100;
  const candleSpan = Math.max(0, endIdx - startIdx + 1);

  const metrics = computeAdaptiveMetrics({
    startingBalanceUsd,
    endingBalanceUsd: cash,
    buyAndHoldReturnPct,
    maxDrawdownPct,
    maxDrawdownUsd,
    trades,
    barReturns,
    candleCount: candleSpan,
    interval,
    barsInMarket,
    totalFeesUsd,
    totalSpreadUsd,
    totalSlippageUsd,
    totalFundingUsd,
    switchesCount,
    blockedByCostGate,
    blockedByRisk,
  });

  const baselines: BaselineComparisonRow[] = includeBaselines
    ? runBaselineComparisons({
        candles: safeCandles.slice(Math.max(0, startIdx - 35), endIdx + 1),
        symbol,
        interval,
        source,
        startingBalanceUsd,
        config,
        adaptiveBuyAndHoldPct: buyAndHoldReturnPct,
      })
    : [];

  return {
    id: `abt_${crypto.randomUUID().slice(0, 10)}`,
    symbol,
    interval,
    source,
    candleCount: candleSpan,
    firstTime: safeCandles[startIdx]?.openTime ?? 0,
    lastTime: safeCandles[endIdx]?.closeTime ?? 0,
    configVersion: config.version,
    metrics,
    trades,
    equityCurve,
    baselines,
    forecastReport: forecastBundle.report,
    lastDecision,
  };
}

function runBaselineComparisons(params: {
  candles: OhlcvCandle[];
  symbol: string;
  interval: MarketInterval;
  source: ExchangeSource;
  startingBalanceUsd: number;
  config: AdaptiveEnsembleConfig;
  adaptiveBuyAndHoldPct: number;
}): BaselineComparisonRow[] {
  const { candles, symbol, interval, source, startingBalanceUsd, config, adaptiveBuyAndHoldPct } = params;
  const validationStub = {
    totalCandles: candles.length,
    closedCandles: candles.length,
    gapCount: 0,
    missingIntervals: 0,
    duplicateCount: 0,
    invalidCandleCount: 0,
    firstTimestamp: candles[0]?.openTime ?? null,
    lastTimestamp: candles[candles.length - 1]?.openTime ?? null,
    ageMs: 0,
    isStale: false,
    expectedIntervalMs: INTERVAL_MS[interval],
    warnings: [],
  };

  const baseFees = {
    makerBps: config.costs.makerBps,
    takerBps: config.costs.takerBps,
    slippageBps: config.costs.slippageBps,
    spreadBps: config.costs.spreadBps,
    fundingRate8hBps: config.costs.fundingRate8hBps,
  };

  const adxEmaCfg: StrategyConfig = {
    name: 'Baseline: ADX>22 EMA 20/50',
    description: 'Baseline ADX-gated EMA trend strategy',
    symbol,
    timeframe: interval,
    direction: config.allowShort ? 'BOTH' : 'LONG',
    marketType: 'perp',
    entryLong: {
      logic: 'AND',
      conditions: [
        { left: { kind: 'indicator', indicator: 'adx', period: 14 }, operator: 'gt', right: { kind: 'constant', value: 22 } },
        { left: { kind: 'indicator', indicator: 'ema', period: 20 }, operator: 'gt', right: { kind: 'indicator', indicator: 'ema', period: 50 } },
        { left: { kind: 'indicator', indicator: 'plus_di', period: 14 }, operator: 'gt', right: { kind: 'indicator', indicator: 'minus_di', period: 14 } },
      ],
    },
    exitLong: {
      logic: 'OR',
      conditions: [
        { left: { kind: 'indicator', indicator: 'ema', period: 20 }, operator: 'crosses_below', right: { kind: 'indicator', indicator: 'ema', period: 50 } },
      ],
    },
    entryShort: {
      logic: 'AND',
      conditions: [
        { left: { kind: 'indicator', indicator: 'adx', period: 14 }, operator: 'gt', right: { kind: 'constant', value: 22 } },
        { left: { kind: 'indicator', indicator: 'ema', period: 20 }, operator: 'lt', right: { kind: 'indicator', indicator: 'ema', period: 50 } },
        { left: { kind: 'indicator', indicator: 'minus_di', period: 14 }, operator: 'gt', right: { kind: 'indicator', indicator: 'plus_di', period: 14 } },
      ],
    },
    exitShort: {
      logic: 'OR',
      conditions: [
        { left: { kind: 'indicator', indicator: 'ema', period: 20 }, operator: 'crosses_above', right: { kind: 'indicator', indicator: 'ema', period: 50 } },
      ],
    },
    risk: {
      stopLossType: 'atr',
      stopLossValue: 2.5,
      takeProfitType: 'atr',
      takeProfitValue: 5.5,
      riskPerTradePct: config.risk.riskPerTradePct,
      maxPositionPct: config.risk.maxPositionPct,
      maxHoldBars: config.maxHoldBars,
    },
    fees: baseFees,
  };

  const emaCrossCfg: StrategyConfig = {
    name: 'Baseline: Simple EMA 12/26',
    description: 'Simple EMA crossover baseline',
    symbol,
    timeframe: interval,
    direction: config.allowShort ? 'BOTH' : 'LONG',
    marketType: 'perp',
    entryLong: {
      logic: 'AND',
      conditions: [
        { left: { kind: 'indicator', indicator: 'ema', period: 12 }, operator: 'crosses_above', right: { kind: 'indicator', indicator: 'ema', period: 26 } },
      ],
    },
    exitLong: {
      logic: 'OR',
      conditions: [
        { left: { kind: 'indicator', indicator: 'ema', period: 12 }, operator: 'crosses_below', right: { kind: 'indicator', indicator: 'ema', period: 26 } },
      ],
    },
    entryShort: {
      logic: 'AND',
      conditions: [
        { left: { kind: 'indicator', indicator: 'ema', period: 12 }, operator: 'crosses_below', right: { kind: 'indicator', indicator: 'ema', period: 26 } },
      ],
    },
    exitShort: {
      logic: 'OR',
      conditions: [
        { left: { kind: 'indicator', indicator: 'ema', period: 12 }, operator: 'crosses_above', right: { kind: 'indicator', indicator: 'ema', period: 26 } },
      ],
    },
    risk: {
      stopLossType: 'atr',
      stopLossValue: 2.0,
      takeProfitType: 'atr',
      takeProfitValue: 4.0,
      riskPerTradePct: config.risk.riskPerTradePct,
      maxPositionPct: config.risk.maxPositionPct,
      maxHoldBars: config.maxHoldBars,
    },
    fees: baseFees,
  };

  const momentumCfg: StrategyConfig = {
    name: 'Baseline: Momentum (MACD/Vol)',
    description: 'Simple momentum baseline',
    symbol,
    timeframe: interval,
    direction: config.allowShort ? 'BOTH' : 'LONG',
    marketType: 'perp',
    entryLong: {
      logic: 'AND',
      conditions: [
        { left: { kind: 'indicator', indicator: 'macd_hist', fastPeriod: 12, slowPeriod: 26, signalPeriod: 9 }, operator: 'crosses_above', right: { kind: 'constant', value: 0 } },
        { left: { kind: 'indicator', indicator: 'volume_ratio' }, operator: 'gt', right: { kind: 'constant', value: 1.0 } },
      ],
    },
    exitLong: {
      logic: 'OR',
      conditions: [
        { left: { kind: 'indicator', indicator: 'macd_hist', fastPeriod: 12, slowPeriod: 26, signalPeriod: 9 }, operator: 'crosses_below', right: { kind: 'constant', value: 0 } },
      ],
    },
    entryShort: {
      logic: 'AND',
      conditions: [
        { left: { kind: 'indicator', indicator: 'macd_hist', fastPeriod: 12, slowPeriod: 26, signalPeriod: 9 }, operator: 'crosses_below', right: { kind: 'constant', value: 0 } },
        { left: { kind: 'indicator', indicator: 'volume_ratio' }, operator: 'gt', right: { kind: 'constant', value: 1.0 } },
      ],
    },
    exitShort: {
      logic: 'OR',
      conditions: [
        { left: { kind: 'indicator', indicator: 'macd_hist', fastPeriod: 12, slowPeriod: 26, signalPeriod: 9 }, operator: 'crosses_above', right: { kind: 'constant', value: 0 } },
      ],
    },
    risk: {
      stopLossType: 'atr',
      stopLossValue: 2.0,
      takeProfitType: 'atr',
      takeProfitValue: 4.0,
      riskPerTradePct: config.risk.riskPerTradePct,
      maxPositionPct: config.risk.maxPositionPct,
      maxHoldBars: config.maxHoldBars,
    },
    fees: baseFees,
  };

  const rows: BaselineComparisonRow[] = [
    {
      name: 'Buy & Hold',
      netRoiPct: Number(adaptiveBuyAndHoldPct.toFixed(2)),
      buyAndHoldDeltaPct: 0,
      totalTrades: 1,
      winRatePct: adaptiveBuyAndHoldPct > 0 ? 100 : 0,
      profitFactor: null,
      maxDrawdownPct: 0,
      sharpeRatio: null,
      totalCostsUsd: 0,
    },
  ];

  for (const cfg of [adxEmaCfg, emaCrossCfg, momentumCfg]) {
    const bt = runBacktestOnCandles({
      config: cfg,
      candles,
      source,
      validation: validationStub,
      startingBalanceUsd,
    });
    rows.push({
      name: cfg.name.replace('Baseline: ', ''),
      netRoiPct: Number(bt.metrics.returnPct.toFixed(2)),
      buyAndHoldDeltaPct: Number((bt.metrics.returnPct - adaptiveBuyAndHoldPct).toFixed(2)),
      totalTrades: bt.metrics.totalTrades,
      winRatePct: Number(bt.metrics.winRatePct.toFixed(1)),
      profitFactor: bt.metrics.profitFactor !== null ? Number(bt.metrics.profitFactor.toFixed(2)) : null,
      maxDrawdownPct: Number(bt.metrics.maxDrawdownPct.toFixed(2)),
      sharpeRatio: bt.metrics.sharpeRatio !== null ? Number(bt.metrics.sharpeRatio.toFixed(2)) : null,
      totalCostsUsd: Number(bt.metrics.totalCostsUsd.toFixed(2)),
    });
  }

  return rows;
}
