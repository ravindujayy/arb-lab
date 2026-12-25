import type { ScalpTradeRecord } from '../../../src/scalpTypes.ts';
import type { ScalpStyle } from '../../../src/scalpTypes.ts';
import type { MarketRegime } from '../../../src/aiTypes.ts';

export type ScalpProfitabilityStatus = 'positive_evidence' | 'negative_evidence' | 'inconclusive' | 'insufficient_sample';

export interface ScalpProfitabilityGroup {
  key: string;
  trades: number;
  wins: number;
  losses: number;
  winRatePct: number;
  winRateCi95LowPct: number;
  winRateCi95HighPct: number;
  expectancyUsd: number;
  expectancyCi95LowUsd: number | null;
  expectancyCi95HighUsd: number | null;
  profitFactor: number | null;
  netPnlUsd: number;
  maxDrawdownUsd: number;
  avgFeesUsd: number;
  avgSpreadUsd: number;
  avgSlippageUsd: number;
  avgFundingUsd: number;
  avgAdverseSelectionUsd: number;
  estimatedFundingTrades: number;
  missingFundingSourceTrades: number;
  status: ScalpProfitabilityStatus;
}

export interface ScalpProfitabilityReport {
  label: 'simulated_paper_records';
  sourceRecordLimit: number;
  minTradesForEvidence: number;
  totalTrades: number;
  styles: Array<ScalpProfitabilityGroup & { style: ScalpStyle }>;
  regimes: Array<ScalpProfitabilityGroup & { regime: MarketRegime }>;
  note: string;
}

const finite = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value);

function wilsonInterval(wins: number, n: number): [number, number] {
  if (n <= 0) return [0, 0];
  const z = 1.96;
  const p = wins / n;
  const z2 = z * z;
  const denom = 1 + z2 / n;
  const center = (p + z2 / (2 * n)) / denom;
  const margin = z * Math.sqrt((p * (1 - p) / n) + z2 / (4 * n * n)) / denom;
  return [Math.max(0, center - margin) * 100, Math.min(1, center + margin) * 100];
}

function summarize(key: string, records: ScalpTradeRecord[], minTrades: number): ScalpProfitabilityGroup {
  const chronological = [...records].sort((a, b) => a.exitTime - b.exitTime || a.entryTime - b.entryTime);
  const pnl = chronological.map(t => finite(t.netPnlUsd) ? t.netPnlUsd : 0);
  const wins = pnl.filter(x => x > 0).length;
  const losses = pnl.filter(x => x < 0).length;
  const netPnlUsd = pnl.reduce((a, b) => a + b, 0);
  const expectancyUsd = pnl.length ? netPnlUsd / pnl.length : 0;
  const variance = pnl.length > 1
    ? pnl.reduce((sum, value) => sum + (value - expectancyUsd) ** 2, 0) / (pnl.length - 1)
    : 0;
  const standardError = pnl.length > 1 ? Math.sqrt(variance / pnl.length) : 0;
  const ci = wilsonInterval(wins, pnl.length);
  let equity = 0;
  let peak = 0;
  let maxDrawdownUsd = 0;
  for (const value of pnl) {
    equity += value;
    peak = Math.max(peak, equity);
    maxDrawdownUsd = Math.max(maxDrawdownUsd, peak - equity);
  }
  const grossWins = pnl.filter(x => x > 0).reduce((a, b) => a + b, 0);
  const grossLosses = Math.abs(pnl.filter(x => x < 0).reduce((a, b) => a + b, 0));
  const avg = (pick: (t: ScalpTradeRecord) => unknown) =>
    records.length ? records.reduce((sum, t) => sum + (finite(pick(t)) ? pick(t) as number : 0), 0) / records.length : 0;
  const estimatedFundingTrades = records.filter(t => t.fundingSource === 'estimated_fallback').length;
  const missingFundingSourceTrades = records.filter(t => !t.fundingSource).length;
  const lower = pnl.length > 1 ? expectancyUsd - 1.96 * standardError : null;
  const upper = pnl.length > 1 ? expectancyUsd + 1.96 * standardError : null;
  const status: ScalpProfitabilityStatus = records.length < minTrades
    ? 'insufficient_sample'
    : lower !== null && lower > 0
      ? 'positive_evidence'
      : upper !== null && upper < 0
        ? 'negative_evidence'
        : 'inconclusive';

  return {
    key, trades: records.length, wins, losses,
    winRatePct: records.length ? wins / records.length * 100 : 0,
    winRateCi95LowPct: ci[0], winRateCi95HighPct: ci[1],
    expectancyUsd, expectancyCi95LowUsd: lower, expectancyCi95HighUsd: upper,
    profitFactor: grossLosses > 0 ? grossWins / grossLosses : grossWins > 0 ? null : 0,
    netPnlUsd, maxDrawdownUsd,
    avgFeesUsd: avg(t => t.feesUsd),
    avgSpreadUsd: avg(t => t.spreadUsd),
    avgSlippageUsd: avg(t => t.slippageUsd),
    avgFundingUsd: avg(t => t.fundingUsd),
    avgAdverseSelectionUsd: avg(t => t.adverseSelectionUsd),
    estimatedFundingTrades, missingFundingSourceTrades, status,
  };
}

export function buildScalpProfitabilityReport(
  trades: ScalpTradeRecord[],
  minTradesForEvidence = 30,
): ScalpProfitabilityReport {
  const valid = trades.filter(t =>
    typeof t.style === 'string' && typeof t.entryRegime === 'string' &&
    finite(t.exitTime) && finite(t.entryTime) && finite(t.netPnlUsd)
  );
  const styles = new Map<ScalpStyle, ScalpTradeRecord[]>();
  const regimes = new Map<MarketRegime, ScalpTradeRecord[]>();
  for (const trade of valid) {
    const styleRows = styles.get(trade.style) ?? [];
    styleRows.push(trade);
    styles.set(trade.style, styleRows);
    const regimeRows = regimes.get(trade.entryRegime) ?? [];
    regimeRows.push(trade);
    regimes.set(trade.entryRegime, regimeRows);
  }
  return {
    label: 'simulated_paper_records',
    sourceRecordLimit: 500,
    minTradesForEvidence,
    totalTrades: valid.length,
    styles: [...styles.entries()].map(([style, rows]) => ({ ...summarize(style, rows, minTradesForEvidence), style }))
      .sort((a, b) => b.trades - a.trades || a.style.localeCompare(b.style)),
    regimes: [...regimes.entries()].map(([regime, rows]) => ({ ...summarize(regime, rows, minTradesForEvidence), regime }))
      .sort((a, b) => b.trades - a.trades || a.regime.localeCompare(b.regime)),
    note: 'Simulated PAPER records only, limited to the latest 500 stored trades. 95% expectancy intervals use a normal approximation; win-rate intervals use Wilson score. Positive/negative evidence requires the entire expectancy interval to be above/below zero and at least the minimum sample. Funding may be estimated, not exchange-settled. Results are descriptive, not proof of future profitability.',
  };
}
