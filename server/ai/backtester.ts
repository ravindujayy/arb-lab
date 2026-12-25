import crypto from 'node:crypto';
import type {
  BacktestResult,
  BacktestSummaryMetrics,
  BacktestTrade,
  DataValidationReport,
  EquityPoint,
  ExchangeSource,
  MarketInterval,
  MarketRegime,
  OhlcvCandle,
  RegimePerformanceBreakdown,
  StrategyConfig,
} from '../../src/aiTypes.ts';
import { buildIndicatorSeries, classifyMarketRegime, computeATR } from './indicators.ts';
import { INTERVAL_MS } from './marketData.ts';
import { evaluateBarSignals, StrategySeriesCache } from './strategyEngine.ts';

function stdDev(values: number[]): number {
  if (values.length < 2) return 0;
  const mean = values.reduce((a, b) => a + b, 0) / values.length;
  const variance = values.reduce((acc, v) => acc + (v - mean) ** 2, 0) / (values.length - 1);
  return Math.sqrt(variance);
}

function barsPerYear(interval: MarketInterval): number {
  const ms = INTERVAL_MS[interval];
  return (365 * 24 * 60 * 60 * 1000) / ms;
}

export function computeStrategyRiskScore(params: {
  maxDrawdownPct: number;
  totalTrades: number;
  netProfitUsd: number;
  profitFactor: number | null;
  totalCostsUsd: number;
  startingBalanceUsd: number;
}): number {
  // 0 (lowest risk) to 100 (highest risk)
  let score = 0;
  // Drawdown component (0–45 pts)
  score += Math.min(45, params.maxDrawdownPct * 2.5);
  // Sample uncertainty component (0–25 pts)
  if (params.totalTrades === 0) score += 20;
  else if (params.totalTrades < 10) score += 25;
  else if (params.totalTrades < 20) score += 16;
  else if (params.totalTrades < 30) score += 8;
  // Negative expectancy / weak PF component (0–20 pts)
  if (params.netProfitUsd < 0) score += 15;
  if (params.profitFactor !== null && params.profitFactor < 1) score += 5;
  // Fee/cost drag component (0–10 pts)
  if (params.startingBalanceUsd > 0) {
    const dragPct = (params.totalCostsUsd / params.startingBalanceUsd) * 100;
    score += Math.min(10, dragPct * 1.5);
  }
  return Math.max(0, Math.min(100, Math.round(score)));
}

export interface RunBacktestParams {
  strategyId?: string;
  strategyName?: string;
  config: StrategyConfig;
  candles: OhlcvCandle[];
  htfCandles?: OhlcvCandle[] | null;
  source: ExchangeSource;
  validation: DataValidationReport;
  startingBalanceUsd: number;
  useMakerFees?: boolean;
  includeFunding?: boolean;
  id?: string;
}

interface OpenPosition {
  side: 'LONG' | 'SHORT';
  entryBarIndex: number;
  entryTime: number;
  entryRawPrice: number;
  entryPrice: number;
  quantity: number;
  notionalUsd: number;
  entryFeeUsd: number;
  entrySlippageUsd: number;
  entrySpreadUsd: number;
  entryRegime: MarketRegime;
  stopLossPrice: number;
  takeProfitPrice: number;
  highWaterPrice: number;
  lowWaterPrice: number;
  barsHeld: number;
}

