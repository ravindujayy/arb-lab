import { useMemo, useState } from 'react';
import { Download } from 'lucide-react';
import type { AiPlatformState } from '../aiTypes';
import type { PaperTrade } from '../types';
import { fmtUsdPlain, fmtUsdSigned, PageHeader, Panel, StatusBadge } from './ui';

interface UnifiedTradeRow {
  id: string;
  engine: 'AI Trading' | 'Arbitrage';
  timestamp: number;
  instrument: string;
  sideOrRoute: string;
  source: string;
  costsUsd: number | null;
  netUsd: number | null;
  status: string;
  detail: string;
}

interface TradeHistoryTabProps {
  aiState: AiPlatformState | null;
  arbTrades: PaperTrade[];
}

export function TradeHistoryTab({ aiState, arbTrades }: TradeHistoryTabProps) {
  const [filter, setFilter] = useState<'all' | 'ai' | 'arbitrage'>('all');

  const rows = useMemo<UnifiedTradeRow[]>(() => {
    const aiRows: UnifiedTradeRow[] = (aiState?.trades ?? []).map((t) => ({
      id: t.id,
      engine: 'AI Trading',
      timestamp: t.exitTime,
      instrument: `${t.symbol} (${t.interval})`,
      sideOrRoute: `${t.side} · ${t.strategyName}`,
      source: t.source,
      costsUsd: t.feesUsd + t.slippageUsd,
      netUsd: t.netPnlUsd,
      status: t.exitReason,
      detail: `In ${fmtUsdPlain(t.entryPrice, 2)} → Out ${fmtUsdPlain(t.exitPrice, 2)}`,
    }));

    const arbRows: UnifiedTradeRow[] = arbTrades.map((t) => ({
      id: t.id,
      engine: 'Arbitrage',
      timestamp: t.timestamp,
      instrument: `WETH/USDC (${t.sizeWeth} WETH)`,
      sideOrRoute: t.directionLabel ?? `${t.tierA} → ${t.tierB}`,
      source: t.source,
      costsUsd: t.totalEstimatedCostsUsdc ?? null,
      netUsd: t.realisedNetUsdc,
      status: t.status,
      detail: t.note,
    }));

    const combined = [...aiRows, ...arbRows].sort((a, b) => b.timestamp - a.timestamp);
    if (filter === 'ai') return combined.filter((r) => r.engine === 'AI Trading');
    if (filter === 'arbitrage') return combined.filter((r) => r.engine === 'Arbitrage');
    return combined;
  }, [aiState?.trades, arbTrades, filter]);

  const handleExportJson = () => {
    const blob = new Blob([JSON.stringify(rows, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `arb-lab-trade-history-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div className="space-y-6">
      <PageHeader
        title="Unified Trade History"
        subtitle="Filterable simulated execution log across both AI Algorithmic Trading and Arbitrum Arbitrage. Every row is explicitly labeled SIMULATED."
        actions={
          <button
            type="button"
            onClick={handleExportJson}
            className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg bg-[#141f35] hover:bg-[#1c2b48] border border-slate-700/80 text-xs font-medium text-slate-200"
          >
            <Download className="w-3.5 h-3.5" />
            Export JSON
          </button>
        }
      />

      <div className="flex gap-1 bg-[#0f1729] border border-slate-800/80 rounded-xl p-1 w-fit">
        {[
          { id: 'all' as const, label: `All Engines (${(aiState?.trades.length ?? 0) + arbTrades.length})` },
          { id: 'ai' as const, label: `AI Trading (${aiState?.trades.length ?? 0})` },
          { id: 'arbitrage' as const, label: `Arbitrage (${arbTrades.length})` },
        ].map((item) => (
          <button
            key={item.id}
            type="button"
            onClick={() => setFilter(item.id)}
            className={`px-3 py-2 rounded-lg text-xs font-medium ${
              filter === item.id ? 'bg-[#182540] text-[#afddff]' : 'text-slate-400 hover:text-slate-100'
            }`}
          >
            {item.label}
          </button>
        ))}
      </div>

      <Panel className="overflow-hidden">
        {rows.length === 0 ? (
          <div className="p-8 text-center text-xs text-slate-500">
            No simulated trades match the current filter.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-xs text-left">
              <thead className="bg-[#0b1222] text-slate-400">
                <tr>
                  <th className="px-4 py-3">Time</th>
                  <th className="px-4 py-3">Engine</th>
                  <th className="px-4 py-3">Instrument</th>
                  <th className="px-4 py-3">Route / Strategy</th>
                  <th className="px-4 py-3">Status</th>
                  <th className="px-4 py-3 text-right">Est. Costs</th>
                  <th className="px-4 py-3 text-right">Net P&L</th>
                  <th className="px-4 py-3">Tag</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/70">
                {rows.map((r) => (
                  <tr key={`${r.engine}-${r.id}`} className="hover:bg-[#141f35]/40">
                    <td className="px-4 py-3 font-mono text-slate-400 whitespace-nowrap">
                      {new Date(r.timestamp).toLocaleString()}
                    </td>
                    <td className="px-4 py-3">
                      <StatusBadge
                        label={r.engine}
                        tone={r.engine === 'AI Trading' ? 'info' : 'neutral'}
                      />
                    </td>
                    <td className="px-4 py-3 font-medium text-slate-100 whitespace-nowrap">
                      {r.instrument}
                    </td>
                    <td className="px-4 py-3 text-slate-300">
                      <p>{r.sideOrRoute}</p>
                      <p className="text-[11px] text-slate-500 truncate max-w-xs">{r.detail}</p>
                    </td>
                    <td className="px-4 py-3 text-slate-300">{r.status}</td>
                    <td className="px-4 py-3 text-right font-mono text-slate-400">
                      {r.costsUsd !== null ? fmtUsdPlain(r.costsUsd, 4) : '—'}
                    </td>
                    <td
                      className={`px-4 py-3 text-right font-mono font-semibold whitespace-nowrap ${
                        r.netUsd === null
                          ? 'text-slate-400'
                          : r.netUsd >= 0
                            ? 'text-emerald-400'
                            : 'text-rose-400'
                      }`}
                    >
                      {r.netUsd !== null ? fmtUsdSigned(r.netUsd, 4) : '—'}
                    </td>
                    <td className="px-4 py-3">
                      <StatusBadge label="SIMULATED" tone="warning" />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Panel>
    </div>
  );
}
