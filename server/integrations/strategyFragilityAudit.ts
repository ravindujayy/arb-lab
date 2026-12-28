/**
 * Strategy fragility audit inspired by common bot failure modes:
 * cost erosion, lucky-trade dependence and single-regime overfitting.
 * Diagnostics only; never authorizes or routes orders.
 */
export interface FragilityTrade {
  id: string;
  closedAt: string;
  regime: string;
  grossPnlUsd: number;
  estimatedCostsUsd: number;
  netPnlUsd: number;
}
export interface FragilityPolicy {
  minTrades?: number;
  minRegimes?: number;
  minTradesPerRegime?: number;
  maxTopWinnerShare?: number;
  maxTopTenLoserShareOfGrossProfit?: number;
  minPositiveRegimes?: number;
}
export interface FragilityAudit {
  mode: 'STRATEGY_FRAGILITY_AUDIT_ONLY';
  executionAllowed: false;
  eligibleForHumanReview: false;
  tradeCount: number;
  regimeCount: number;
  grossPnlUsd: number;
  estimatedCostsUsd: number;
  netPnlUsd: number;
  costToGrossProfitRatio: number | null;
  largestWinnerShareOfGrossProfit: number | null;
  topTenLosersShareOfGrossProfit: number | null;
  positiveRegimeCount: number;
  regimes: Array<{ regime: string; trades: number; grossPnlUsd: number; costsUsd: number; netPnlUsd: number }>;
  rejectionReasons: string[];
  limitations: string[];
}
const DEFAULTS = { minTrades: 100, minRegimes: 3, minTradesPerRegime: 10, maxTopWinnerShare: 0.2, maxTopTenLoserShareOfGrossProfit: 1, minPositiveRegimes: 2 };
function finite(n: unknown): n is number { return typeof n === 'number' && Number.isFinite(n); }
export function auditStrategyFragility(trades: FragilityTrade[], policy: FragilityPolicy = {}): FragilityAudit {
  const rules = { ...DEFAULTS, ...policy };
  if (!Array.isArray(trades) || !Number.isInteger(rules.minTrades) || rules.minTrades < 1 ||
      !Number.isInteger(rules.minRegimes) || rules.minRegimes < 1 ||
      !Number.isInteger(rules.minTradesPerRegime) || rules.minTradesPerRegime < 1 ||
      !finite(rules.maxTopWinnerShare) || rules.maxTopWinnerShare <= 0 || rules.maxTopWinnerShare > 1 ||
      !finite(rules.maxTopTenLoserShareOfGrossProfit) || rules.maxTopTenLoserShareOfGrossProfit <= 0 ||
      !Number.isInteger(rules.minPositiveRegimes) || rules.minPositiveRegimes < 1) {
    throw new Error('Invalid fragility audit input or policy.');
  }
  const ids = new Set<string>();
  for (const t of trades) {
    if (!t || typeof t.id !== 'string' || !t.id.trim() || ids.has(t.id) ||
        typeof t.regime !== 'string' || !t.regime.trim() ||
        typeof t.closedAt !== 'string' || !t.closedAt.endsWith('Z') || !Number.isFinite(Date.parse(t.closedAt)) ||
        !finite(t.grossPnlUsd) || !finite(t.estimatedCostsUsd) || t.estimatedCostsUsd < 0 ||
        !finite(t.netPnlUsd) || Math.abs((t.grossPnlUsd - t.estimatedCostsUsd) - t.netPnlUsd) > 1e-7) {
      throw new Error('Trade rows must be unique, timestamped UTC records with consistent finite gross, cost and net PnL.');
    }
    ids.add(t.id);
  }
  const grouped = new Map<string, FragilityTrade[]>();
  for (const t of trades) grouped.set(t.regime, [...(grouped.get(t.regime) ?? []), t]);
  const regimes = [...grouped.entries()].map(([regime, rows]) => ({
    regime, trades: rows.length,
    grossPnlUsd: rows.reduce((s,t)=>s+t.grossPnlUsd,0),
    costsUsd: rows.reduce((s,t)=>s+t.estimatedCostsUsd,0),
    netPnlUsd: rows.reduce((s,t)=>s+t.netPnlUsd,0),
  })).sort((a,b)=>a.regime.localeCompare(b.regime));
  const grossPnlUsd = trades.reduce((s,t)=>s+t.grossPnlUsd,0);
  const estimatedCostsUsd = trades.reduce((s,t)=>s+t.estimatedCostsUsd,0);
  const netPnlUsd = trades.reduce((s,t)=>s+t.netPnlUsd,0);
  const grossProfit = trades.reduce((s,t)=>s+Math.max(0,t.grossPnlUsd),0);
  const largestWinner = trades.reduce((m,t)=>Math.max(m,t.grossPnlUsd),0);
  const topShare = grossProfit > 0 ? largestWinner / grossProfit : null;
  const grossLoss = trades.reduce((s,t)=>s+Math.max(0,-t.grossPnlUsd),0);
  const topTenLosses = trades.map(t=>Math.max(0,-t.grossPnlUsd)).sort((a,b)=>b-a).slice(0,10).reduce((s,n)=>s+n,0);
  const topTenLoserShare = grossProfit > 0 ? topTenLosses / grossProfit : null;
  const positiveRegimeCount = regimes.filter(r=>r.netPnlUsd>0).length;
  const reasons: string[] = [];
  if (trades.length < rules.minTrades) reasons.push(`Insufficient trade sample: ${trades.length} < ${rules.minTrades}.`);
  if (regimes.length < rules.minRegimes) reasons.push(`Insufficient market-regime coverage: ${regimes.length} < ${rules.minRegimes}.`);
  for (const r of regimes) if (r.trades < rules.minTradesPerRegime) reasons.push(`Regime ${r.regime} has too few trades: ${r.trades} < ${rules.minTradesPerRegime}.`);
  if (netPnlUsd <= 0) reasons.push('Net PnL is not positive after supplied estimated costs.');
  if (topShare !== null && topShare > rules.maxTopWinnerShare) reasons.push('Gross profits are too concentrated in one winning trade.');
  if (topTenLoserShare !== null && topTenLoserShare > rules.maxTopTenLoserShareOfGrossProfit) reasons.push('The ten largest gross losses exceed the configured share of gross winning PnL.');
  if (positiveRegimeCount < rules.minPositiveRegimes) reasons.push('Too few market regimes are profitable after supplied costs.');
  return {
    mode:'STRATEGY_FRAGILITY_AUDIT_ONLY', executionAllowed:false, eligibleForHumanReview:false,
    tradeCount:trades.length, regimeCount:regimes.length, grossPnlUsd, estimatedCostsUsd, netPnlUsd,
    costToGrossProfitRatio:grossProfit>0?estimatedCostsUsd/grossProfit:null,
    largestWinnerShareOfGrossProfit:topShare, topTenLosersShareOfGrossProfit:topTenLoserShare, positiveRegimeCount, regimes, rejectionReasons:reasons,
    limitations:[
      'Regime labels must be produced by a documented, point-in-time classifier; this audit does not infer regimes.',
      'The top-ten loss concentration is a historical diagnostic, not a bound on future tail loss or account-level risk.',
      'Trade-level costs are supplied estimates, not verified exchange fills or order-book replay.',
      'This audit does not prove out-of-sample independence, no-lookahead, parameter stability or future profitability.',
      'Results are diagnostics only; human review and all existing risk controls remain mandatory.',
    ],
  };
}
