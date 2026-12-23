import type {
  OpportunityHistoryEntry,
  PaperConfig,
  PaperTrade,
  QuoteRow,
  ScanSample,
  TerminalOpportunityStatus,
} from '../types.ts';

export const AUTO_SIM_MAX_QUOTE_AGE_MS = 30_000;
export const DEFAULT_MIN_AUTO_NET_PROFIT_USDC = 0.1;

export function makeOpportunityKey(
  blockNumber: number,
  sizeWeth: number,
  tierA: number,
  tierB: number,
  routeTag?: string
): string {
  return routeTag
    ? `${blockNumber}:${sizeWeth}:${routeTag}`
    : `${blockNumber}:${sizeWeth}:${tierA}:${tierB}`;
}

export function hasCompleteCostData(row: QuoteRow): boolean {
  return (
    row.blockNumber > 0 &&
    row.gasCostWeth !== null &&
    row.gasCostUsdc !== null &&
    row.flashLoanFeeWeth !== null &&
    row.flashLoanFeeUsdc !== null &&
    row.totalEstimatedCostsUsdc !== null &&
    row.netWeth !== null &&
    row.netUsdc !== null
  );
}

export function isRowQuoteFresh(row: QuoteRow, nowMs: number = Date.now()): boolean {
  if (row.quoteAgeMs > AUTO_SIM_MAX_QUOTE_AGE_MS) return false;
  if (nowMs - row.timestamp > AUTO_SIM_MAX_QUOTE_AGE_MS) return false;
  return true;
}

export interface ScanProfitabilitySummary {
  terminalStatus: TerminalOpportunityStatus;
  headlineNote: string;
  bestRoute: QuoteRow | null;
  bestGrossUsdc: number | null;
  bestNetUsdc: number | null;
  worstNetUsdc: number | null;
  avgNetUsdc: number | null;
  profitableCount: number;
  unprofitableCount: number;
  insufficientCount: number;
  rpcErrorCount: number;
  totalEvaluated: number;
  isStale: boolean;
}

