import {
  Activity,
  AlertTriangle,
  ArrowRight,
  Bot,
  FlaskConical,
  Lock,
  Radar,
} from 'lucide-react';
import type { AiPlatformState } from '../aiTypes';
import type {
  PaperTrade,
  QuoteRow,
  ScannerConnectionState,
  ShadowConfig,
  ShadowRuntimeMeta,
  TabId,
} from '../types';
import {
  fmtRelativeTime,
  fmtUsdPlain,
  fmtUsdSigned,
  KpiCard,
  PageHeader,
  Panel,
  StatusBadge,
} from './ui';

interface UnifiedOverviewTabProps {
  aiState: AiPlatformState | null;
  arbScannerState: ScannerConnectionState;
  arbLastBlock: number | null;
  arbLastSuccessAt: number | null;
  arbRefEthPrice: number | null;
  arbRows: QuoteRow[];
  arbTrades: PaperTrade[];
  arbBalanceWeth: number;
  arbNetWeth: number;
  shadowConfig: ShadowConfig;
  shadowMeta: ShadowRuntimeMeta;
  onNavigate: (tab: TabId) => void;
}

export function UnifiedOverviewTab({
  aiState,
  arbScannerState,
  arbLastBlock,
  arbLastSuccessAt,
  arbRefEthPrice,
  arbRows,
  arbTrades,
  arbBalanceWeth,
  arbNetWeth,
  shadowConfig,
  shadowMeta,
  onNavigate,
}: UnifiedOverviewTabProps) {
  const profitableRoutes = arbRows.filter((r) => r.status === 'PROFITABLE (ESTIMATED)').length;
  const bestRoute = arbRows.find((r) => r.netUsdc !== null) ?? null;
  const arbValueUsd = arbRefEthPrice !== null ? arbBalanceWeth * arbRefEthPrice : null;
  const arbNetUsd = arbRefEthPrice !== null ? arbNetWeth * arbRefEthPrice : null;
  const aiSummary = aiState?.summary ?? null;
  const totalPortfolioUsd =
    aiSummary && arbValueUsd !== null ? aiSummary.totalEquityUsd + arbValueUsd : null;

  const activeAiStrats =
    aiState?.strategies.filter((s) => s.status === 'PAPER TRADING').length ?? 0;

  return (
    <div className="space-y-6">
      <PageHeader
        title="Arb Lab Unified Terminal"
        subtitle="Dual-engine quantitative workspace combining AI algorithmic trading (Engine A) with real-time Arbitrum One multi-DEX arbitrage (Engine B)."
        actions={
          <span className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[#0f1729] border border-slate-700/80 text-xs text-slate-300">
            <Lock className="w-3.5 h-3.5 text-amber-300" />
            Paper / Shadow Only · Live Locked
          </span>
        }
      />

      {/* Primary KPI Row */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        <KpiCard
          label="Total Paper Portfolio"
          value={totalPortfolioUsd !== null ? fmtUsdPlain(totalPortfolioUsd, 2) : '—'}
          meta="Engine A equity + Engine B WETH balance"
          tone="info"
        />
        <KpiCard
          label="Engine A · AI Trading P&L"
          value={
            aiSummary
              ? fmtUsdSigned(aiSummary.realizedPnlUsd + aiSummary.unrealizedPnlUsd, 2)
              : '—'
          }
          meta={`${aiSummary?.openPositionsCount ?? 0} open · ${activeAiStrats} active strategy`}
          tone={
            !aiSummary
              ? 'neutral'
              : aiSummary.realizedPnlUsd + aiSummary.unrealizedPnlUsd > 0
                ? 'positive'
                : aiSummary.realizedPnlUsd + aiSummary.unrealizedPnlUsd < 0
                  ? 'negative'
                  : 'neutral'
          }
        />
        <KpiCard
          label="Engine B · Arbitrage P&L"
          value={arbNetUsd !== null ? fmtUsdSigned(arbNetUsd, 2) : '—'}
          meta={`${arbTrades.length} simulated trades · ${profitableRoutes} profitable route now`}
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
          label="Risk & Drawdown"
          value={`${aiSummary?.currentDrawdownPct.toFixed(2) ?? '0.00'}%`}
          meta={
            aiState?.risk.aiPaused
              ? 'AI Engine PAUSED by risk limit'
              : `AI limit: ${aiState?.risk.aiMaxDrawdownPct ?? 12}% max DD`
          }
          tone={aiState?.risk.aiPaused ? 'warning' : 'neutral'}
        />
      </div>

      {/* Risk Alert Banner if paused */}
      {aiState?.risk.aiPaused && (
        <div className="rounded-xl border border-amber-500/35 bg-amber-500/10 px-4 py-3 text-xs text-amber-200 flex items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <AlertTriangle className="w-4 h-4 shrink-0" />
            <span>{aiState.risk.aiPauseReason || 'Engine A is currently paused.'}</span>
          </div>
          <button
            type="button"
            onClick={() => onNavigate('portfolio-risk')}
            className="text-amber-100 underline font-medium shrink-0"
          >
            Manage Risk
          </button>
        </div>
      )}

      {/* Two Independent Engine Cards */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        <Panel className="p-5 space-y-4">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <Bot className="w-4 h-4 text-blue-400" />
              <h2 className="text-sm font-semibold text-slate-100">
                Engine A — AI Algorithmic Trading
              </h2>
            </div>
            <StatusBadge
              label={aiState?.engine.autoEnabled ? 'AUTO RUNNING' : 'MANUAL / READY'}
              tone={aiState?.engine.autoEnabled ? 'positive' : 'neutral'}
            />
          </div>
          <div className="grid grid-cols-2 gap-3 text-xs">
            <div className="rounded-lg bg-[#0b1222] border border-slate-800 p-3">
              <p className="text-slate-500">Tracked Markets</p>
              <p className="mt-1 font-mono text-slate-100">
                {(aiState?.symbols ?? ['BTCUSDT', 'ETHUSDT', 'SOLUSDT']).join(', ')}
              </p>
            </div>
            <div className="rounded-lg bg-[#0b1222] border border-slate-800 p-3">
              <p className="text-slate-500">Strategies & Backtests</p>
              <p className="mt-1 font-mono text-slate-100">
                {aiState?.strategies.length ?? 0} strategies · {aiState?.backtests.length ?? 0} runs
              </p>
            </div>
          </div>
          <p className="text-xs text-slate-400">
            {aiState?.engine.lastTickStatus ?? 'Loading AI engine status…'}
          </p>
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              onClick={() => onNavigate('ai-trading')}
              className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg bg-blue-600 hover:bg-blue-500 text-xs font-medium text-white"
            >
              Open AI Trading <ArrowRight className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={() => onNavigate('strategy-lab')}
              className="px-3 py-2 rounded-lg bg-[#141f35] hover:bg-[#1c2b48] border border-slate-700/80 text-xs font-medium text-slate-200"
            >
              Strategy Lab
            </button>
            <button
              type="button"
              onClick={() => onNavigate('backtesting')}
              className="px-3 py-2 rounded-lg bg-[#141f35] hover:bg-[#1c2b48] border border-slate-700/80 text-xs font-medium text-slate-200"
            >
              Backtesting
            </button>
          </div>
        </Panel>

        <Panel className="p-5 space-y-4">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <Radar className="w-4 h-4 text-emerald-400" />
              <h2 className="text-sm font-semibold text-slate-100">
                Engine B — Arbitrum One Arbitrage
              </h2>
            </div>
            <StatusBadge
              label={arbScannerState.toUpperCase()}
              tone={
                arbScannerState === 'connected'
                  ? 'positive'
                  : arbScannerState === 'reconnecting'
                    ? 'warning'
                    : 'negative'
              }
            />
          </div>
          <div className="grid grid-cols-2 gap-3 text-xs">
            <div className="rounded-lg bg-[#0b1222] border border-slate-800 p-3">
              <p className="text-slate-500">Latest Block / Routes</p>
              <p className="mt-1 font-mono text-slate-100">
                {arbLastBlock ? `#${arbLastBlock.toLocaleString()}` : '—'} · {arbRows.length} routes
              </p>
            </div>
            <div className="rounded-lg bg-[#0b1222] border border-slate-800 p-3">
              <p className="text-slate-500">Best Current Spread</p>
              <p
                className={`mt-1 font-mono font-semibold ${
                  bestRoute && (bestRoute.netUsdc ?? 0) > 0 ? 'text-emerald-400' : 'text-slate-200'
                }`}
              >
                {bestRoute ? fmtUsdSigned(bestRoute.netUsdc, 4) : '—'}
              </p>
            </div>
          </div>
          <div className="flex items-center justify-between text-xs text-slate-400">
            <span className="inline-flex items-center gap-1.5">
              <FlaskConical className="w-3.5 h-3.5" />
              Auto Shadow: <strong className="text-slate-200">{shadowConfig.autoEnabled ? shadowMeta.schedulerState : 'stopped'}</strong> ({shadowMeta.schedulerCycles} cycles)
            </span>
            <span>Updated {fmtRelativeTime(arbLastSuccessAt)}</span>
          </div>
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              onClick={() => onNavigate('arbitrage')}
              className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg bg-[#141f35] hover:bg-[#1c2b48] border border-slate-700/80 text-xs font-medium text-slate-100"
            >
              Open Arbitrage Engine <ArrowRight className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={() => onNavigate('trade-history')}
              className="px-3 py-2 rounded-lg bg-[#141f35] hover:bg-[#1c2b48] border border-slate-700/80 text-xs font-medium text-slate-200"
            >
              View All Trades
            </button>
          </div>
        </Panel>
      </div>

      {/* Strategy Status Snapshot */}
      <Panel className="overflow-hidden">
        <div className="px-5 py-4 border-b border-slate-800/80 flex items-center justify-between">
          <h2 className="text-sm font-semibold text-slate-100 flex items-center gap-2">
            <Activity className="w-4 h-4 text-blue-400" />
            AI Strategy Portfolio Status
          </h2>
          <button
            type="button"
            onClick={() => onNavigate('strategy-lab')}
            className="text-xs text-blue-400 hover:text-blue-300 font-medium"
          >
            Manage Library
          </button>
        </div>
        <div className="grid grid-cols-1 md:grid-cols-3 divide-y md:divide-y-0 md:divide-x divide-slate-800/80">
          {(aiState?.strategies ?? []).slice(0, 3).map((s) => (
            <div key={s.id} className="p-4 text-xs space-y-2">
              <div className="flex items-start justify-between gap-2">
                <p className="font-semibold text-slate-100">{s.config.name}</p>
                <StatusBadge
                  label={s.status}
                  tone={
                    s.status === 'PAPER TRADING'
                      ? 'positive'
                      : s.status === 'VALIDATED'
                        ? 'info'
                        : s.status === 'TESTING'
                          ? 'warning'
                          : 'neutral'
                  }
                />
              </div>
              <p className="font-mono text-slate-400">
                {s.config.symbol} · {s.config.timeframe} · {s.config.direction}
              </p>
              <p className="text-slate-500">
                {s.lastBacktestSummary
                  ? `Last backtest: ${s.lastBacktestSummary.returnPct >= 0 ? '+' : ''}${s.lastBacktestSummary.returnPct.toFixed(2)}% over ${s.lastBacktestSummary.totalTrades} trades`
                  : 'Not backtested yet'}
              </p>
            </div>
          ))}
        </div>
      </Panel>
    </div>
  );
}
