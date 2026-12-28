/**
 * Read-only evidence extraction from the existing FrameworkPaperStore snapshot.
 *
 * This is a ledger-quality report, not a strategy attestation: the current
 * ledger does not persist strategy IDs/versions, daily equity snapshots,
 * spread/slippage/funding, or exchange fill records. Those gaps are explicit
 * and always keep this report ineligible for strategy promotion.
 */
export interface PaperLedgerTrade {
  id: string;
  source: string;
  symbol: string;
  side: 'BUY' | 'SELL';
  quantity: number;
  price: number;
  notionalUsd: number;
  feeUsd: number;
  realizedPnlUsd: number;
  reason: string;
  timestamp: string;
}

export interface FrameworkPaperLedgerSnapshot {
  startingCashUsd: number;
  cashUsd: number;
  equityUsd: number;
  realizedPnlUsd: number;
  unrealizedPnlUsd: number;
  halted: boolean;
  openPositions: Array<{ source: string; symbol: string; quantity: number; currentPrice: number }>;
  trades: PaperLedgerTrade[];
  updatedAt: string;
  execution: string;
}

export interface PaperSourceEvidence {
  source: string;
  closedTrades: number;
  unmatchedBuys: number;
  unmatchedSells: number;
  grossProfitUsd: number;
  grossLossUsd: number;
  netRealizedPnlUsd: number;
  profitFactor: number | null;
  netReturnFraction: number | null;
  maxRealizedDrawdownFraction: number | null;
  sampleDays: number;
  feesRecordedUsd: number;
  feesComplete: boolean;
  slippageRecorded: false;
  fundingRecorded: false;
  exchangeFillsVerified: false;
  strategyIdentityVerified: false;
  sharpeRatio: null;
  eligibleForHumanReview: false;
  rejectionReasons: string[];
}

export interface PaperValidationReport {
  mode: 'PAPER_LEDGER_EVIDENCE_ONLY';
  generatedAt: string;
  executionAllowed: false;
  sourceCount: number;
  totalClosedTrades: number;
  historyRetentionLimitReached: boolean;
  openPositionCount: number;
  ledgerEquityUsd: number;
  sources: PaperSourceEvidence[];
  limitations: string[];
}

function finite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function validTrade(trade: PaperLedgerTrade): boolean {
  return Boolean(trade.id && trade.source && trade.symbol &&
    (trade.side === 'BUY' || trade.side === 'SELL') &&
    finite(trade.quantity) && trade.quantity > 0 &&
    finite(trade.price) && trade.price > 0 &&
    finite(trade.notionalUsd) && trade.notionalUsd > 0 &&
    finite(trade.feeUsd) && trade.feeUsd >= 0 &&
    finite(trade.realizedPnlUsd) &&
    Number.isFinite(Date.parse(trade.timestamp)));
}

function calendarDays(first: number, last: number): number {
  const day = 86_400_000;
  return Math.floor(last / day) - Math.floor(first / day) + 1;
}