export function evaluateScanProfitability(
  rows: QuoteRow[],
  options: {
    hasRpcError: boolean;
    lastSuccessAt: number | null;
    nowMs?: number;
  }
): ScanProfitabilitySummary {
  const nowMs = options.nowMs ?? Date.now();
  const totalEvaluated = rows.length;
  const isStale =
    options.lastSuccessAt !== null && nowMs - options.lastSuccessAt > AUTO_SIM_MAX_QUOTE_AGE_MS;

  const rpcErrorCount = rows.filter((r) => r.status === 'RPC ERROR').length;

  let profitableCount = 0;
  let unprofitableCount = 0;
  let insufficientCount = 0;
  const validRows: QuoteRow[] = [];

  for (const r of rows) {
    if (
      r.status === 'RPC ERROR' ||
      r.status === 'INSUFFICIENT DATA' ||
      r.netUsdc === null ||
      !Number.isFinite(r.netUsdc)
    ) {
      insufficientCount += 1;
      continue;
    }

    if (r.status === 'PROFITABLE (ESTIMATED)') {
      if (hasCompleteCostData(r) && !isStale && isRowQuoteFresh(r, nowMs)) {
        profitableCount += 1;
        validRows.push(r);
      } else {
        insufficientCount += 1;
      }
      continue;
    }

    if (r.status === 'NOT PROFITABLE') {
      unprofitableCount += 1;
      validRows.push(r);
      continue;
    }

    insufficientCount += 1;
  }

  let bestRoute: QuoteRow | null = null;
  let worstNetUsdc: number | null = null;
  let netSum = 0;

  for (const r of validRows) {
    const net = r.netUsdc!;
    netSum += net;
    if (!bestRoute || net > (bestRoute.netUsdc ?? -Infinity)) {
      bestRoute = r;
    }
    if (worstNetUsdc === null || net < worstNetUsdc) {
      worstNetUsdc = net;
    }
  }

  const bestGrossUsdc = bestRoute ? bestRoute.grossUsdc : null;
  const bestNetUsdc = bestRoute ? bestRoute.netUsdc : null;
  const avgNetUsdc = validRows.length > 0 ? netSum / validRows.length : null;

  let terminalStatus: TerminalOpportunityStatus;
  let headlineNote: string;

  if (options.hasRpcError || (totalEvaluated > 0 && rpcErrorCount === totalEvaluated)) {
    terminalStatus = 'RPC ERROR';
    headlineNote =
      'RPC request failed — no qualifying trade can be evaluated or simulated until live Arbitrum One data resumes.';
  } else if (totalEvaluated === 0) {
    terminalStatus = 'WAITING FOR OPPORTUNITY';
    headlineNote =
      'Waiting for first verified Arbitrum One quote scan. No qualifying arbitrage opportunity is currently available.';
  } else if (isStale) {
    terminalStatus = 'INSUFFICIENT DATA';
    headlineNote =
      'Latest quote snapshot is stale (> 30s old). Stale quotes are never treated as profitable or auto-simulated.';
  } else if (profitableCount > 0 && bestRoute) {
    terminalStatus = 'PROFITABLE OPPORTUNITY DETECTED';
    headlineNote = `${profitableCount} route${profitableCount === 1 ? '' : 's'} currently show positive estimated net profit after fees, gas, and slippage (best: ${bestRoute.sizeWeth} WETH ${bestRoute.directionLabel}). Re-quote confirmation required before any paper trade.`;
  } else if (validRows.length === 0) {
    terminalStatus = 'INSUFFICIENT DATA';
    headlineNote =
      'No route returned complete cost data (gas, flash-loan fee, and QuoterV2 outputs). No qualifying trade is currently available.';
  } else {
    terminalStatus = 'NOT PROFITABLE';
    headlineNote =
      'No qualifying arbitrage opportunity is currently available. Every evaluated route has negative or sub-threshold estimated net profit after swap fees, flash-loan fee, gas, and slippage.';
  }

  return {
    terminalStatus,
    headlineNote,
    bestRoute,
    bestGrossUsdc,
    bestNetUsdc,
    worstNetUsdc,
    avgNetUsdc,
    profitableCount,
    unprofitableCount,
    insufficientCount,
    rpcErrorCount,
    totalEvaluated,
    isStale,
  };
}

export function shouldAutoSimulateRow(
  row: QuoteRow,
  config: Pick<PaperConfig, 'autoPaperEnabled' | 'paused' | 'minAutoNetProfitUsdc'>,
  seenKeys: ReadonlySet<string> | readonly string[],
  nowMs: number = Date.now()
): { allow: boolean; reason: string; key: string } {
  const routeTag =
    row.sellPoolLabel && row.buyPoolLabel
      ? `${row.sellPoolLabel}->${row.buyPoolLabel}`
      : undefined;
  const key = makeOpportunityKey(row.blockNumber, row.sizeWeth, row.tierA, row.tierB, routeTag);

  if (!config.autoPaperEnabled) {
    return { allow: false, reason: 'Auto paper trading is disabled.', key };
  }
  if (config.paused) {
    return { allow: false, reason: 'Paper trading is paused.', key };
  }
  if (row.status === 'RPC ERROR') {
    return { allow: false, reason: 'RPC error row cannot be simulated.', key };
  }
  if (row.status !== 'PROFITABLE (ESTIMATED)') {
    return { allow: false, reason: 'Route is not estimated profitable.', key };
  }
  if (row.blockNumber <= 0) {
    return { allow: false, reason: 'Missing valid Arbitrum block number.', key };
  }
  if (row.gasCostWeth === null || row.gasCostUsdc === null) {
    return { allow: false, reason: 'Missing gas cost estimate.', key };
  }
  if (row.flashLoanFeeWeth === null || row.flashLoanFeeUsdc === null) {
    return { allow: false, reason: 'Missing Balancer flash-loan fee estimate.', key };
  }
  if (row.totalEstimatedCostsUsdc === null) {
    return { allow: false, reason: 'Missing total estimated cost breakdown.', key };
  }
  if (row.netWeth === null || row.netUsdc === null || !Number.isFinite(row.netUsdc)) {
    return { allow: false, reason: 'Missing estimated net profit.', key };
  }
  if (!isRowQuoteFresh(row, nowMs)) {
    return { allow: false, reason: 'Quote data is stale (> 30s old).', key };
  }
  const minThreshold = Number.isFinite(config.minAutoNetProfitUsdc)
    ? Math.max(0, config.minAutoNetProfitUsdc)
    : DEFAULT_MIN_AUTO_NET_PROFIT_USDC;
  if (row.netUsdc < minThreshold) {
    return {
      allow: false,
      reason: `Estimated net ($${row.netUsdc.toFixed(2)}) is below minimum threshold ($${minThreshold.toFixed(2)}).`,
      key,
    };
  }

  const alreadySeen = Array.isArray(seenKeys)
    ? seenKeys.includes(key)
    : (seenKeys as ReadonlySet<string>).has(key);
  if (alreadySeen) {
    return { allow: false, reason: 'Duplicate opportunity for this block and route.', key };
  }

  return {
    allow: true,
    reason: 'Qualified for automatic paper trade simulation.',
    key,
  };
}

