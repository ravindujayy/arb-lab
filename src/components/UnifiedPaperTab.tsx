import { useState, type ReactNode } from 'react';
import { Bot, Radar } from 'lucide-react';
import type { AiPlatformState } from '../aiTypes';
import { closeAiPaperPosition } from '../services/aiClient';
import { fmtUsdPlain, fmtUsdSigned, KpiCard, PageHeader, Panel, StatusBadge } from './ui';

interface UnifiedPaperTabProps {
  aiState: AiPlatformState | null;
  onUpdateAiState: (state: AiPlatformState) => void;
  arbPaperView: ReactNode;
  arbNetUsd: number | null;
  arbTradesCount: number;
}

export function UnifiedPaperTab({
  aiState,
  onUpdateAiState,
  arbPaperView,
  arbNetUsd,
  arbTradesCount,
}: UnifiedPaperTabProps) {
  const [section, setSection] = useState<'ai' | 'arbitrage'>('ai');
  const [busyId, setBusyId] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);

  const handleClose = async (id: string) => {
    setBusyId(id);
    setMsg(null);
    try {
      const res = await closeAiPaperPosition(id);
      onUpdateAiState(res.state);
      setMsg(`Closed simulated position: ${fmtUsdSigned(res.trade.netPnlUsd, 2)}.`);
    } catch (err) {
      setMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="space-y-6">
      <PageHeader
        title="Paper Trading"
        subtitle="Simulated execution across both engines. AI Algorithmic Trading P&L and Arbitrage P&L are tracked strictly separately."
        actions={<StatusBadge label="PAPER ONLY · LIVE LOCKED" tone="info" />}
      />

      {/* Strict Separation KPI Row */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        <KpiCard
          label="AI Trading Equity (Engine A)"
          value={aiState ? fmtUsdPlain(aiState.summary.totalEquityUsd, 2) : '—'}
          meta={`${aiState?.positions.length ?? 0} open · ${aiState?.summary.closedTradesCount ?? 0} closed`}
          tone="info"
        />
        <KpiCard
          label="AI Realized + Unrealized P&L"
          value={
            aiState
              ? fmtUsdSigned(
                  aiState.summary.realizedPnlUsd + aiState.summary.unrealizedPnlUsd,
                  2
                )
              : '—'
          }
          meta={`Win rate ${aiState?.summary.winRatePct.toFixed(1) ?? '0.0'}%`}
          tone={
            !aiState
              ? 'neutral'
              : aiState.summary.realizedPnlUsd + aiState.summary.unrealizedPnlUsd > 0
                ? 'positive'
                : aiState.summary.realizedPnlUsd + aiState.summary.unrealizedPnlUsd < 0
                  ? 'negative'
                  : 'neutral'
          }
        />
        <KpiCard
          label="Arbitrage Paper P&L (Engine B)"
          value={arbNetUsd !== null ? fmtUsdSigned(arbNetUsd, 2) : '—'}
          meta={`${arbTradesCount} simulated arb trade${arbTradesCount === 1 ? '' : 's'}`}
          tone={
            arbNetUsd === null
              ? 'neutral'
              : arbNetUsd > 0
                ? 'positive'
                : arbNetUsd < 0
                  ? 'negative'
                  : 'neutral'
          }
        />
        <KpiCard
          label="Active AI Strategies"
          value={String(
            aiState?.strategies.filter((s) => s.status === 'PAPER TRADING').length ?? 0
          )}
          meta={aiState?.engine.autoEnabled ? 'Auto AI runner ON' : 'Auto AI runner OFF'}
          tone={aiState?.engine.autoEnabled ? 'positive' : 'neutral'}
        />
      </div>

      <div className="flex gap-1 bg-[#0f1729] border border-slate-800/80 rounded-xl p-1 w-fit">
        <button
          type="button"
          onClick={() => setSection('ai')}
          className={`inline-flex items-center gap-1.5 px-3 py-2 rounded-lg text-xs font-medium ${
            section === 'ai' ? 'bg-[#182540] text-[#afddff]' : 'text-slate-400 hover:text-slate-100'
          }`}
        >
          <Bot className="w-3.5 h-3.5" />
          Engine A · AI Paper Positions
        </button>
        <button
          type="button"
          onClick={() => setSection('arbitrage')}
          className={`inline-flex items-center gap-1.5 px-3 py-2 rounded-lg text-xs font-medium ${
            section === 'arbitrage'
              ? 'bg-[#182540] text-[#afddff]'
              : 'text-slate-400 hover:text-slate-100'
          }`}
        >
          <Radar className="w-3.5 h-3.5" />
          Engine B · Arbitrage Paper Trading
        </button>
      </div>

      {section === 'ai' ? (
        <div className="space-y-4">
          {msg && (
            <div className="rounded-xl border border-blue-500/30 bg-blue-500/10 px-4 py-2.5 text-xs text-blue-200">
              {msg}
            </div>
          )}

          <Panel className="overflow-hidden">
            <div className="px-5 py-4 border-b border-slate-800/80">
              <h2 className="text-sm font-semibold text-slate-100">
                Open AI Paper Positions ({aiState?.positions.length ?? 0})
              </h2>
            </div>
            {!aiState || aiState.positions.length === 0 ? (
              <div className="p-8 text-center text-xs text-slate-500">
                No open AI paper positions. Open a manual LONG/SHORT paper order in the AI Trading tab or set a strategy to PAPER TRADING.
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-xs text-left">
                  <thead className="bg-[#0b1222] text-slate-400">
                    <tr>
                      <th className="px-4 py-3">Market</th>
                      <th className="px-4 py-3">Side</th>
                      <th className="px-4 py-3">Source</th>
                      <th className="px-4 py-3 text-right">Entry</th>
                      <th className="px-4 py-3 text-right">Current</th>
                      <th className="px-4 py-3 text-right">Notional</th>
                      <th className="px-4 py-3 text-right">Unrealized</th>
                      <th className="px-4 py-3 text-right">Action</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-800/70">
                    {aiState.positions.map((p) => (
                      <tr key={p.id}>
                        <td className="px-4 py-3 font-medium text-slate-100">{p.symbol}</td>
                        <td className="px-4 py-3">
                          <StatusBadge
                            label={p.side}
                            tone={p.side === 'LONG' ? 'positive' : 'negative'}
                          />
                        </td>
                        <td className="px-4 py-3 text-slate-400">{p.source}</td>
                        <td className="px-4 py-3 text-right font-mono text-slate-200">
                          {fmtUsdPlain(p.entryPrice, 2)}
                        </td>
                        <td className="px-4 py-3 text-right font-mono text-slate-200">
                          {fmtUsdPlain(p.currentPrice, 2)}
                        </td>
                        <td className="px-4 py-3 text-right font-mono text-slate-200">
                          {fmtUsdPlain(p.notionalUsd, 0)}
                        </td>
                        <td
                          className={`px-4 py-3 text-right font-mono font-semibold ${
                            p.unrealizedPnlUsd >= 0 ? 'text-emerald-400' : 'text-rose-400'
                          }`}
                        >
                          {fmtUsdSigned(p.unrealizedPnlUsd, 2)}
                        </td>
                        <td className="px-4 py-3 text-right">
                          <button
                            type="button"
                            disabled={busyId === p.id}
                            onClick={() => void handleClose(p.id)}
                            className="px-2.5 py-1 rounded bg-slate-800 hover:bg-slate-700 text-slate-200"
                          >
                            {busyId === p.id ? 'Closing…' : 'Close'}
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Panel>
        </div>
      ) : (
        arbPaperView
      )}
    </div>
  );
}
