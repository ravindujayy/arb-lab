import { useEffect, useState } from 'react';
import { ShieldAlert, ShieldCheck } from 'lucide-react';
import type { AiPlatformState, PortfolioRiskConfig } from '../aiTypes';
import { updatePortfolioRisk } from '../services/aiClient';
import { fmtUsdPlain, fmtUsdSigned, KpiCard, PageHeader, Panel, StatusBadge } from './ui';

interface PortfolioRiskTabProps {
  aiState: AiPlatformState | null;
  onUpdateAiState: (state: AiPlatformState) => void;
  arbBalanceWeth: number;
  arbNetWeth: number;
  refEthPriceUsdc: number | null;
  arbPaused: boolean;
}

export function PortfolioRiskTab({
  aiState,
  onUpdateAiState,
  arbBalanceWeth,
  arbNetWeth,
  refEthPriceUsdc,
  arbPaused,
}: PortfolioRiskTabProps) {
  const [draft, setDraft] = useState<PortfolioRiskConfig | null>(aiState?.risk ?? null);
  const [saving, setSaving] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (aiState?.risk && !draft) {
      setDraft(aiState.risk);
    }
  }, [aiState?.risk, draft]);

  const risk = draft ?? aiState?.risk ?? null;
  const aiSummary = aiState?.summary ?? null;
  const arbValueUsd = refEthPriceUsdc !== null ? arbBalanceWeth * refEthPriceUsdc : null;
  const arbNetUsd = refEthPriceUsdc !== null ? arbNetWeth * refEthPriceUsdc : null;
  const combinedEquityUsd =
    aiSummary && arbValueUsd !== null ? aiSummary.totalEquityUsd + arbValueUsd : null;

  const handleSave = async () => {
    if (!draft) return;
    setSaving(true);
    setMsg(null);
    setError(null);
    try {
      const res = await updatePortfolioRisk(draft);
      setDraft(res.risk);
      onUpdateAiState(res.state);
      setMsg('Saved independent portfolio & risk limits.');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const handleToggleAiPause = async () => {
    if (!aiState) return;
    setError(null);
    try {
      const res = await updatePortfolioRisk({ aiPaused: !aiState.risk.aiPaused });
      setDraft(res.risk);
      onUpdateAiState(res.state);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <div className="space-y-6">
      <PageHeader
        title="Portfolio & Risk Management"
        subtitle="Unified capital overview with independent allocations, exposure tracking, drawdown circuit breakers, and loss limits for each trading engine."
        actions={<StatusBadge label="INDEPENDENT ENGINE RISK" tone="info" />}
      />

      {error && (
        <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 px-4 py-3 text-xs text-rose-200">
          {error}
        </div>
      )}
      {msg && (
        <div className="rounded-xl border border-emerald-500/30 bg-emerald-500/10 px-4 py-3 text-xs text-emerald-200">
          {msg}
        </div>
      )}

      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        <KpiCard
          label="Total Paper Portfolio"
          value={combinedEquityUsd !== null ? fmtUsdPlain(combinedEquityUsd, 2) : '—'}
          meta="AI Equity + Arbitrage WETH balance"
          tone="info"
        />
        <KpiCard
          label="Engine A · AI Equity"
          value={aiSummary ? fmtUsdPlain(aiSummary.totalEquityUsd, 2) : '—'}
          meta={`Drawdown ${aiSummary?.currentDrawdownPct.toFixed(2) ?? '0.00'}% · Open ${fmtUsdPlain(aiSummary?.openNotionalUsd ?? 0, 0)}`}
          tone={aiState?.risk.aiPaused ? 'warning' : 'neutral'}
        />
        <KpiCard
          label="Engine B · Arb Balance"
          value={`${arbBalanceWeth.toFixed(5)} WETH`}
          meta={arbNetUsd !== null ? `Realized ${fmtUsdSigned(arbNetUsd, 2)}` : 'ETH price pending'}
          tone={arbPaused ? 'warning' : 'neutral'}
        />
        <KpiCard
          label="AI Daily Realized P&L"
          value={aiSummary ? fmtUsdSigned(aiSummary.todayRealizedPnlUsd, 2) : '—'}
          meta={`Daily loss limit: −$${risk?.aiMaxDailyLossUsd ?? 0}`}
          tone={
            aiSummary && aiSummary.todayRealizedPnlUsd < 0
              ? 'negative'
              : aiSummary && aiSummary.todayRealizedPnlUsd > 0
                ? 'positive'
                : 'neutral'
          }
        />
      </div>

      {risk && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
          {/* Engine A Risk */}
          <Panel className="p-5 space-y-4">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                {aiState?.risk.aiPaused ? (
                  <ShieldAlert className="w-4 h-4 text-amber-400" />
                ) : (
                  <ShieldCheck className="w-4 h-4 text-emerald-400" />
                )}
                <h2 className="text-sm font-semibold text-slate-100">
                  Engine A — AI Trading Risk Limits
                </h2>
              </div>
              <button
                type="button"
                onClick={() => void handleToggleAiPause()}
                className={`px-3 py-1 rounded-lg text-xs font-medium border ${
                  aiState?.risk.aiPaused
                    ? 'bg-emerald-500/15 border-emerald-500/35 text-emerald-200'
                    : 'bg-amber-500/15 border-amber-500/35 text-amber-200'
                }`}
              >
                {aiState?.risk.aiPaused ? 'Resume Engine A' : 'Pause Engine A'}
              </button>
            </div>

            {aiState?.risk.aiPauseReason && (
              <div className="rounded-lg bg-amber-500/10 border border-amber-500/30 p-3 text-xs text-amber-200">
                {aiState.risk.aiPauseReason}
              </div>
            )}

            <div className="grid grid-cols-2 gap-3 text-xs">
              <label>
                <span className="text-slate-400">Starting Paper Capital ($)</span>
                <input
                  type="number"
                  value={draft?.aiStartingCapitalUsd ?? risk.aiStartingCapitalUsd}
                  onChange={(e) =>
                    setDraft({ ...risk, aiStartingCapitalUsd: Number(e.target.value) })
                  }
                  className="mt-1 w-full bg-[#0b1222] border border-slate-700/80 rounded-lg px-3 py-2 text-slate-100 font-mono"
                />
              </label>
              <label>
                <span className="text-slate-400">Max Position Size ($)</span>
                <input
                  type="number"
                  value={draft?.aiMaxPositionSizeUsd ?? risk.aiMaxPositionSizeUsd}
                  onChange={(e) =>
                    setDraft({ ...risk, aiMaxPositionSizeUsd: Number(e.target.value) })
                  }
                  className="mt-1 w-full bg-[#0b1222] border border-slate-700/80 rounded-lg px-3 py-2 text-slate-100 font-mono"
                />
              </label>
              <label>
                <span className="text-slate-400">Max Risk Per Trade (%)</span>
                <input
                  type="number"
                  step={0.1}
                  value={draft?.aiMaxRiskPerTradePct ?? risk.aiMaxRiskPerTradePct}
                  onChange={(e) =>
                    setDraft({ ...risk, aiMaxRiskPerTradePct: Number(e.target.value) })
                  }
                  className="mt-1 w-full bg-[#0b1222] border border-slate-700/80 rounded-lg px-3 py-2 text-slate-100 font-mono"
                />
              </label>
              <label>
                <span className="text-slate-400">Max Daily Loss ($)</span>
                <input
                  type="number"
                  value={draft?.aiMaxDailyLossUsd ?? risk.aiMaxDailyLossUsd}
                  onChange={(e) =>
                    setDraft({ ...risk, aiMaxDailyLossUsd: Number(e.target.value) })
                  }
                  className="mt-1 w-full bg-[#0b1222] border border-slate-700/80 rounded-lg px-3 py-2 text-slate-100 font-mono"
                />
              </label>
              <label>
                <span className="text-slate-400">Max Open Trades</span>
                <input
                  type="number"
                  min={1}
                  max={20}
                  value={draft?.aiMaxSimultaneousTrades ?? risk.aiMaxSimultaneousTrades}
                  onChange={(e) =>
                    setDraft({ ...risk, aiMaxSimultaneousTrades: Number(e.target.value) })
                  }
                  className="mt-1 w-full bg-[#0b1222] border border-slate-700/80 rounded-lg px-3 py-2 text-slate-100 font-mono"
                />
              </label>
              <label>
                <span className="text-slate-400">Max Drawdown (%)</span>
                <input
                  type="number"
                  step={0.5}
                  value={draft?.aiMaxDrawdownPct ?? risk.aiMaxDrawdownPct}
                  onChange={(e) =>
                    setDraft({ ...risk, aiMaxDrawdownPct: Number(e.target.value) })
                  }
                  className="mt-1 w-full bg-[#0b1222] border border-slate-700/80 rounded-lg px-3 py-2 text-slate-100 font-mono"
                />
              </label>
            </div>
          </Panel>

          {/* Engine B Risk */}
          <Panel className="p-5 space-y-4">
            <div className="flex items-center justify-between">
              <h2 className="text-sm font-semibold text-slate-100">
                Engine B — Arbitrage Risk Allocation
              </h2>
              <StatusBadge
                label={arbPaused ? 'PAUSED' : 'ACTIVE'}
                tone={arbPaused ? 'warning' : 'positive'}
              />
            </div>
            <p className="text-xs text-slate-400 leading-relaxed">
              Arbitrage paper execution continues enforcing its own on-chain gas, flash-loan fee,
              slippage, and consecutive-failure limits inside the Arbitrage engine independently of AI Trading.
            </p>
            <div className="grid grid-cols-2 gap-3 text-xs">
              <label>
                <span className="text-slate-400">Arb Allocation Reference ($)</span>
                <input
                  type="number"
                  value={draft?.arbAllocationUsd ?? risk.arbAllocationUsd}
                  onChange={(e) =>
                    setDraft({ ...risk, arbAllocationUsd: Number(e.target.value) })
                  }
                  className="mt-1 w-full bg-[#0b1222] border border-slate-700/80 rounded-lg px-3 py-2 text-slate-100 font-mono"
                />
              </label>
              <label>
                <span className="text-slate-400">Max Daily Loss (WETH)</span>
                <input
                  type="number"
                  step={0.001}
                  value={draft?.arbMaxDailyLossWeth ?? risk.arbMaxDailyLossWeth}
                  onChange={(e) =>
                    setDraft({ ...risk, arbMaxDailyLossWeth: Number(e.target.value) })
                  }
                  className="mt-1 w-full bg-[#0b1222] border border-slate-700/80 rounded-lg px-3 py-2 text-slate-100 font-mono"
                />
              </label>
              <label className="col-span-2">
                <span className="text-slate-400">Max Arbitrage Drawdown (%)</span>
                <input
                  type="number"
                  step={0.5}
                  value={draft?.arbMaxDrawdownPct ?? risk.arbMaxDrawdownPct}
                  onChange={(e) =>
                    setDraft({ ...risk, arbMaxDrawdownPct: Number(e.target.value) })
                  }
                  className="mt-1 w-full bg-[#0b1222] border border-slate-700/80 rounded-lg px-3 py-2 text-slate-100 font-mono"
                />
              </label>
            </div>
          </Panel>
        </div>
      )}

      <div className="flex justify-end">
        <button
          type="button"
          onClick={() => void handleSave()}
          disabled={saving || !draft}
          className="px-5 py-2.5 rounded-lg bg-blue-600 hover:bg-blue-500 text-xs font-semibold text-white disabled:opacity-50"
        >
          {saving ? 'Saving…' : 'Save Risk Limits'}
        </button>
      </div>
    </div>
  );
}