export function extractOpportunityHistoryEntries(
  sample: ScanSample,
  existingKeys?: ReadonlySet<string>
): OpportunityHistoryEntry[] {
  const profitable = sample.rows.filter((r) => r.status === 'PROFITABLE (ESTIMATED)');
  const candidates: QuoteRow[] = [...profitable];

  // Record the best evaluated route per scan even when no profitable opportunities exist
  // so the Opportunity History table captures real live scanner observations honestly.
  if (candidates.length === 0 && sample.rows.length > 0) {
    const valid = sample.rows.filter(
      (r) => r.status !== 'RPC ERROR' && r.netUsdc !== null && Number.isFinite(r.netUsdc)
    );
    const pool = valid.length > 0 ? valid : sample.rows;
    const best = pool.reduce((acc, r) => {
      if (acc.netUsdc === null) return r;
      if (r.netUsdc === null) return acc;
      return r.netUsdc > acc.netUsdc ? r : acc;
    }, pool[0]);
    if (best) candidates.push(best);
  }

  const entries: OpportunityHistoryEntry[] = [];
  const seenInBatch = new Set<string>();

  for (const r of candidates) {
    const routeTag =
      r.sellPoolLabel && r.buyPoolLabel
        ? `${r.sellPoolLabel}->${r.buyPoolLabel}`
        : undefined;
    const oppKey = makeOpportunityKey(r.blockNumber, r.sizeWeth, r.tierA, r.tierB, routeTag);
    if (seenInBatch.has(oppKey)) continue;
    if (existingKeys && existingKeys.has(oppKey)) continue;
    seenInBatch.add(oppKey);

    entries.push({
      id: `${sample.timestamp}-${oppKey}`,
      opportunityKey: oppKey,
      timestamp: r.timestamp,
      blockNumber: r.blockNumber,
      directionLabel: r.directionLabel,
      buyPoolFee: r.buyPoolFee,
      sellPoolFee: r.sellPoolFee,
      buyDex: r.buyDex,
      sellDex: r.sellDex,
      sizeWeth: r.sizeWeth,
      grossUsdc: r.grossUsdc,
      totalEstimatedCostsUsdc: r.totalEstimatedCostsUsdc,
      netUsdc: r.netUsdc,
      status: r.status,
    });
  }

  return entries;
}

export interface PaperPerformanceMetrics {
  currentBalanceWeth: number;
  realisedTotalWeth: number;
  realisedTotalUsdc: number | null;
  dailyLossWeth: number;
  consecutiveFailures: number;
  totalTrades: number;
  wins: number;
  losses: number;
  winRatePct: number | null;
  maxDrawdownWeth: number;
  maxDrawdownUsdc: number | null;
  maxDrawdownPct: number;
  avgEstimatedWeth: number | null;
  avgRealisedWeth: number | null;
  avgRealisedUsdc: number | null;
  bestTradeWeth: number | null;
  bestTradeUsdc: number | null;
  worstTradeWeth: number | null;
  worstTradeUsdc: number | null;
}

