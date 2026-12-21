import { useMemo } from 'react';
import {
  Bar,
  BarChart,
  CartesianGrid,
  Legend,
  Line,
  LineChart,
  ReferenceLine,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { Download } from 'lucide-react';
import {
  OpportunityHistoryEntry,
  QuoteRow,
  ScanSample,
  TerminalOpportunityStatus,
} from '../types';
import {
  downloadCsv,
  formatDateTime,
  formatFeeTier,
  formatTime,
  formatUsdc,
  formatUsdcSigned,
} from '../utils/format';
import { evaluateScanProfitability } from '../utils/opportunityLogic';

interface LivePnlPanelProps {
  latestRows: QuoteRow[];
  scans: ScanSample[];
  opportunityHistory: OpportunityHistoryEntry[];
  lastError: string | null;
  lastSuccessAt: number | null;
  freshnessLabel: string;
  freshnessClass: string;
  nowMs: number;
}

function terminalStatusStyles(status: TerminalOpportunityStatus): {
  container: string;
  dot: string;
  text: string;
} {
  switch (status) {
    case 'PROFITABLE OPPORTUNITY DETECTED':
      return {
        container: 'bg-emerald-50 border-emerald-200',
        dot: 'bg-emerald-600',
        text: 'text-emerald-900',
      };
    case 'RPC ERROR':
      return {
        container: 'bg-red-50 border-red-200',
        dot: 'bg-red-600',
        text: 'text-red-900',
      };
    case 'INSUFFICIENT DATA':
      return {
        container: 'bg-amber-50 border-amber-200',
        dot: 'bg-amber-600',
        text: 'text-amber-950',
      };
    case 'NOT PROFITABLE':
      return {
        container: 'bg-slate-50 border-slate-200',
        dot: 'bg-slate-500',
        text: 'text-slate-900',
      };
    default:
      return {
        container: 'bg-slate-50 border-slate-200',
        dot: 'bg-slate-400',
        text: 'text-slate-800',
      };
  }
}

function usdcToneClass(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return 'text-slate-500';
  if (value > 0) return 'text-emerald-700';
  if (value < 0) return 'text-red-700';
  return 'text-slate-900';
}

function historyStatusClass(status: OpportunityHistoryEntry['status']): string {
  switch (status) {
    case 'PROFITABLE (ESTIMATED)':
      return 'text-emerald-700 font-semibold';
    case 'RPC ERROR':
      return 'text-red-700 font-semibold';
    case 'INSUFFICIENT DATA':
      return 'text-amber-800 font-medium';
    default:
      return 'text-slate-600';
  }
}

export function LivePnlPanel({
  latestRows,
  scans,
  opportunityHistory,
  lastError,
  lastSuccessAt,
  freshnessLabel,
  freshnessClass,
  nowMs,
}: LivePnlPanelProps) {
  const summary = useMemo(
    () =>
      evaluateScanProfitability(latestRows, {
        hasRpcError: Boolean(lastError),
        lastSuccessAt,
        nowMs,
      }),
    [latestRows, lastError, lastSuccessAt, nowMs]
  );

  // Derive chart series strictly from real recorded scanner samples (never fabricated)
  const chartData = useMemo(() => {
    return [...scans]
      .reverse()
      .slice(-80)
      .map((s) => {
        const computed = evaluateScanProfitability(s.rows, {
          hasRpcError: false,
          lastSuccessAt: s.timestamp,
          nowMs: s.timestamp,
        });
        return {
          time: formatTime(s.timestamp),
          block: s.blockNumber,
          bestNetUsdc:
            s.bestNetUsdc !== null && Number.isFinite(s.bestNetUsdc)
              ? Number(s.bestNetUsdc.toFixed(2))
              : computed.bestNetUsdc !== null
                ? Number(computed.bestNetUsdc.toFixed(2))
                : null,
          avgNetUsdc:
            typeof s.avgNetUsdc === 'number' && Number.isFinite(s.avgNetUsdc)
              ? Number(s.avgNetUsdc.toFixed(2))
              : computed.avgNetUsdc !== null
                ? Number(computed.avgNetUsdc.toFixed(2))
                : null,
          profitableCount:
            typeof s.profitableCount === 'number'
              ? s.profitableCount
              : computed.profitableCount,
          unprofitableCount:
            typeof s.unprofitableCount === 'number'
              ? s.unprofitableCount
              : computed.unprofitableCount,
        };
      });
  }, [scans]);

  const statusStyle = terminalStatusStyles(summary.terminalStatus);
  const visibleHistory = opportunityHistory.slice(0, 100);

  const handleExportCsv = () => {
    const headers = [
      'Timestamp',
      'Block Number',
      'Direction',
      'Buy Pool',
      'Sell Pool',
      'Trade Size (WETH)',
      'Gross Profit (USDC)',
      'Total Estimated Costs (USDC)',
      'Estimated Net Profit (USDC)',
      'Status',
    ];
    const rows = opportunityHistory.map((e) => [
      new Date(e.timestamp).toISOString(),
      e.blockNumber,
      e.directionLabel,
      `${e.buyPoolFee} (${formatFeeTier(e.buyPoolFee)})`,
      `${e.sellPoolFee} (${formatFeeTier(e.sellPoolFee)})`,
      e.sizeWeth,
      e.grossUsdc !== null ? e.grossUsdc.toFixed(4) : '',
      e.totalEstimatedCostsUsdc !== null ? e.totalEstimatedCostsUsdc.toFixed(4) : '',
      e.netUsdc !== null ? e.netUsdc.toFixed(4) : '',
      e.status,
    ]);
    downloadCsv(
      `arb-lab-opportunity-history-${new Date().toISOString().slice(0, 10)}.csv`,
      headers,
      rows
    );
  };

  return (
    <section aria-label="Live Profit and Loss Monitoring Dashboard" className="space-y-5">
      {/* 1. Live Scanner Profitability Panel */}
      <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
        <div className="px-5 py-3.5 border-b border-slate-200 flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-sm font-semibold text-slate-900">
              Live Scanner Profitability Panel
            </h2>
            <p className="text-xs text-slate-500 mt-0.5">
              Estimated route profitability from live Arbitrum One scans — separate from actual
              simulated paper trading P&amp;L (see Paper Trading tab).
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs font-mono tabular-nums text-slate-600">
            <span>
              Last scan:{' '}
              <strong className="text-slate-900">
                {lastSuccessAt ? formatTime(lastSuccessAt) : '—'}
              </strong>
            </span>
            <span aria-hidden="true" className="text-slate-300">·</span>
            <span className={freshnessClass}>{freshnessLabel}</span>
          </div>
        </div>

        {/* Clear Opportunity Status Banner */}
        <div
          className={`px-5 py-3 border-b border-slate-200 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2 ${statusStyle.container}`}
        >
          <div className="flex items-start gap-2.5 min-w-0">
            <span
              className={`w-2.5 h-2.5 rounded-full shrink-0 mt-1 ${statusStyle.dot}`}
              aria-hidden="true"
            />
            <div className="min-w-0">
              <p className={`text-xs font-bold tracking-wide font-mono ${statusStyle.text}`}>
                {summary.terminalStatus}
              </p>
              <p className="text-xs text-slate-700 mt-0.5">{summary.headlineNote}</p>
            </div>
          </div>
        </div>

        {/* Core Profitability KPIs */}
        <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-5 divide-y md:divide-y-0 divide-x divide-slate-100 border-b border-slate-100">
          <div className="p-4">
            <p className="text-xs text-slate-500">Best est. route</p>
            {summary.bestRoute ? (
              <>
                <p className="text-sm font-semibold font-mono tabular-nums text-slate-900 mt-1 truncate">
                  {summary.bestRoute.sizeWeth} WETH
                </p>
                <p className="text-[11px] font-mono text-slate-600 mt-0.5 truncate" title={summary.bestRoute.directionLabel}>
                  Buy {formatFeeTier(summary.bestRoute.buyPoolFee)} → Sell{' '}
                  {formatFeeTier(summary.bestRoute.sellPoolFee)}
                </p>
              </>
            ) : (
              <p className="text-sm font-mono text-slate-400 mt-1">—</p>
            )}
          </div>

          <div className="p-4">
            <p className="text-xs text-slate-500">Best est. gross profit</p>
            <p
              className={`text-xl font-semibold font-mono tabular-nums mt-1 ${usdcToneClass(
                summary.bestGrossUsdc
              )}`}
            >
              {summary.bestGrossUsdc !== null ? formatUsdcSigned(summary.bestGrossUsdc) : '—'}
            </p>
            <p className="text-[11px] text-slate-500 mt-0.5">After DEX swap fees</p>
          </div>

          <div className="p-4">
            <p className="text-xs text-slate-500">Best est. net profit</p>
            <p
              className={`text-xl font-semibold font-mono tabular-nums mt-1 ${usdcToneClass(
                summary.bestNetUsdc
              )}`}
            >
              {summary.bestNetUsdc !== null ? formatUsdcSigned(summary.bestNetUsdc) : '—'}
            </p>
            <p className="text-[11px] text-slate-500 mt-0.5">After all est. costs</p>
          </div>

          <div className="p-4">
            <p className="text-xs text-slate-500">Worst est. net result</p>
            <p
              className={`text-xl font-semibold font-mono tabular-nums mt-1 ${usdcToneClass(
                summary.worstNetUsdc
              )}`}
            >
              {summary.worstNetUsdc !== null ? formatUsdcSigned(summary.worstNetUsdc) : '—'}
            </p>
            <p className="text-[11px] text-slate-500 mt-0.5">Across valid routes</p>
          </div>

          <div className="p-4">
            <p className="text-xs text-slate-500">Average est. net result</p>
            <p
              className={`text-xl font-semibold font-mono tabular-nums mt-1 ${usdcToneClass(
                summary.avgNetUsdc
              )}`}
            >
              {summary.avgNetUsdc !== null ? formatUsdcSigned(summary.avgNetUsdc) : '—'}
            </p>
            <p className="text-[11px] text-slate-500 mt-0.5">Mean of valid routes</p>
          </div>
        </div>

        {/* Route Breakdown Counts */}
        <div className="grid grid-cols-2 md:grid-cols-4 divide-y md:divide-y-0 divide-x divide-slate-100 bg-slate-50/50">
          <div className="px-4 py-3 flex items-center justify-between gap-2">
            <span className="text-xs text-slate-600">Profitable routes</span>
            <span
              className={`text-sm font-semibold font-mono tabular-nums ${
                summary.profitableCount > 0 ? 'text-emerald-700' : 'text-slate-900'
              }`}
            >
              {summary.profitableCount}
            </span>
          </div>

          <div className="px-4 py-3 flex items-center justify-between gap-2">
            <span className="text-xs text-slate-600">Unprofitable routes</span>
            <span
              className={`text-sm font-semibold font-mono tabular-nums ${
                summary.unprofitableCount > 0 ? 'text-red-700' : 'text-slate-900'
              }`}
            >
              {summary.unprofitableCount}
            </span>
          </div>

          <div className="px-4 py-3 flex items-center justify-between gap-2">
            <span className="text-xs text-slate-600">Insufficient data</span>
            <span
              className={`text-sm font-semibold font-mono tabular-nums ${
                summary.insufficientCount > 0 ? 'text-amber-800' : 'text-slate-900'
              }`}
            >
              {summary.insufficientCount}
            </span>
          </div>

          <div className="px-4 py-3 flex items-center justify-between gap-2">
            <span className="text-xs text-slate-600">Total routes evaluated</span>
            <span className="text-sm font-semibold font-mono tabular-nums text-slate-900">
              {summary.totalEvaluated}
            </span>
          </div>
        </div>
      </div>

      {/* 2. Live Estimated P&L Charts */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <div className="bg-white border border-slate-200 rounded-lg p-5">
          <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
            <div>
              <h3 className="text-sm font-semibold text-slate-900">
                Estimated Net Profit Over Time (USDC)
              </h3>
              <p className="text-xs text-slate-500 mt-0.5">
                Best and average estimated net profit per real scanner observation
              </p>
            </div>
            <span className="text-[11px] font-mono tabular-nums text-slate-500">
              {chartData.length} scan{chartData.length === 1 ? '' : 's'}
            </span>
          </div>

          {chartData.length === 0 ? (
            <div className="h-[220px] flex flex-col items-center justify-center border border-dashed border-slate-200 rounded-md text-center px-4">
              <p className="text-xs font-medium text-slate-700">No scanner observations yet</p>
              <p className="text-[11px] text-slate-500 mt-1 max-w-xs">
                Charts plot actual Arbitrum One scan snapshots only. Historical data is never
                fabricated.
              </p>
            </div>
          ) : (
            <div className="h-[220px] w-full">
              <ResponsiveContainer width="100%" height="100%">
                <LineChart data={chartData} margin={{ top: 8, right: 12, left: 0, bottom: 0 }}>
                  <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" />
                  <XAxis
                    dataKey="time"
                    tick={{ fontSize: 10, fill: '#64748b' }}
                    minTickGap={24}
                  />
                  <YAxis
                    tick={{ fontSize: 10, fill: '#64748b' }}
                    width={52}
                    tickFormatter={(v) => `$${v}`}
                  />
                  <Tooltip
                    contentStyle={{
                      fontSize: '12px',
                      borderRadius: '6px',
                      border: '1px solid #cbd5e1',
                    }}
                    formatter={(value: unknown, name: unknown) => {
                      const num = typeof value === 'number' ? value : Number(value);
                      const label =
                        name === 'bestNetUsdc'
                          ? 'Best est. net'
                          : 'Avg est. net';
                      return [Number.isFinite(num) ? formatUsdcSigned(num) : '—', label];
                    }}
                  />
                  <Legend
                    wrapperStyle={{ fontSize: '11px' }}
                    formatter={(value) =>
                      value === 'bestNetUsdc' ? 'Best est. net' : 'Avg est. net'
                    }
                  />
                  <ReferenceLine y={0} stroke="#94a3b8" strokeDasharray="4 4" />
                  <Line
                    type="monotone"
                    dataKey="bestNetUsdc"
                    stroke="#047857"
                    strokeWidth={2}
                    dot={false}
                    connectNulls
                    isAnimationActive={false}
                  />
                  <Line
                    type="monotone"
                    dataKey="avgNetUsdc"
                    stroke="#475569"
                    strokeWidth={1.75}
                    strokeDasharray="4 2"
                    dot={false}
                    connectNulls
                    isAnimationActive={false}
                  />
                </LineChart>
              </ResponsiveContainer>
            </div>
          )}
        </div>

        <div className="bg-white border border-slate-200 rounded-lg p-5">
          <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
            <div>
              <h3 className="text-sm font-semibold text-slate-900">
                Profitable vs Unprofitable Routes Over Time
              </h3>
              <p className="text-xs text-slate-500 mt-0.5">
                Live route counts evaluated per verified scan
              </p>
            </div>
            <span className="text-[11px] font-mono tabular-nums text-slate-500">
              Max 80 recent scans
            </span>
          </div>

          {chartData.length === 0 ? (
            <div className="h-[220px] flex flex-col items-center justify-center border border-dashed border-slate-200 rounded-md text-center px-4">
              <p className="text-xs font-medium text-slate-700">Waiting for scan history</p>
              <p className="text-[11px] text-slate-500 mt-1 max-w-xs">
                Bars appear as real on-chain scans complete.
              </p>
            </div>
          ) : (
            <div className="h-[220px] w-full">
              <ResponsiveContainer width="100%" height="100%">
                <BarChart data={chartData} margin={{ top: 8, right: 12, left: 0, bottom: 0 }}>
                  <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" />
                  <XAxis
                    dataKey="time"
                    tick={{ fontSize: 10, fill: '#64748b' }}
                    minTickGap={24}
                  />
                  <YAxis
                    tick={{ fontSize: 10, fill: '#64748b' }}
                    width={36}
                    allowDecimals={false}
                  />
                  <Tooltip
                    contentStyle={{
                      fontSize: '12px',
                      borderRadius: '6px',
                      border: '1px solid #cbd5e1',
                    }}
                    formatter={(value: unknown, name: unknown) => [
                      String(value),
                      name === 'profitableCount' ? 'Profitable' : 'Unprofitable',
                    ]}
                  />
                  <Legend
                    wrapperStyle={{ fontSize: '11px' }}
                    formatter={(value) =>
                      value === 'profitableCount' ? 'Profitable' : 'Unprofitable'
                    }
                  />
                  <Bar
                    dataKey="profitableCount"
                    stackId="routes"
                    fill="#047857"
                    isAnimationActive={false}
                  />
                  <Bar
                    dataKey="unprofitableCount"
                    stackId="routes"
                    fill="#b91c1c"
                    isAnimationActive={false}
                  />
                </BarChart>
              </ResponsiveContainer>
            </div>
          )}
        </div>
      </div>

      {/* 3. Opportunity History Table + CSV Export */}
      <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
        <div className="px-5 py-3.5 border-b border-slate-200 flex flex-wrap items-center justify-between gap-3">
          <div>
            <h3 className="text-sm font-semibold text-slate-900">Opportunity History</h3>
            <p className="text-xs text-slate-500 mt-0.5">
              Deduplicated real scanner observations (all profitable opportunities, plus the best
              evaluated route per block when none qualify).
            </p>
          </div>
          <div className="flex items-center gap-3 shrink-0">
            <span className="text-xs font-mono tabular-nums text-slate-500">
              {opportunityHistory.length} record{opportunityHistory.length === 1 ? '' : 's'}
              {opportunityHistory.length > visibleHistory.length
                ? ` (showing latest ${visibleHistory.length})`
                : ''}
            </span>
            <button
              type="button"
              onClick={handleExportCsv}
              disabled={opportunityHistory.length === 0}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-800 bg-white border border-slate-200 rounded-md hover:bg-slate-50 disabled:opacity-45 disabled:cursor-not-allowed transition-colors whitespace-nowrap"
            >
              <Download className="w-3.5 h-3.5" aria-hidden="true" />
              Export CSV
            </button>
          </div>
        </div>

        <div className="overflow-x-auto thin-scrollbar">
          <table className="w-full text-xs border-collapse">
            <thead>
              <tr className="bg-slate-50 border-b border-slate-200 text-slate-600">
                <th className="py-2.5 px-3 text-left font-medium whitespace-nowrap">Timestamp</th>
                <th className="py-2.5 px-3 text-right font-medium whitespace-nowrap">Block</th>
                <th className="py-2.5 px-3 text-left font-medium whitespace-nowrap">Direction</th>
                <th className="py-2.5 px-3 text-left font-medium whitespace-nowrap">Buy Pool</th>
                <th className="py-2.5 px-3 text-left font-medium whitespace-nowrap">Sell Pool</th>
                <th className="py-2.5 px-3 text-right font-medium whitespace-nowrap">Size (WETH)</th>
                <th className="py-2.5 px-3 text-right font-medium whitespace-nowrap">Gross Profit</th>
                <th className="py-2.5 px-3 text-right font-medium whitespace-nowrap">Est. Costs</th>
                <th className="py-2.5 px-3 text-right font-medium whitespace-nowrap">Est. Net</th>
                <th className="py-2.5 px-3 text-left font-medium whitespace-nowrap">Status</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {visibleHistory.length === 0 ? (
                <tr>
                  <td colSpan={10} className="py-10 px-4 text-center text-slate-500">
                    <p className="text-sm font-medium text-slate-700">No opportunity observations yet</p>
                    <p className="text-xs text-slate-500 mt-1">
                      Observations populate automatically as live Arbitrum One scans succeed.
                    </p>
                  </td>
                </tr>
              ) : (
                visibleHistory.map((entry) => (
                  <tr key={entry.id} className="hover:bg-slate-50 transition-colors">
                    <td className="py-2 px-3 font-mono tabular-nums text-slate-700 whitespace-nowrap">
                      {formatDateTime(entry.timestamp)}
                    </td>
                    <td className="py-2 px-3 font-mono tabular-nums text-right text-slate-700 whitespace-nowrap">
                      #{entry.blockNumber.toLocaleString('en-US')}
                    </td>
                    <td className="py-2 px-3 text-slate-800 whitespace-nowrap">
                      {entry.directionLabel}
                    </td>
                    <td className="py-2 px-3 font-mono tabular-nums text-slate-700 whitespace-nowrap">
                      {formatFeeTier(entry.buyPoolFee)}
                    </td>
                    <td className="py-2 px-3 font-mono tabular-nums text-slate-700 whitespace-nowrap">
                      {formatFeeTier(entry.sellPoolFee)}
                    </td>
                    <td className="py-2 px-3 font-mono tabular-nums text-right text-slate-900 whitespace-nowrap">
                      {entry.sizeWeth}
                    </td>
                    <td
                      className={`py-2 px-3 font-mono tabular-nums text-right whitespace-nowrap ${usdcToneClass(
                        entry.grossUsdc
                      )}`}
                    >
                      {entry.grossUsdc !== null ? formatUsdcSigned(entry.grossUsdc) : '—'}
                    </td>
                    <td className="py-2 px-3 font-mono tabular-nums text-right text-slate-700 whitespace-nowrap">
                      {entry.totalEstimatedCostsUsdc !== null
                        ? `$${formatUsdc(entry.totalEstimatedCostsUsdc)}`
                        : '—'}
                    </td>
                    <td
                      className={`py-2 px-3 font-mono tabular-nums text-right font-semibold whitespace-nowrap ${usdcToneClass(
                        entry.netUsdc
                      )}`}
                    >
                      {entry.netUsdc !== null ? formatUsdcSigned(entry.netUsdc) : '—'}
                    </td>
                    <td className={`py-2 px-3 whitespace-nowrap ${historyStatusClass(entry.status)}`}>
                      {entry.status}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>
    </section>
  );
}
