import { AlertTriangle, Download, Pause, Play, RotateCcw } from 'lucide-react';
import type { BotRpcMode, LocalBotMeta, PaperConfig, PaperTrade } from '../types';
import { formatDateTime, formatWeth, formatWethPlain } from '../utils/format';
import { Collapsible, KpiCard, PageHeader, Panel, StatusBadge, fmtUsdSigned } from './ui';

export interface PaperStats {
  currentBalanceWeth: number;
  realisedTotalWeth: number;
  realisedTotalUsdc: number | null;
  dailyLossWeth: number;
  consecutiveFailures: number;
  totalTrades: number;
  wins: number;
  losses: number;
  winRatePct: number | null;
  maxDrawdownWeth: number;
  maxDrawdownUsdc: number | null;
  maxDrawdownPct: number;
  validScanCount: number;
  opportunityCount: number;
  rpcErrorCount: number;
  quoteFailureCount: number;
  pendingRequotes: number;
  survival1Pct: number | null;
  survival1Count: number;
  survival1Sample: number;
  survival2Pct: number | null;
  survival2Count: number;
  survival2Sample: number;
  survival3Pct: number | null;
  survival3Count: number;
  survival3Sample: number;
  paperDaysElapsed: number;
  avgEstimatedWeth: number | null;
  avgRealisedWeth: number | null;
  avgRealisedUsdc: number | null;
  bestTradeWeth: number | null;
  bestTradeUsdc: number | null;
  worstTradeWeth: number | null;
  worstTradeUsdc: number | null;
}

interface PaperTabProps {
  config: PaperConfig;
  stats: PaperStats;
  trades: PaperTrade[];
  isScannerRunning: boolean;
  botMeta: LocalBotMeta;
  hasServerRpc: boolean;
  onChangeConfig: (next: PaperConfig) => void;
  onChangeBotConfig: (patch: { intervalMs?: number; rpcMode?: BotRpcMode }) => void;
  onStartValidation: () => void;
  onStopValidation: () => void;
  onResetPaper: () => void;
}

function exportPaperCsv(trades: PaperTrade[]) {
  const header = [
    'timestamp',
    'direction',
    'size_weth',
    'status',
    'source',
    'estimated_net_weth',
    'realised_net_weth',
    'realised_net_usdc',
    'gas_charged_weth',
    'running_balance_weth',
    'note',
  ];
  const lines = trades.map((t) => [
    new Date(t.timestamp).toISOString(),
    `"${t.directionLabel ?? `${t.tierA} -> ${t.tierB}`}"`,
    t.sizeWeth,
    t.status,
    t.source,
    t.estimatedNetWeth,
    t.realisedNetWeth,
    t.realisedNetUsdc ?? '',
    t.gasChargedWeth,
    t.runningBalanceWeth,
    `"${t.note.replace(/"/g, '""')}"`,
  ]);
  const csv = [header.join(','), ...lines.map((l) => l.join(','))].join('\n');
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `arb-lab-paper-trades-${Date.now()}.csv`;
  a.click();
  URL.revokeObjectURL(url);
}

const inputCls =
  'w-full px-3 py-2 text-xs font-mono tabular-nums bg-[#090e1a] border border-slate-700/80 rounded-lg text-slate-100 focus:outline-none focus:border-blue-500 focus:ring-1 focus:ring-blue-500';