export function computePaperPerformance(
  tradesNewestFirst: PaperTrade[],
  startingBalanceWeth: number,
  refEthPriceUsdc: number | null
): PaperPerformanceMetrics {
  const ordered = [...tradesNewestFirst].reverse();
  const totalTrades = ordered.length;
  const wins = ordered.filter((t) => t.status === 'SUCCESS').length;
  const losses = totalTrades - wins;
  const winRatePct = totalTrades > 0 ? (wins / totalTrades) * 100 : null;
  const realisedTotalWeth = ordered.reduce((sum, t) => sum + t.realisedNetWeth, 0);

  const hasAnyUsdc = ordered.some((t) => t.realisedNetUsdc !== null);
  const realisedTotalUsdc =
    totalTrades === 0
      ? 0
      : hasAnyUsdc
        ? ordered.reduce(
            (sum, t) =>
              sum +
              (t.realisedNetUsdc ??
                (refEthPriceUsdc !== null ? t.realisedNetWeth * refEthPriceUsdc : 0)),
            0
          )
        : refEthPriceUsdc !== null
          ? realisedTotalWeth * refEthPriceUsdc
          : null;

  const currentBalanceWeth =
    totalTrades > 0 ? ordered[ordered.length - 1].runningBalanceWeth : startingBalanceWeth;

  let peak = startingBalanceWeth;
  let maxDrawdownWeth = 0;
  for (const t of ordered) {
    if (t.runningBalanceWeth > peak) peak = t.runningBalanceWeth;
    const dd = peak - t.runningBalanceWeth;
    if (dd > maxDrawdownWeth) maxDrawdownWeth = dd;
  }
  const maxDrawdownPct =
    startingBalanceWeth > 0 ? (maxDrawdownWeth / startingBalanceWeth) * 100 : 0;

  const todayIso = new Date().toISOString().slice(0, 10);
  const dailyLossWeth = ordered
    .filter((t) => new Date(t.timestamp).toISOString().slice(0, 10) === todayIso)
    .reduce((sum, t) => sum + (t.realisedNetWeth < 0 ? Math.abs(t.realisedNetWeth) : 0), 0);

  let consecutiveFailures = 0;
  for (const t of tradesNewestFirst) {
    if (t.status === 'FAILED') consecutiveFailures += 1;
    else break;
  }

  let bestTradeWeth: number | null = null;
  let bestTradeUsdc: number | null = null;
  let worstTradeWeth: number | null = null;
  let worstTradeUsdc: number | null = null;

  for (const t of ordered) {
    const tUsdc =
      t.realisedNetUsdc ?? (refEthPriceUsdc !== null ? t.realisedNetWeth * refEthPriceUsdc : null);
    if (bestTradeWeth === null || t.realisedNetWeth > bestTradeWeth) {
      bestTradeWeth = t.realisedNetWeth;
      bestTradeUsdc = tUsdc;
    }
    if (worstTradeWeth === null || t.realisedNetWeth < worstTradeWeth) {
      worstTradeWeth = t.realisedNetWeth;
      worstTradeUsdc = tUsdc;
    }
  }

  const avgEstimatedWeth =
    totalTrades > 0
      ? ordered.reduce((sum, t) => sum + t.estimatedNetWeth, 0) / totalTrades
      : null;
  const avgRealisedWeth = totalTrades > 0 ? realisedTotalWeth / totalTrades : null;
  const avgRealisedUsdc =
    totalTrades > 0 && realisedTotalUsdc !== null ? realisedTotalUsdc / totalTrades : null;
  const maxDrawdownUsdc =
    refEthPriceUsdc !== null ? maxDrawdownWeth * refEthPriceUsdc : null;

  return {
    currentBalanceWeth,
    realisedTotalWeth,
    realisedTotalUsdc,
    dailyLossWeth,
    consecutiveFailures,
    totalTrades,
    wins,
    losses,
    winRatePct,
    maxDrawdownWeth,
    maxDrawdownUsdc,
    maxDrawdownPct,
    avgEstimatedWeth,
    avgRealisedWeth,
    avgRealisedUsdc,
    bestTradeWeth,
    bestTradeUsdc,
    worstTradeWeth,
    worstTradeUsdc,
  };
}