function buildRegimeBreakdown(trades: BacktestTrade[]): RegimePerformanceBreakdown[] {
  const buckets = new Map<MarketRegime, BacktestTrade[]>();
  for (const t of trades) {
    const r = t.entryRegime ?? 'UNKNOWN';
    const arr = buckets.get(r) ?? [];
    arr.push(t);
    buckets.set(r, arr);
  }
  const out: RegimePerformanceBreakdown[] = [];
  for (const [regime, arr] of buckets.entries()) {
    const wins = arr.filter((t) => t.netPnlUsd > 0);
    const losses = arr.filter((t) => t.netPnlUsd <= 0);
    const winSum = wins.reduce((a, t) => a + t.netPnlUsd, 0);
    const lossSumAbs = Math.abs(losses.reduce((a, t) => a + t.netPnlUsd, 0));
    const netProfitUsd = arr.reduce((a, t) => a + t.netPnlUsd, 0);
    const avgReturnPct = arr.reduce((a, t) => a + t.returnPct, 0) / arr.length;
    out.push({
      regime,
      trades: arr.length,
      winningTrades: wins.length,
      winRatePct: (wins.length / arr.length) * 100,
      netProfitUsd,
      avgReturnPct,
      profitFactor: lossSumAbs > 0 ? winSum / lossSumAbs : null,
    });
  }
  out.sort((a, b) => b.netProfitUsd - a.netProfitUsd);
  return out;
}