export function PaperTab({
  config,
  stats,
  trades,
  isScannerRunning,
  botMeta,
  onChangeConfig,
  onStartValidation,
  onStopValidation,
  onResetPaper,
}: PaperTabProps) {
  const update = <K extends keyof PaperConfig>(key: K, value: PaperConfig[K]) => {
    onChangeConfig({ ...config, [key]: value });
  };

  const isValidationRunning =
    (botMeta.botRunning || (Boolean(config.validationActive) && isScannerRunning)) &&
    !config.paused;

  return (
    <div className="space-y-6">
      <PageHeader
        title="Paper Trading"
        subtitle="Dedicated virtual account tracking paper trades only. Shadow Execution simulations are stored separately and never mixed into these totals."
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <StatusBadge
              label={isValidationRunning ? 'RUNNING' : 'STOPPED'}
              tone={isValidationRunning ? 'positive' : 'neutral'}
            />
            <button
              type="button"
              onClick={isValidationRunning ? onStopValidation : onStartValidation}
              className={`inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold rounded-lg transition-colors whitespace-nowrap ${
                isValidationRunning
                  ? 'bg-[#141f35] border border-slate-700 text-slate-100 hover:bg-[#1a2844]'
                  : 'bg-blue-600 text-white hover:bg-blue-500'
              }`}
            >
              {isValidationRunning ? (
                <>
                  <Pause className="w-3.5 h-3.5" aria-hidden="true" />
                  Stop Paper Validation
                </>
              ) : (
                <>
                  <Play className="w-3.5 h-3.5" aria-hidden="true" />
                  Start Paper Validation
                </>
              )}
            </button>
            <button
              type="button"
              disabled={trades.length === 0}
              onClick={() => exportPaperCsv(trades)}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-slate-200 bg-[#141f35] border border-slate-700 hover:bg-[#1a2844] disabled:opacity-40 rounded-lg transition-colors whitespace-nowrap"
            >
              <Download className="w-3.5 h-3.5" aria-hidden="true" />
              Export CSV
            </button>
            <button
              type="button"
              onClick={onResetPaper}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-slate-300 bg-[#141f35] border border-slate-700 hover:bg-[#1a2844] rounded-lg transition-colors whitespace-nowrap"
            >
              <RotateCcw className="w-3.5 h-3.5" aria-hidden="true" />
              Reset
            </button>
          </div>
        }
      />

      {config.paused && config.pauseReason && (
        <div
          role="alert"
          className="bg-amber-500/10 border border-amber-500/25 rounded-xl px-4 py-3 flex items-start gap-2.5 text-xs text-amber-200"
        >
          <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" aria-hidden="true" />
          <div>
            <p className="font-semibold">Paper Trading Paused</p>
            <p className="text-amber-200/85 mt-0.5">{config.pauseReason}</p>
          </div>
        </div>
      )}

      {/* Strictly separate Paper KPI cards */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-4">
        <KpiCard
          label="Paper Balance"
          value={`${formatWethPlain(stats.currentBalanceWeth, 4)} WETH`}
          meta={`Starting balance: ${config.startingBalanceWeth} WETH`}
        />
        <KpiCard
          label="Paper P&L"
          value={
            stats.totalTrades === 0
              ? '—'
              : stats.realisedTotalUsdc !== null
                ? fmtUsdSigned(stats.realisedTotalUsdc, 2)
                : `${formatWeth(stats.realisedTotalWeth, 6)} WETH`
          }
          meta={`${formatWeth(stats.realisedTotalWeth, 6)} WETH net`}
          tone={
            stats.totalTrades === 0
              ? 'neutral'
              : stats.realisedTotalWeth > 0
                ? 'positive'
                : 'negative'
          }
        />
        <KpiCard
          label="Paper Trades"
          value={String(stats.totalTrades)}
          meta="Stored separately from Shadow"
        />
        <KpiCard
          label="Profitable"
          value={String(stats.wins)}
          tone={stats.wins > 0 ? 'positive' : 'neutral'}
        />
        <KpiCard
          label="Unprofitable"
          value={String(stats.losses)}
          tone={stats.losses > 0 ? 'negative' : 'neutral'}
        />
      </div>

      {/* Trade History Table */}
      <Panel className="overflow-hidden">
        <div className="px-5 py-4 border-b border-slate-800/80 flex items-center justify-between gap-4">
          <div>
            <h2 className="text-sm font-semibold text-slate-100">Paper Trade History</h2>
            <p className="text-xs text-slate-400 mt-0.5">
              Virtual trades recorded only after fresh quote verification.
            </p>
          </div>
          <span className="text-xs font-mono tabular-nums text-slate-500">
            {trades.length} trade{trades.length === 1 ? '' : 's'}
          </span>
        </div>

        <div className="overflow-x-auto thin-scrollbar">
          <table className="w-full text-xs">
            <thead>
              <tr className="border-b border-slate-800/80 text-slate-400 text-[11px] bg-[#0b1222]">
                <th className="py-3 px-4 text-left font-medium whitespace-nowrap">Time</th>
                <th className="py-3 px-4 text-left font-medium whitespace-nowrap">Route</th>
                <th className="py-3 px-3 text-left font-medium whitespace-nowrap">Outcome</th>
                <th className="py-3 px-3 text-right font-medium whitespace-nowrap">Est. Net</th>
                <th className="py-3 px-3 text-right font-medium whitespace-nowrap">Realised Net</th>
                <th className="py-3 px-4 text-right font-medium whitespace-nowrap">Balance</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/60">
              {trades.length === 0 ? (
                <tr>
                  <td colSpan={6} className="py-14 px-4 text-center">
                    <p className="text-sm font-medium text-slate-200">
                      No paper trades recorded yet. Shadow Execution simulations are stored separately.
                    </p>
                    <p className="text-xs text-slate-500 mt-1.5 max-w-md mx-auto">
                      Genuine profitable opportunities after fees are rare on Arbitrum One. Keep the
                      scanner running or manually simulate a row from Live Scanner.
                    </p>
                  </td>
                </tr>
              ) : (
                trades.map((trade) => (
                  <tr key={trade.id} className="hover:bg-[#141f35]/70 transition-colors">
                    <td className="py-3 px-4 font-mono tabular-nums text-slate-300 whitespace-nowrap">
                      {formatDateTime(trade.timestamp)}
                    </td>
                    <td className="py-3 px-4 text-slate-200 whitespace-nowrap">
                      {trade.sizeWeth} WETH · {trade.directionLabel ?? `${trade.tierA} → ${trade.tierB}`}
                    </td>
                    <td className="py-3 px-3 whitespace-nowrap">
                      <StatusBadge
                        label={trade.status === 'SUCCESS' ? 'PROFITABLE' : 'UNPROFITABLE'}
                        tone={trade.status === 'SUCCESS' ? 'positive' : 'negative'}
                      />
                    </td>
                    <td className="py-3 px-3 text-right font-mono tabular-nums text-slate-400 whitespace-nowrap">
                      {formatWeth(trade.estimatedNetWeth, 6)}
                    </td>
                    <td
                      className={`py-3 px-3 text-right font-mono tabular-nums font-semibold whitespace-nowrap ${
                        trade.realisedNetWeth > 0 ? 'text-emerald-400' : 'text-rose-400'
                      }`}
                    >
                      {formatWeth(trade.realisedNetWeth, 6)}
                    </td>
                    <td className="py-3 px-4 text-right font-mono tabular-nums text-slate-200 whitespace-nowrap">
                      {formatWethPlain(trade.runningBalanceWeth, 4)}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </Panel>

      {/* Collapsible Paper Account Controls */}
      <Collapsible
        title="Paper Account Settings & Backup"
        subtitle="Adjust starting virtual balance, automatic safety pause limits, and download local JSON backup."
      >
        <div className="p-5 space-y-4">
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
            <label className="block space-y-1.5 text-xs">
              <span className="text-slate-300 font-medium">Starting Balance (WETH)</span>
              <input
                type="number"
                min={0.01}
                step={0.1}
                value={config.startingBalanceWeth}
                onChange={(e) =>
                  update('startingBalanceWeth', Math.max(0.01, Number(e.target.value) || 0.01))
                }
                className={inputCls}
              />
            </label>
            <label className="block space-y-1.5 text-xs">
              <span className="text-slate-300 font-medium">Max Daily Loss (WETH)</span>
              <input
                type="number"
                min={0.0005}
                step={0.005}
                value={config.maxLossPerDayWeth}
                onChange={(e) =>
                  update('maxLossPerDayWeth', Math.max(0.0005, Number(e.target.value) || 0.0005))
                }
                className={inputCls}
              />
            </label>
            <label className="block space-y-1.5 text-xs">
              <span className="text-slate-300 font-medium">Max Consecutive Failures</span>
              <input
                type="number"
                min={1}
                step={1}
                value={config.maxConsecutiveFailures}
                onChange={(e) =>
                  update('maxConsecutiveFailures', Math.max(1, Math.round(Number(e.target.value) || 1)))
                }
                className={inputCls}
              />
            </label>
            <label className="block space-y-1.5 text-xs">
              <span className="text-slate-300 font-medium">Min Auto Net Profit (USDC)</span>
              <input
                type="number"
                min={0}
                step={0.25}
                value={config.minAutoNetProfitUsdc}
                onChange={(e) =>
                  update('minAutoNetProfitUsdc', Math.max(0, Number(e.target.value) || 0))
                }
                className={inputCls}
              />
            </label>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-4 pt-3 border-t border-slate-800/80">
            <label className="flex items-center gap-2.5 text-xs text-slate-300 cursor-pointer">
              <input
                type="checkbox"
                checked={Boolean(config.autoPaperEnabled)}
                onChange={(e) => update('autoPaperEnabled', e.target.checked)}
                className="h-4 w-4 rounded border-slate-600 bg-[#090e1a] text-blue-500"
              />
              <span>Automatically record paper trades when fresh quotes clear all costs</span>
            </label>

            <a
              href="/api/bot/export"
              download
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-[#afddff] hover:text-blue-200 transition-colors"
            >
              <Download className="w-3.5 h-3.5" aria-hidden="true" />
              Download Local JSON Backup
            </a>
          </div>
        </div>
      </Collapsible>
    </div>
  );
}
