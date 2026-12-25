import { useEffect, useState } from 'react';
import { AlertTriangle, RefreshCw } from 'lucide-react';
import type { ScalpPaperCostLedgerReport } from '../scalpTypes';
import { fetchScalpPaperCostLedger } from '../services/adaptiveClient';

const usd = (value: number) => `${value < 0 ? '-' : ''}$${Math.abs(value).toFixed(2)}`;
const pct = (value: number, notional: number) => notional > 0 ? `${(value / notional * 100).toFixed(3)}%` : '—';

export function ScalpPaperCostLedgerPanel() {
  const [report, setReport] = useState<ScalpPaperCostLedgerReport | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  const load = async () => {
    setLoading(true);
    try {
      const result = await fetchScalpPaperCostLedger();
      setReport(result.report);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => { void load(); }, []);

  return (
    <section className="rounded-xl border border-slate-700/70 bg-slate-900/50 p-4 space-y-3">
      <div className="flex items-start justify-between gap-3">
        <div>
          <h3 className="text-sm font-semibold text-slate-100">PAPER Simulated Cost Ledger</h3>
          <p className="text-[11px] text-slate-400 mt-1">Audit of stored simulator trade records — not exchange-confirmed fills or live trading results.</p>
        </div>
        <button type="button" onClick={() => void load()} disabled={loading} className="inline-flex items-center gap-1 rounded-lg border border-slate-700 px-2.5 py-1.5 text-xs text-slate-300 disabled:opacity-50">
          <RefreshCw className={`w-3 h-3 ${loading ? 'animate-spin' : ''}`} /> Refresh
        </button>
      </div>
      {error && <p className="text-xs text-rose-300">{error}</p>}
      {!report && !error && <p className="text-xs text-slate-400">Loading recorded PAPER trades…</p>}
      {report && <>
        <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
          <Metric label="Recorded trades" value={String(report.trades)} />
          <Metric label="Net P&L (simulated)" value={usd(report.netPnlUsd)} />
          <Metric label="Recorded notional" value={usd(report.notionalUsd)} />
          <Metric label="P&L reconciliation" value={`${report.reconciledTrades}/${report.trades}`} />
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-[11px] min-w-[700px]">
            <thead className="text-slate-500 border-b border-slate-700">
              <tr>{['Execution model','Trades','Gross P&L','Fees','Spread*','Slippage*','Est. funding','Net P&L'].map(x => <th key={x} className="text-right first:text-left px-2 py-2 font-medium">{x}</th>)}</tr>
            </thead>
            <tbody>
              {report.groups.map(group => <tr key={group.executionModel} className="border-b border-slate-800 text-slate-300">
                <td className="px-2 py-2 text-left font-medium">{group.executionModel}</td>
                <td className="px-2 py-2 text-right tabular-nums">{group.trades}</td>
                <td className="px-2 py-2 text-right tabular-nums">{usd(group.grossPnlUsd)}</td>
                <td className="px-2 py-2 text-right tabular-nums">{usd(group.feesUsd)}</td>
                <td className="px-2 py-2 text-right tabular-nums">{usd(group.recordedSpreadUsd)}</td>
                <td className="px-2 py-2 text-right tabular-nums">{usd(group.recordedSlippageUsd)}</td>
                <td className="px-2 py-2 text-right tabular-nums">{usd(group.estimatedFundingUsd)}</td>
                <td className={`px-2 py-2 text-right tabular-nums font-semibold ${group.netPnlUsd >= 0 ? 'text-emerald-300' : 'text-rose-300'}`}>{usd(group.netPnlUsd)}</td>
              </tr>)}
              {report.trades === 0 && <tr><td colSpan={8} className="px-2 py-4 text-center text-slate-500">No closed PAPER trades are stored yet.</td></tr>}
            </tbody>
          </table>
        </div>
        <div className="grid grid-cols-2 md:grid-cols-4 gap-2 text-[11px] text-slate-400">
          <span>Reconciled: <b className="text-slate-200">{report.reconciledTrades}</b></span>
          <span>Unreconciled: <b className="text-slate-200">{report.unreconciledTrades}</b></span>
          <span>Missing fields: <b className="text-slate-200">{report.missingRequiredFields}</b></span>
          <span>Invalid numbers: <b className="text-slate-200">{report.invalidNumericFields}</b></span>
        </div>
        <div className="rounded-lg border border-amber-500/20 bg-amber-500/5 p-2.5 text-[10px] text-amber-200/90 flex gap-2">
          <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
          <span>{report.fundingNote} *Recorded spread/slippage include entry and exit components. Entry impact is already embedded in gross P&L; the reconciliation subtracts only derived exit impact to avoid double-counting. Source is capped at {report.sourceRecordLimit} stored records.</span>
        </div>
        <p className="text-[10px] text-slate-500">Net P&L is taken from each simulator record. Reconstructed P&L uses the recorded close formula. Values shown as USD; cost percentages: {pct(report.feesUsd + report.derivedExitImpactUsd + report.estimatedFundingUsd, report.notionalUsd)} of aggregate notional (fees + exit impact + funding only).</p>
      </>}
    </section>
  );
}

function Metric({ label, value }: { label: string; value: string }) {
  return <div className="rounded-lg bg-slate-950/60 p-3"><p className="text-[10px] text-slate-500">{label}</p><p className="text-sm font-semibold text-slate-100 mt-1 tabular-nums">{value}</p></div>;
}