export function runBacktestOnCandles(params: RunBacktestParams): BacktestResult {
  const {
    strategyId,
    config,
    candles: rawCandles,
    htfCandles = null,
    source,
    validation,
    startingBalanceUsd,
    useMakerFees = false,
    includeFunding = config.marketType === 'perp',
  } = params;

  const candles = rawCandles.filter((c) => c.closed);
  const safeCandles = candles.length >= 20 ? candles : rawCandles;
  const warnings: string[] = [...validation.warnings];

  if (safeCandles.length < 30) {
    warnings.push('Very short candle sample (< 30 bars). Results may not be reliable.');
  }

  const feeRate = ((useMakerFees ? config.fees.makerBps : config.fees.takerBps) || 0) / 10_000;
  const slippageRate = (config.fees.slippageBps || 0) / 10_000;
  const halfSpreadRate = ((config.fees.spreadBps ?? 0) / 10_000) / 2;
  const totalImpactRate = slippageRate + halfSpreadRate;
  const fundingRate8h = includeFunding ? (config.fees.fundingRate8hBps || 0) / 10_000 : 0;
  const intervalHours = INTERVAL_MS[config.timeframe] / (60 * 60 * 1000);

  const cache = new StrategySeriesCache(safeCandles);
  const atr14 = computeATR(safeCandles, 14);
  // Precompute causal indicator series strictly per bar for entry-bar regime tagging
  const indicatorSeries = buildIndicatorSeries(safeCandles);
  const barRegimes: MarketRegime[] = indicatorSeries.map((pt) => classifyMarketRegime(pt).regime);

  let cash = Math.max(100, startingBalanceUsd);
  let peakEquity = cash;
  let maxDrawdownUsd = 0;
  let maxDrawdownPct = 0;
  let barsInMarket = 0;
  let totalFeesUsd = 0;
  let totalSlippageUsd = 0;
  let totalSpreadUsd = 0;
  let totalFundingUsd = 0;

  let open: OpenPosition | null = null;
  const trades: BacktestTrade[] = [];
  const equityCurve: EquityPoint[] = [];

  const firstClose = safeCandles[0]?.close ?? 1;
  const benchmarkUnits = cash / firstClose;

  function computeStopAndTarget(
    side: 'LONG' | 'SHORT',
    entryPrice: number,
    signalBarIndex: number
  ): { sl: number; tp: number } {
    const atr = atr14[signalBarIndex] ?? entryPrice * 0.015;
    const slDist =
      config.risk.stopLossType === 'atr'
        ? atr * config.risk.stopLossValue
        : entryPrice * (config.risk.stopLossValue / 100);
    const tpDist =
      config.risk.takeProfitType === 'atr'
        ? atr * config.risk.takeProfitValue
        : entryPrice * (config.risk.takeProfitValue / 100);

    if (side === 'LONG') {
      return {
        sl: Math.max(entryPrice * 0.01, entryPrice - slDist),
        tp: entryPrice + tpDist,
      };
    }
    return {
      sl: entryPrice + slDist,
      tp: Math.max(entryPrice * 0.01, entryPrice - tpDist),
    };
  }

  function closeOpenPosition(
    pos: OpenPosition,
    exitRawPrice: number,
    exitTime: number,
    exitReason: BacktestTrade['exitReason']
  ) {
    const exitPrice =
      pos.side === 'LONG'
        ? exitRawPrice * (1 - totalImpactRate)
        : exitRawPrice * (1 + totalImpactRate);
    const exitNotional = pos.quantity * exitPrice;
    const exitFeeUsd = exitNotional * feeRate;
    const exitSlippageUsd = exitRawPrice * slippageRate * pos.quantity;
    const exitSpreadUsd = exitRawPrice * halfSpreadRate * pos.quantity;

    const grossPnlUsd =
      pos.side === 'LONG'
        ? (exitRawPrice - pos.entryRawPrice) * pos.quantity
        : (pos.entryRawPrice - exitRawPrice) * pos.quantity;

    const holdHours = Math.max(intervalHours, pos.barsHeld * intervalHours);
    const fundingPeriods = holdHours / 8;
    const fundingUsd =
      includeFunding && config.marketType === 'perp'
        ? pos.notionalUsd * fundingRate8h * fundingPeriods * (pos.side === 'LONG' ? 1 : -0.5)
        : 0;

    const feesUsd = pos.entryFeeUsd + exitFeeUsd;
    const slippageUsd = pos.entrySlippageUsd + exitSlippageUsd;
    const spreadUsd = pos.entrySpreadUsd + exitSpreadUsd;
    const netPnlUsd =
      (pos.side === 'LONG'
        ? (exitPrice - pos.entryPrice) * pos.quantity
        : (pos.entryPrice - exitPrice) * pos.quantity) -
      feesUsd -
      fundingUsd;

    cash += pos.notionalUsd + netPnlUsd;
    totalFeesUsd += feesUsd;
    totalSlippageUsd += slippageUsd;
    totalSpreadUsd += spreadUsd;
    totalFundingUsd += fundingUsd;

    const maePct =
      pos.side === 'LONG'
        ? Math.min(0, ((pos.lowWaterPrice - pos.entryPrice) / pos.entryPrice) * 100)
        : Math.min(0, ((pos.entryPrice - pos.highWaterPrice) / pos.entryPrice) * 100);
    const mfePct =
      pos.side === 'LONG'
        ? Math.max(0, ((pos.highWaterPrice - pos.entryPrice) / pos.entryPrice) * 100)
        : Math.max(0, ((pos.entryPrice - pos.lowWaterPrice) / pos.entryPrice) * 100);

    trades.push({
      id: `bt_${trades.length + 1}`,
      side: pos.side,
      entryTime: pos.entryTime,
      exitTime,
      entryPrice: pos.entryPrice,
      exitPrice,
      quantity: pos.quantity,
      notionalUsd: pos.notionalUsd,
      grossPnlUsd,
      feesUsd,
      slippageUsd,
      spreadUsd,
      fundingUsd,
      netPnlUsd,
      returnPct: pos.notionalUsd > 0 ? (netPnlUsd / pos.notionalUsd) * 100 : 0,
      exitReason,
      barsHeld: pos.barsHeld,
      maePct,
      mfePct,
      entryRegime: pos.entryRegime,
    });
  }

  // Strictly NO look-ahead bias:
  // Evaluate signal & regime at closed bar `i - 1`, execute fills at bar `i` open.
  for (let i = 1; i < safeCandles.length; i++) {
    const prevCandle = safeCandles[i - 1];
    const bar = safeCandles[i];

    const signals = evaluateBarSignals(config, cache, i - 1, prevCandle.closeTime, htfCandles);

    if (open) {
      open.barsHeld += 1;
      open.highWaterPrice = Math.max(open.highWaterPrice, bar.high);
      open.lowWaterPrice = Math.min(open.lowWaterPrice, bar.low);

      let closedThisBar = false;

      // Conservative intrabar SL/TP order: stop loss checked before take profit
      if (open.side === 'LONG') {
        if (bar.low <= open.stopLossPrice) {
          closeOpenPosition(open, Math.min(bar.open, open.stopLossPrice), bar.closeTime, 'STOP_LOSS');
          open = null;
          closedThisBar = true;
        } else if (bar.high >= open.takeProfitPrice) {
          closeOpenPosition(open, Math.max(bar.open, open.takeProfitPrice), bar.closeTime, 'TAKE_PROFIT');
          open = null;
          closedThisBar = true;
        } else if (config.risk.trailingStopPct && config.risk.trailingStopPct > 0) {
          const trailStop = open.highWaterPrice * (1 - config.risk.trailingStopPct / 100);
          if (trailStop > open.stopLossPrice) open.stopLossPrice = trailStop;
          if (bar.low <= open.stopLossPrice) {
            closeOpenPosition(open, open.stopLossPrice, bar.closeTime, 'TRAILING_STOP');
            open = null;
            closedThisBar = true;
          }
        }
      } else {
        if (bar.high >= open.stopLossPrice) {
          closeOpenPosition(open, Math.max(bar.open, open.stopLossPrice), bar.closeTime, 'STOP_LOSS');
          open = null;
          closedThisBar = true;
        } else if (bar.low <= open.takeProfitPrice) {
          closeOpenPosition(open, Math.min(bar.open, open.takeProfitPrice), bar.closeTime, 'TAKE_PROFIT');
          open = null;
          closedThisBar = true;
        } else if (config.risk.trailingStopPct && config.risk.trailingStopPct > 0) {
          const trailStop = open.lowWaterPrice * (1 + config.risk.trailingStopPct / 100);
          if (trailStop < open.stopLossPrice) open.stopLossPrice = trailStop;
          if (bar.high >= open.stopLossPrice) {
            closeOpenPosition(open, open.stopLossPrice, bar.closeTime, 'TRAILING_STOP');
            open = null;
            closedThisBar = true;
          }
        }
      }

      if (!closedThisBar && open) {
        const shouldSignalExit =
          (open.side === 'LONG' && (signals.exitLong || signals.enterShort)) ||
          (open.side === 'SHORT' && (signals.exitShort || signals.enterLong));
        const maxHoldHit =
          config.risk.maxHoldBars !== undefined && open.barsHeld >= config.risk.maxHoldBars;

        if (shouldSignalExit) {
          closeOpenPosition(open, bar.open, bar.openTime, 'SIGNAL');
          open = null;
        } else if (maxHoldHit) {
          closeOpenPosition(open, bar.close, bar.closeTime, 'MAX_HOLD');
          open = null;
        }
      }
    }

    if (!open && cash > 10) {
      const targetSide: 'LONG' | 'SHORT' | null = signals.enterLong
        ? 'LONG'
        : signals.enterShort
          ? 'SHORT'
          : null;

      if (targetSide) {
        const fillPrice =
          targetSide === 'LONG'
            ? bar.open * (1 + totalImpactRate)
            : bar.open * (1 - totalImpactRate);
        const { sl, tp } = computeStopAndTarget(targetSide, fillPrice, i - 1);
        const slFraction = Math.max(0.002, Math.abs(fillPrice - sl) / fillPrice);
        const riskBudgetUsd = cash * (config.risk.riskPerTradePct / 100);
        const riskSizedNotional = riskBudgetUsd / slFraction;
        const maxNotional = cash * (config.risk.maxPositionPct / 100);
        const notionalUsd = Math.max(0, Math.min(maxNotional, riskSizedNotional, cash * 0.98));

        if (notionalUsd >= 10) {
          const quantity = notionalUsd / fillPrice;
          const entryFeeUsd = notionalUsd * feeRate;
          const entrySlippageUsd = bar.open * slippageRate * quantity;
          const entrySpreadUsd = bar.open * halfSpreadRate * quantity;

          cash -= notionalUsd;
          open = {
            side: targetSide,
            entryBarIndex: i,
            entryTime: bar.openTime,
            entryRawPrice: bar.open,
            entryPrice: fillPrice,
            quantity,
            notionalUsd,
            entryFeeUsd,
            entrySlippageUsd,
            entrySpreadUsd,
            entryRegime: barRegimes[i - 1] ?? 'UNKNOWN',
            stopLossPrice: sl,
            takeProfitPrice: tp,
            highWaterPrice: Math.max(fillPrice, bar.high),
            lowWaterPrice: Math.min(fillPrice, bar.low),
            barsHeld: 0,
          };
        }
      }
    }

    let equity = cash;
    if (open) {
      barsInMarket += 1;
      const unreal =
        open.side === 'LONG'
          ? (bar.close - open.entryPrice) * open.quantity
          : (open.entryPrice - bar.close) * open.quantity;
      equity += open.notionalUsd + unreal - open.entryFeeUsd;
    }

    if (equity > peakEquity) peakEquity = equity;
    const ddUsd = Math.max(0, peakEquity - equity);
    const ddPct = peakEquity > 0 ? (ddUsd / peakEquity) * 100 : 0;
    if (ddUsd > maxDrawdownUsd) maxDrawdownUsd = ddUsd;
    if (ddPct > maxDrawdownPct) maxDrawdownPct = ddPct;

    equityCurve.push({
      time: bar.closeTime,
      equityUsd: Number(equity.toFixed(2)),
      drawdownPct: Number(ddPct.toFixed(2)),
      benchmarkEquityUsd: Number((benchmarkUnits * bar.close).toFixed(2)),
    });
  }

  if (open && safeCandles.length > 0) {
    const last = safeCandles[safeCandles.length - 1];
    closeOpenPosition(open, last.close, last.closeTime, 'END_OF_DATA');
    open = null;
    if (equityCurve.length > 0) {
      if (cash > peakEquity) peakEquity = cash;
      const ddUsd = Math.max(0, peakEquity - cash);
      const ddPct = peakEquity > 0 ? (ddUsd / peakEquity) * 100 : 0;
      if (ddUsd > maxDrawdownUsd) maxDrawdownUsd = ddUsd;
      if (ddPct > maxDrawdownPct) maxDrawdownPct = ddPct;
      equityCurve[equityCurve.length - 1].equityUsd = Number(cash.toFixed(2));
      equityCurve[equityCurve.length - 1].drawdownPct = Number(ddPct.toFixed(2));
    }
  }

  const endingBalanceUsd = cash;
  const netProfitUsd = endingBalanceUsd - startingBalanceUsd;
  const grossProfitUsd = trades.reduce((acc, t) => acc + t.grossPnlUsd, 0);
  const winning = trades.filter((t) => t.netPnlUsd > 0);
  const losing = trades.filter((t) => t.netPnlUsd <= 0);
  const totalWinsUsd = winning.reduce((a, t) => a + t.netPnlUsd, 0);
  const totalLossesUsdAbs = Math.abs(losing.reduce((a, t) => a + t.netPnlUsd, 0));

  const profitFactor =
    losing.length > 0 && totalLossesUsdAbs > 0 ? totalWinsUsd / totalLossesUsdAbs : null;
  const recoveryFactor = maxDrawdownUsd > 0 ? netProfitUsd / maxDrawdownUsd : null;

  const avgWinUsd = winning.length > 0 ? totalWinsUsd / winning.length : null;
  const avgLossUsd = losing.length > 0 ? -totalLossesUsdAbs / losing.length : null;
  const winRatePct = trades.length > 0 ? (winning.length / trades.length) * 100 : 0;
  const expectancyUsd = trades.length > 0 ? netProfitUsd / trades.length : null;
  const avgDurationBars =
    trades.length > 0 ? trades.reduce((a, t) => a + t.barsHeld, 0) / trades.length : null;
  const avgHoldingHours = avgDurationBars !== null ? avgDurationBars * intervalHours : null;

  // Bar-to-bar equity returns for Sharpe & standard downside-deviation Sortino
  const eqReturns: number[] = [];
  for (let i = 1; i < equityCurve.length; i++) {
    const prev = equityCurve[i - 1].equityUsd;
    if (prev > 0) eqReturns.push((equityCurve[i].equityUsd - prev) / prev);
  }
  const annualFactor = Math.sqrt(barsPerYear(config.timeframe));
  const meanRet =
    eqReturns.length > 0 ? eqReturns.reduce((a, b) => a + b, 0) / eqReturns.length : 0;
  const totalSd = stdDev(eqReturns);
  const downsideSemiDev =
    eqReturns.length > 0
      ? Math.sqrt(eqReturns.reduce((acc, r) => acc + Math.min(0, r) ** 2, 0) / eqReturns.length)
      : 0;

  const meaningfulStats = trades.length >= 10 && eqReturns.length >= 40;
  const sharpeRatio = meaningfulStats && totalSd > 1e-10 ? (meanRet / totalSd) * annualFactor : null;
  const sortinoRatio =
    meaningfulStats && downsideSemiDev > 1e-10 ? (meanRet / downsideSemiDev) * annualFactor : null;

  const lastClose = safeCandles[safeCandles.length - 1]?.close ?? firstClose;
  const buyAndHoldReturnPct = firstClose > 0 ? ((lastClose - firstClose) / firstClose) * 100 : 0;
  const returnPct = startingBalanceUsd > 0 ? (netProfitUsd / startingBalanceUsd) * 100 : 0;
  const isNetProfitable = trades.length > 0 && netProfitUsd > 0 && returnPct > 0;
  const totalCostsUsd = totalFeesUsd + totalSlippageUsd + totalSpreadUsd + totalFundingUsd;
  const regimeBreakdown = buildRegimeBreakdown(trades);
  const riskScore = computeStrategyRiskScore({
    maxDrawdownPct,
    totalTrades: trades.length,
    netProfitUsd,
    profitFactor,
    totalCostsUsd,
    startingBalanceUsd,
  });

  const smallSampleWarning = trades.length < 30;
  if (smallSampleWarning) {
    warnings.push(
      `Small sample size (${trades.length} trade${trades.length === 1 ? '' : 's'}). Treat metrics as exploratory — prefer ≥ 30 trades across multiple market regimes.`
    );
  }
  if (trades.length === 0) {
    warnings.push('Strategy produced zero entries during this historical window.');
  }

  const metrics: BacktestSummaryMetrics = {
    startingBalanceUsd,
    endingBalanceUsd,
    grossProfitUsd,
    netProfitUsd,
    returnPct,
    buyAndHoldReturnPct,
    totalTrades: trades.length,
    winningTrades: winning.length,
    losingTrades: losing.length,
    winRatePct,
    profitFactor,
    maxDrawdownPct,
    maxDrawdownUsd,
    avgWinUsd,
    avgLossUsd,
    expectancyUsd,
    sharpeRatio,
    sortinoRatio,
    recoveryFactor,
    avgDurationBars,
    avgHoldingHours,
    exposurePct: safeCandles.length > 0 ? (barsInMarket / safeCandles.length) * 100 : 0,
    totalFeesUsd,
    totalSlippageUsd,
    totalSpreadUsd,
    totalFundingUsd,
    totalCostsUsd,
    isNetProfitable,
    riskScore,
    regimeBreakdown,
    smallSampleWarning,
    warnings,
  };

  return {
    id: params.id ?? `bt_${crypto.randomUUID().slice(0, 10)}`,
    strategyId,
    strategyName: params.strategyName ?? config.name,
    symbol: config.symbol,
    interval: config.timeframe,
    source,
    ranAt: new Date().toISOString(),
    candleCount: safeCandles.length,
    firstCandleTime: safeCandles[0]?.openTime ?? 0,
    lastCandleTime: safeCandles[safeCandles.length - 1]?.closeTime ?? 0,
    metrics,
    equityCurve,
    trades,
    validation,
    configSnapshot: config,
  };
}
