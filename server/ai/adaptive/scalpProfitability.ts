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
  expectancyCiMethod: 'circular_moving_block_bootstrap' | 'unavailable';
  expectancyBootstrapIterations: number;
  expectancyBootstrapBlockLength: number;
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

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1));
  return sorted[index];
}

function stableSeed(key: string, pnl: number[]): number {
  let hash = 2166136261;
  const input = key + '|' + pnl.map(x => x.toPrecision(12)).join(',');
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0 || 1;
}

function blockBootstrapInterval(key: string, pnl: number[], iterations = 1000): {
  low: number | null; high: number | null; blockLength: number;
} {
  const n = pnl.length;
  const blockLength = n > 1 ? Math.max(1, Math.ceil(Math.cbrt(n))) : 0;
  if (n < 2) return { low: null, high: null, blockLength };
  let seed = stableSeed(key, pnl);
  const random = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 0x100000000;
  };
  const means = new Array<number>(iterations);
  for (let iteration = 0; iteration < iterations; iteration++) {
    let sum = 0;
    let sampled = 0;
    while (sampled < n) {
      const start = Math.floor(random() * n);
      for (let offset = 0; offset < blockLength && sampled < n; offset++) {
        sum += pnl[(start + offset) % n];
        sampled++;
      }
    }
    means[iteration] = sum / n;
  }
  means.sort((a, b) => a - b);
  return { low: percentile(means, 0.025), high: percentile(means, 0.975), blockLength };
}

function summarize(key: string, records: ScalpTradeRecord[], minTrades: number): ScalpProfitabilityGroup {
  const chronological = [...records].sort((a, b) => a.exitTime - b.exitTime || a.entryTime - b.entryTime);
  const pnl = chronological.map(t => finite(t.netPnlUsd) ? t.netPnlUsd : 0);
  const wins = pnl.filter(x => x > 0).length;
  const losses = pnl.filter(x => x < 0).length;
  const netPnlUsd = pnl.reduce((a, b) => a + b, 0);
  const expectancyUsd = pnl.length ? netPnlUsd / pnl.length : 0;
  const expectancyCi = blockBootstrapInterval(key, pnl);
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
  const lower = expectancyCi.low;
  const upper = expectancyCi.high;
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
    expectancyCiMethod: pnl.length > 1 ? 'circular_moving_block_bootstrap' : 'unavailable',
    expectancyBootstrapIterations: pnl.length > 1 ? 1000 : 0,
    expectancyBootstrapBlockLength: expectancyCi.blockLength,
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
    note: 'Simulated PAPER records only, limited to the latest 500 stored trades. 95% expectancy intervals use a deterministic 1,000-replicate circular moving-block bootstrap (block length ceil(cuberoot(n))) to partially account for serial dependence; win-rate intervals use Wilson score. Positive/negative evidence requires the entire expectancy interval to be above/below zero and at least the minimum sample. Funding may be estimated, not exchange-settled. Results are descriptive, not proof of future profitability.',
  };
}
