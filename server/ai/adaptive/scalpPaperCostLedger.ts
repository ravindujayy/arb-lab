import type { ScalpTradeRecord } from '../../../src/scalpTypes.ts';

export interface ScalpPaperCostLedgerGroup {
  executionModel: string;
  trades: number;
  notionalUsd: number;
  grossPnlUsd: number;
  feesUsd: number;
  recordedSpreadUsd: number;
  recordedSlippageUsd: number;
  estimatedFundingUsd: number;
  adverseSelectionUsd: number;
  derivedExitImpactUsd: number;
  netPnlUsd: number;
  reconstructedNetPnlUsd: number;
  reconciledTrades: number;
  unreconciledTrades: number;
}

export interface ScalpPaperCostLedgerReport extends ScalpPaperCostLedgerGroup {
  label: 'simulated_paper_records';
  fundingNote: string;
  sourceRecordLimit: number;
  missingRequiredFields: number;
  invalidNumericFields: number;
  missingFundingSource: number;
  fundingSourceCounts: Record<string, number>;
  groups: ScalpPaperCostLedgerGroup[];
}

const finite = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value);

const emptyGroup = (executionModel: string): ScalpPaperCostLedgerGroup => ({
  executionModel, trades: 0, notionalUsd: 0, grossPnlUsd: 0, feesUsd: 0,
  recordedSpreadUsd: 0, recordedSlippageUsd: 0, estimatedFundingUsd: 0,
  adverseSelectionUsd: 0, derivedExitImpactUsd: 0, netPnlUsd: 0,
  reconstructedNetPnlUsd: 0, reconciledTrades: 0, unreconciledTrades: 0,
});

function add(target: ScalpPaperCostLedgerGroup, trade: ScalpTradeRecord): void {
  target.trades += 1;
  target.notionalUsd += finite(trade.notionalUsd) ? trade.notionalUsd : 0;
  target.grossPnlUsd += finite(trade.grossPnlUsd) ? trade.grossPnlUsd : 0;
  target.feesUsd += finite(trade.feesUsd) ? trade.feesUsd : 0;
  target.recordedSpreadUsd += finite(trade.spreadUsd) ? trade.spreadUsd : 0;
  target.recordedSlippageUsd += finite(trade.slippageUsd) ? trade.slippageUsd : 0;
  target.estimatedFundingUsd += finite(trade.fundingUsd) ? trade.fundingUsd : 0;
  target.adverseSelectionUsd += finite(trade.adverseSelectionUsd) ? trade.adverseSelectionUsd : 0;
  target.netPnlUsd += finite(trade.netPnlUsd) ? trade.netPnlUsd : 0;

  const canReconcile =
    finite(trade.grossPnlUsd) && finite(trade.netPnlUsd) &&
    finite(trade.feesUsd) && finite(trade.fundingUsd) &&
    finite(trade.quantity) && trade.quantity >= 0 &&
    finite(trade.exitRawPrice) && finite(trade.exitPrice) &&
    (trade.side === 'LONG' || trade.side === 'SHORT');
  if (!canReconcile) {
    target.unreconciledTrades += 1;
    return;
  }

  // Entry impact is already embedded in entryPrice and therefore in grossPnlUsd.
  // Only the exit-price adjustment is added here; subtracting the full recorded
  // spread/slippage fields would double-count the entry impact.
  const exitImpact = trade.side === 'LONG'
    ? (trade.exitRawPrice! - trade.exitPrice!) * trade.quantity
    : (trade.exitPrice! - trade.exitRawPrice!) * trade.quantity;
  const reconstructed = trade.grossPnlUsd! - exitImpact - trade.feesUsd! -
    trade.fundingUsd! - (finite(trade.adverseSelectionUsd) ? trade.adverseSelectionUsd : 0);
  target.derivedExitImpactUsd += exitImpact;
  target.reconstructedNetPnlUsd += reconstructed;
  const tolerance = Math.max(0.01, Math.abs(trade.notionalUsd || 0) * 1e-8);
  if (Math.abs(reconstructed - trade.netPnlUsd!) <= tolerance) target.reconciledTrades += 1;
  else target.unreconciledTrades += 1;
}

export function buildScalpPaperCostLedger(trades: ScalpTradeRecord[]): ScalpPaperCostLedgerReport {
  const groups = new Map<string, ScalpPaperCostLedgerGroup>();
  const total = emptyGroup('all');
  let missingRequiredFields = 0;
  let invalidNumericFields = 0;
  let missingFundingSource = 0;
  const fundingSourceCounts: Record<string, number> = {};

  const requiredNumeric = ['notionalUsd', 'grossPnlUsd', 'feesUsd', 'fundingUsd', 'netPnlUsd', 'quantity', 'exitRawPrice', 'exitPrice'] as const;
  for (const trade of trades) {
    const model = typeof trade.executionModel === 'string' && trade.executionModel
      ? trade.executionModel : 'unknown';
    if (!groups.has(model)) groups.set(model, emptyGroup(model));
    const missing = requiredNumeric.some((key) => trade[key] === undefined || trade[key] === null);
    const invalid = requiredNumeric.some((key) => trade[key] !== undefined && trade[key] !== null && !finite(trade[key]));
    if (missing) missingRequiredFields += 1;
    if (invalid) invalidNumericFields += 1;
    const source = trade.fundingSource || 'missing';
    fundingSourceCounts[source] = (fundingSourceCounts[source] || 0) + 1;
    if (!trade.fundingSource) missingFundingSource += 1;
    add(groups.get(model)!, trade);
    add(total, trade);
  }

  return {
    ...total,
    label: 'simulated_paper_records',
    fundingNote: 'Funding values are simulated estimates unless explicitly marked historical; they are not exchange settlement records.',
    sourceRecordLimit: 500,
    missingRequiredFields,
    invalidNumericFields,
    missingFundingSource,
    fundingSourceCounts,
    groups: [...groups.values()].sort((a, b) => a.executionModel.localeCompare(b.executionModel)),
  };
}
