import { useEffect, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import type { ScalpProfitabilityGroup, ScalpProfitabilityReport } from '../scalpTypes';
import { fetchScalpProfitability } from '../services/adaptiveClient';

const usd = (value: number) => `${value < 0 ? '-' : ''}$${Math.abs(value).toFixed(2)}`;
const statusLabel = (status: ScalpProfitabilityGroup['status']) => ({
  positive_evidence: 'Positive evidence',
  negative_evidence: 'Negative evidence',
  inconclusive: 'Inconclusive',
  insufficient_sample: 'Insufficient sample',
}[status]);

export function ScalpProfitabilityPanel() {
  const [report, setReport] = useState<ScalpProfitabilityReport | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const load = async () => {
    setLoading(true);
    try {
      const result = await fetchScalpProfitability();
      setReport(result.report);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };
  useEffect(() => { void load(); }, []);

  const table = (title: string, rows: Array<ScalpProfitabilityGroup & { style?: string; regime?: string; executionModel?: string }>, name: 'style' | 'regime' | 'executionModel') => (
    <div className="space-y-2">
      <h4 className="text-xs font-semibold text-slate-200">{title}</h4>
      <div className="overflow-x-auto">
        <table className="w-full min-w-[760px] text-[11px]">
          <thead className="text-slate-500 border-b border-slate-700"><tr>
            {['Group','N','Win rate (95% CI)','Net expectancy (block-bootstrap 95% CI)','PF','Net P&L','Max DD','Avg fees','Evidence'].map(x => <th key={x} className="px-2 py-2 text-right first:text-left font-medium">{x}</th>)}
          </tr></thead>
          <tbody>{rows.map(row => <tr key={row.key} className="border-b border-slate-800 text-slate-300">
            <td className="px-2 py-2 font-medium text-left">{name === 'style' ? row.style : name === 'regime' ? row.regime : row.executionModel}</td>
            <td className="px-2 py-2 text-right tabular-nums">{row.trades}</td>
            <td className="px-2 py-2 text-right tabular-nums">{row.winRatePct.toFixed(1)}% ({row.winRateCi95LowPct.toFixed(0)}–{row.winRateCi95HighPct.toFixed(0)}%)</td>
            <td className="px-2 py-2 text-right tabular-nums">{usd(row.expectancyUsd)} {row.expectancyCi95LowUsd === null ? '(—)' : `(${usd(row.expectancyCi95LowUsd)} to ${usd(row.expectancyCi95HighUsd!)})`}</td>
            <td className="px-2 py-2 text-right tabular-nums">{row.profitFactor === null ? '∞*' : row.profitFactor.toFixed(2)}</td>
            <td className="px-2 py-2 text-right tabular-nums">{usd(row.netPnlUsd)}</td>
            <td className="px-2 py-2 text-right tabular-nums">{usd(row.maxDrawdownUsd)}</td>
            <td className="px-2 py-2 text-right tabular-nums">{usd(row.avgFeesUsd)}</td>
            <td className="px-2 py-2 text-right">{statusLabel(row.status)}</td>
          </tr>)}
          {rows.length === 0 && <tr><td colSpan={9} className="px-2 py-4 text-center text-slate-500">No closed PAPER trades available.</td></tr>}</tbody>
        </table>
      </div>
    </div>
  );

  return <section className="rounded-xl border border-slate-700/70 bg-slate-900/50 p-4 space-y-3">
    <div className="flex items-start justify-between gap-3">
      <div><h3 className="text-sm font-semibold text-slate-100">Strategy & Regime Profitability</h3>
        <p className="mt-1 text-[11px] text-slate-400">Read-only analysis of simulated PAPER closes. No strategy settings or orders are changed.</p></div>
      <button type="button" onClick={() => void load()} disabled={loading} className="inline-flex items-center gap-1 rounded-lg border border-slate-700 px-2.5 py-1.5 text-xs text-slate-300 disabled:opacity-50"><RefreshCw className={`w-3 h-3 ${loading ? 'animate-spin' : ''}`} /> Refresh</button>
    </div>
    {error && <p className="text-xs text-rose-300">{error}</p>}
    {!report && !error && <p className="text-xs text-slate-400">Loading profitability diagnostics…</p>}
    {report && <>
      <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
        <Metric label="Stored simulated trades" value={String(report.totalTrades)} />
        <Metric label="Minimum evidence sample" value={String(report.minTradesForEvidence)} />
        <Metric label="Style groups" value={String(report.styles.length)} />
        <Metric label="Regime groups" value={String(report.regimes.length)} />
      </div>
      {table('By strategy style', report.styles, 'style')}
      {table('By entry market regime', report.regimes, 'regime')}
      {table('By execution model', report.executionModels, 'executionModel')}
      <p className="text-[10px] leading-relaxed text-amber-200/80">{report.note} *Profit factor is undefined when there are no losing trades. Average fees are shown separately. Expectancy intervals use a moving-block bootstrap; win-rate intervals remain Wilson intervals. Spread, slippage, funding and adverse selection are recorded diagnostics and are not added into this column; some execution impact is already reflected in net P&L. Funding may be estimated.</p>
    </>}
  </section>;
}

function Metric({ label, value }: { label: string; value: string }) {
  return <div className="rounded-lg bg-slate-950/60 p-3"><p className="text-[10px] text-slate-500">{label}</p><p className="mt-1 text-sm font-semibold text-slate-100 tabular-nums">{value}</p></div>;
}