export function collectFrameworkPaperEvidence(
  snapshot: FrameworkPaperLedgerSnapshot,
  generatedAt = new Date().toISOString(),
): PaperValidationReport {
  if (!snapshot || !finite(snapshot.startingCashUsd) || snapshot.startingCashUsd <= 0 ||
      !finite(snapshot.equityUsd) || !Array.isArray(snapshot.trades) ||
      !Array.isArray(snapshot.openPositions)) {
    throw new Error('Invalid framework paper ledger snapshot.');
  }

  const groups = new Map<string, PaperLedgerTrade[]>();
  for (const trade of snapshot.trades) {
    if (!validTrade(trade)) continue;
    const rows = groups.get(trade.source) ?? [];
    rows.push(trade);
    groups.set(trade.source, rows);
  }

  const sources: PaperSourceEvidence[] = [];
  for (const [source, rows] of groups) {
    const ordered = [...rows].sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
    const openBuys = new Map<string, PaperLedgerTrade[]>();
    const closed: Array<{ pnl: number; timestamp: number }> = [];
    let unmatchedSells = 0;
    let feesRecordedUsd = 0;
    let feesComplete = true;

    for (const trade of ordered) {
      feesRecordedUsd += trade.feeUsd;
      if (!finite(trade.feeUsd) || trade.feeUsd < 0) feesComplete = false;
      const key = trade.symbol;
      if (trade.side === 'BUY') {
        const queue = openBuys.get(key) ?? [];
        queue.push(trade);
        openBuys.set(key, queue);
        continue;
      }
      const queue = openBuys.get(key) ?? [];
      const entry = queue.shift();
      if (!entry) {
        unmatchedSells += 1;
        continue;
      }
      if (queue.length === 0) openBuys.delete(key);
      // The store's SELL realizedPnlUsd already includes both entry and exit fees.
      closed.push({ pnl: trade.realizedPnlUsd, timestamp: Date.parse(trade.timestamp) });
    }

    const unmatchedBuys = [...openBuys.values()].reduce((sum, queue) => sum + queue.length, 0);
    const wins = closed.filter((trade) => trade.pnl > 0);
    const losses = closed.filter((trade) => trade.pnl < 0);
    const grossProfitUsd = wins.reduce((sum, trade) => sum + trade.pnl, 0);
    const grossLossUsd = Math.abs(losses.reduce((sum, trade) => sum + trade.pnl, 0));
    const netRealizedPnlUsd = closed.reduce((sum, trade) => sum + trade.pnl, 0);

    let peak = snapshot.startingCashUsd;
    let balance = snapshot.startingCashUsd;
    let maxDrawdownUsd = 0;
    for (const trade of closed) {
      balance += trade.pnl;
      peak = Math.max(peak, balance);
      maxDrawdownUsd = Math.max(maxDrawdownUsd, peak - balance);
    }

    const first = closed.length ? Math.min(...closed.map((trade) => trade.timestamp)) : null;
    const last = closed.length ? Math.max(...closed.map((trade) => trade.timestamp)) : null;
    const sampleDays = first === null || last === null ? 0 : calendarDays(first, last);
    const reasons = [
      'The paper ledger does not persist strategy ID/version, so trades cannot be attributed to an exact candidate.',
      'Ticker-price simulation is not an exchange fill record; spread, slippage and market impact are not evidenced.',
      'Funding/borrow costs and adverse-cost stress are not recorded in this ledger.',
      'No daily equity snapshots exist, so a defensible daily Sharpe ratio cannot be calculated.',
      'Out-of-sample, walk-forward, no-lookahead and completed-candle attestations are not present in the ledger.',
    ];
    if (unmatchedBuys || unmatchedSells) reasons.push('The retained trade history contains unmatched entry/exit records.');
    if (snapshot.trades.length >= 2_000) reasons.push('Trade history reached the 2,000-record retention cap; older history may be truncated.');

    sources.push({
      source,
      closedTrades: closed.length,
      unmatchedBuys,
      unmatchedSells,
      grossProfitUsd,
      grossLossUsd,
      netRealizedPnlUsd,
      profitFactor: grossLossUsd > 0 ? grossProfitUsd / grossLossUsd : (grossProfitUsd > 0 ? null : 0),
      netReturnFraction: netRealizedPnlUsd / snapshot.startingCashUsd,
      maxRealizedDrawdownFraction: maxDrawdownUsd / snapshot.startingCashUsd,
      sampleDays,
      feesRecordedUsd,
      feesComplete,
      slippageRecorded: false,
      fundingRecorded: false,
      exchangeFillsVerified: false,
      strategyIdentityVerified: false,
      sharpeRatio: null,
      eligibleForHumanReview: false,
      rejectionReasons: reasons,
    });
  }

  return {
    mode: 'PAPER_LEDGER_EVIDENCE_ONLY',
    generatedAt,
    executionAllowed: false,
    sourceCount: sources.length,
    totalClosedTrades: sources.reduce((sum, source) => sum + source.closedTrades, 0),
    historyRetentionLimitReached: snapshot.trades.length >= 2_000,
    openPositionCount: snapshot.openPositions.length,
    ledgerEquityUsd: snapshot.equityUsd,
    sources,
    limitations: [
      'This collector is read-only and does not change the paper ledger or create orders.',
      'Only matched, closed BUY/SELL round trips count as completed trades; open positions are excluded.',
      'SELL realized PnL is used because the existing store records it net of entry and exit fees.',
      'This report is diagnostic evidence only and cannot satisfy the strategy promotion gate.',
    ],
  };
}
