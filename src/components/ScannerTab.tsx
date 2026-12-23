import { useEffect, useMemo, useState } from 'react';
import {
  AlertCircle,
  ArrowUpDown,
  Download,
  FlaskConical,
  Pause,
  Play,
  RefreshCw,
  X,
} from 'lucide-react';
import {
  FRESH_QUOTE_THRESHOLD_MS,
  STALE_QUOTE_THRESHOLD_MS,
} from '../services/arbitrumScanner';
import type {
  ArbSettings,
  BlockConsistencyInfo,
  ConnectionMode,
  OpportunityHistoryEntry,
  PoolSnapshot,
  QuoteRow,
  RpcTestResult,
  ScanSample,
  VerifiedDexPool,
} from '../types';
import {
  formatFeeTier,
  formatGwei,
  formatPct,
  formatTime,
  formatUsdc,
  formatUsdcSigned,
  formatWeth,
  formatWethPlain,
} from '../utils/format';
import { MarketDiscoveryPanel } from './MarketDiscoveryPanel';
import {
  Collapsible,
  InfoTip,
  KpiCard,
  PageHeader,
  Panel,
  StatusBadge,
  fmtRelativeTime,
  fmtUsdSigned,
} from './ui';

interface ScannerTabProps {
  settings: ArbSettings;
  connectionMode: ConnectionMode;
  isRunning: boolean;
  isScanning: boolean;
  isTestingRpc: boolean;
  rpcTestResult: RpcTestResult | null;
  verifiedChainId: number | null;
  failedScanCount: number;
  lastError: string | null;
  wsNote: string | null;
  lastBlock: number | null;
  lastGasGwei: number | null;
  lastTrigger: string | null;
  lastSuccessAt: number | null;
  poolSnapshots: PoolSnapshot[];
  discoveredPools: VerifiedDexPool[];
  blockConsistency: BlockConsistencyInfo | null;
  balancerFeePct: number | null;
  refEthPriceUsdc: number | null;
  optimalSizeWeth: number | null;
  scans: ScanSample[];
  latestRows: QuoteRow[];
  opportunityHistory: OpportunityHistoryEntry[];
  simulatedRowIds: Set<string>;
  onToggleRun: () => void;
  onManualScan: () => void;
  onTestRpc: () => void;
  onSimulateTrade: (row: QuoteRow) => void;
  onOpenSettings: () => void;
}

type SortKey = 'net' | 'gross' | 'costs' | 'size';

function exportRowsCsv(rows: QuoteRow[]) {
  const header = [
    'timestamp',
    'buy_dex',
    'sell_dex',
    'size_weth',
    'profit_before_costs_usdc',
    'estimated_costs_usdc',
    'net_usdc',
    'net_pct',
    'status',
    'block_number',
  ];
  const lines = rows.map((r) => [
    new Date(r.timestamp).toISOString(),
    `"${r.buyPoolLabel ?? r.buyDex ?? r.buyPoolFee}"`,
    `"${r.sellPoolLabel ?? r.sellDex ?? r.sellPoolFee}"`,
    r.sizeWeth,
    r.grossUsdc ?? '',
    r.totalEstimatedCostsUsdc ?? '',
    r.netUsdc ?? '',
    r.netProfitPct ?? '',
    `"${r.status}"`,
    r.blockNumber,
  ]);
  const csv = [header.join(','), ...lines.map((l) => l.join(','))].join('\n');
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `arb-lab-scanner-${Date.now()}.csv`;
  a.click();
  URL.revokeObjectURL(url);
}

export function ScannerTab({
  settings,
  connectionMode,
  isRunning,
  isScanning,
  lastError,
  wsNote,
  lastBlock,
  lastGasGwei,
  lastSuccessAt,
  discoveredPools,
  blockConsistency,
  refEthPriceUsdc,
  latestRows,
  simulatedRowIds,
  onToggleRun,
  onManualScan,
  onSimulateTrade,
}: ScannerTabProps) {
  const [sortKey, setSortKey] = useState<SortKey>('net');
  const [sortDesc, setSortDesc] = useState(true);
  const [showAll, setShowAll] = useState(false);
  const [selectedRowId, setSelectedRowId] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    const id = window.setInterval(() => setNowMs(Date.now()), 2000);
    return () => window.clearInterval(id);
  }, []);

  const dataAgeMs = lastSuccessAt !== null ? Math.max(0, nowMs - lastSuccessAt) : null;
  const isDataFresh = dataAgeMs !== null && dataAgeMs <= FRESH_QUOTE_THRESHOLD_MS;
  const isDataStale = dataAgeMs !== null && dataAgeMs > STALE_QUOTE_THRESHOLD_MS;
  const freshnessLabel =
    dataAgeMs === null
      ? 'No data'
      : isDataFresh
        ? `Fresh · ${(dataAgeMs / 1000).toFixed(0)}s`
        : isDataStale
          ? `Stale · ${(dataAgeMs / 1000).toFixed(0)}s`
          : `Aging · ${(dataAgeMs / 1000).toFixed(0)}s`;
  const freshnessTone =
    dataAgeMs === null ? 'neutral' : isDataFresh ? 'positive' : isDataStale ? 'negative' : 'warning';

  const summary = useMemo(() => {
    const valid = latestRows.filter((r) => r.netUsdc !== null && Number.isFinite(r.netUsdc));
    const sorted = [...valid].sort((a, b) => (b.netUsdc ?? -Infinity) - (a.netUsdc ?? -Infinity));
    const best = sorted[0] ?? null;
    const sortedNetValues = valid.map((r) => r.netUsdc as number).sort((a, b) => a - b);
    const medianNet =
      sortedNetValues.length === 0
        ? null
        : sortedNetValues.length % 2 === 1
          ? sortedNetValues[Math.floor(sortedNetValues.length / 2)]
          : (sortedNetValues[sortedNetValues.length / 2 - 1] +
              sortedNetValues[sortedNetValues.length / 2]) /
            2;
    const profitableCount = latestRows.filter((r) => {
      const stale =
        nowMs - r.timestamp > STALE_QUOTE_THRESHOLD_MS ||
        r.quoteAgeMs > STALE_QUOTE_THRESHOLD_MS;
      return !stale && r.status === 'PROFITABLE (ESTIMATED)';
    }).length;
    const includedPools = discoveredPools.filter((p) => p.included).length;
    return { best, medianNet, profitableCount, includedPools, totalRoutes: latestRows.length };
  }, [latestRows, discoveredPools, nowMs]);

  const sortedRows = useMemo(() => {
    const copy = [...latestRows];
    copy.sort((a, b) => {
      const val = (r: QuoteRow) => {
        if (sortKey === 'gross') return r.grossUsdc;
        if (sortKey === 'costs') return r.totalEstimatedCostsUsdc;
        if (sortKey === 'size') return r.sizeWeth;
        return r.netUsdc;
      };
      const av = val(a);
      const bv = val(b);
      if (av === null && bv === null) return 0;
      if (av === null) return 1;
      if (bv === null) return -1;
      return sortDesc ? bv - av : av - bv;
    });
    return showAll ? copy : copy.slice(0, 12);
  }, [latestRows, sortKey, sortDesc, showAll]);

  const selectedRow = useMemo(
    () => latestRows.find((r) => r.id === selectedRowId) ?? null,
    [latestRows, selectedRowId]
  );

  const toggleSort = (key: SortKey) => {
    if (sortKey === key) setSortDesc((d) => !d);
    else {
      setSortKey(key);
      setSortDesc(key !== 'costs');
    }
  };

  return (
    <div className="space-y-6">
      <PageHeader
        title="Live Scanner"
        subtitle="Real-time price comparison across qualified Arbitrum One WETH/USDC pools. Estimates only — no transactions are executed."
        actions={
          <>
            <button
              type="button"
              onClick={onToggleRun}
              className={`inline-flex items-center gap-2 px-4 py-2 text-xs font-semibold rounded-lg transition-colors whitespace-nowrap ${
                isRunning
                  ? 'bg-[#141f35] border border-slate-700 text-slate-100 hover:bg-[#1a2844]'
                  : 'bg-blue-600 text-white hover:bg-blue-500'
              }`}
            >
              {isRunning ? (
                <>
                  <Pause className="w-3.5 h-3.5" aria-hidden="true" />
                  Pause Scanner
                </>
              ) : (
                <>
                  <Play className="w-3.5 h-3.5" aria-hidden="true" />
                  Resume Scanner
                </>
              )}
            </button>
            <button
              type="button"
              onClick={onManualScan}
              disabled={isScanning}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-slate-200 bg-[#141f35] border border-slate-700 hover:bg-[#1a2844] disabled:opacity-50 rounded-lg transition-colors whitespace-nowrap"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${isScanning ? 'animate-spin' : ''}`} aria-hidden="true" />
              Refresh Now
            </button>
            {latestRows.length > 0 && (
              <button
                type="button"
                onClick={() => exportRowsCsv(latestRows)}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-slate-200 bg-[#141f35] border border-slate-700 hover:bg-[#1a2844] rounded-lg transition-colors whitespace-nowrap"
              >
                <Download className="w-3.5 h-3.5" aria-hidden="true" />
                Export CSV
              </button>
            )}
          </>
        }
      />

      {lastError && (
        <div
          role="alert"
          className="bg-rose-500/10 border border-rose-500/25 rounded-xl px-4 py-3 flex items-start gap-2.5 text-xs text-rose-200"
        >
          <AlertCircle className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" aria-hidden="true" />
          <div>
            <p className="font-semibold">Unable to fetch fresh market prices</p>
            <p className="text-rose-300/90 mt-0.5">{lastError}</p>
          </div>
        </div>
      )}

      {wsNote && !lastError && (
        <div className="bg-[#0f1729] border border-slate-800/80 rounded-xl px-4 py-2.5 text-xs text-slate-400">
          {wsNote}
        </div>
      )}

      {/* Compact KPI summary */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        <KpiCard
          label="Best Net Estimate (Scanner)"
          value={fmtUsdSigned(summary.best?.netUsdc ?? null, 4)}
          meta={
            summary.best
              ? `${summary.best.sizeWeth} WETH · ${summary.best.sellPoolLabel ?? summary.best.sellDex} → ${summary.best.buyPoolLabel ?? summary.best.buyDex}`
              : 'Waiting for scan'
          }
          tone={
            !summary.best || summary.best.netUsdc === null
              ? 'neutral'
              : summary.best.netUsdc > 0
                ? 'positive'
                : 'negative'
          }
          tooltip="Highest estimated profit or smallest loss after all known transaction costs."
        />
        <KpiCard
          label="Profitable Routes Right Now"
          value={String(summary.profitableCount)}
          meta={`Out of ${summary.totalRoutes} evaluated routes`}
          tone={summary.profitableCount > 0 ? 'positive' : 'neutral'}
        />
        <KpiCard
          label="Median Estimated Net"
          value={fmtUsdSigned(summary.medianNet, 4)}
          meta="Middle net result across valid routes (less affected by outliers)"
          tone={
            summary.medianNet === null
              ? 'neutral'
              : summary.medianNet > 0
                ? 'positive'
                : 'negative'
          }
        />
        <KpiCard
          label="Data Freshness"
          value={lastBlock ? `#${lastBlock.toLocaleString('en-US')}` : '—'}
          meta={`${freshnessLabel} · ${lastGasGwei !== null ? `${formatGwei(lastGasGwei)} gwei` : 'Gas N/A'} · ${refEthPriceUsdc !== null ? `ETH $${formatUsdc(refEthPriceUsdc)}` : ''}`}
          tone={freshnessTone === 'positive' ? 'positive' : freshnessTone === 'negative' ? 'negative' : 'neutral'}
        />
      </div>

      {/* Plain-English status line when nothing is profitable */}
      {summary.totalRoutes > 0 && summary.profitableCount === 0 && !lastError && (
        <Panel className="px-5 py-3.5 text-xs text-slate-300 flex flex-wrap items-center justify-between gap-2">
          <span>
            No routes currently clear all fees and estimated transaction costs. Showing the closest
            available opportunities sorted from best to worst.
          </span>
          <StatusBadge label="NO PROFITABLE ROUTE" tone="neutral" />
        </Panel>
      )}

      {/* Sortable Best Opportunities Table */}
      <Panel className="overflow-hidden">
        <div className="px-5 py-4 border-b border-slate-800/80 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
          <div>
            <h2 className="text-sm font-semibold text-slate-100">
              {showAll ? `All Evaluated Routes (${latestRows.length})` : 'Best Available Opportunities'}
            </h2>
            <p className="text-xs text-slate-400 mt-0.5">
              Scanner estimates only ({connectionMode === 'ws' ? 'live WebSocket' : 'auto-polling'}).
              Click any row to view the full cost breakdown.
            </p>
          </div>
          {latestRows.length > 12 && (
            <button
              type="button"
              onClick={() => setShowAll((s) => !s)}
              className="text-xs font-medium text-[#afddff] hover:text-blue-200 transition-colors self-start sm:self-auto whitespace-nowrap"
            >
              {showAll ? 'Show top 12 only' : `Show all ${latestRows.length} routes`}
            </button>
          )}
        </div>

        <div className="overflow-x-auto thin-scrollbar">
          <table className="w-full text-xs">
            <thead>
              <tr className="border-b border-slate-800/80 text-slate-400 text-[11px] bg-[#0b1222]">
                <th className="py-3 px-4 text-left font-medium whitespace-nowrap">Buy DEX</th>
                <th className="py-3 px-4 text-left font-medium whitespace-nowrap">Sell DEX</th>
                <th className="py-3 px-3 text-right font-medium whitespace-nowrap">
                  <button
                    type="button"
                    onClick={() => toggleSort('size')}
                    className="inline-flex items-center gap-1 hover:text-slate-200"
                  >
                    Trade Size
                    <ArrowUpDown className="w-3 h-3" aria-hidden="true" />
                  </button>
                </th>
                <th className="py-3 px-3 text-right font-medium whitespace-nowrap">
                  <button
                    type="button"
                    onClick={() => toggleSort('gross')}
                    className="inline-flex items-center gap-1 hover:text-slate-200"
                  >
                    Profit Before Costs
                    <ArrowUpDown className="w-3 h-3" aria-hidden="true" />
                  </button>
                </th>
                <th className="py-3 px-3 text-right font-medium whitespace-nowrap">
                  <button
                    type="button"
                    onClick={() => toggleSort('costs')}
                    className="inline-flex items-center gap-1 hover:text-slate-200"
                  >
                    Est. Tx Costs
                    <ArrowUpDown className="w-3 h-3" aria-hidden="true" />
                  </button>
                </th>
                <th className="py-3 px-3 text-right font-medium whitespace-nowrap">
                  <button
                    type="button"
                    onClick={() => toggleSort('net')}
                    className="inline-flex items-center gap-1 hover:text-slate-200"
                  >
                    Est. Net P&amp;L
                    <ArrowUpDown className="w-3 h-3" aria-hidden="true" />
                  </button>
                </th>
                <th className="py-3 px-4 text-left font-medium whitespace-nowrap">Status</th>
                <th className="py-3 px-3 text-left font-medium whitespace-nowrap">Freshness</th>
                <th className="py-3 px-4 text-right font-medium whitespace-nowrap">Action</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/60">
              {sortedRows.length === 0 ? (
                <tr>
                  <td colSpan={9} className="py-12 px-4 text-center text-slate-400">
                    {lastError
                      ? 'Market prices are unavailable due to a network error.'
                      : isScanning
                        ? 'Scanning Arbitrum One pools…'
                        : 'No routes evaluated yet. Click Refresh Now to fetch live prices.'}
                  </td>
                </tr>
              ) : (
                sortedRows.map((row) => {
                  const rowIsStale =
                    nowMs - row.timestamp > STALE_QUOTE_THRESHOLD_MS ||
                    row.quoteAgeMs > STALE_QUOTE_THRESHOLD_MS;
                  const isProfitable =
                    !rowIsStale && row.status === 'PROFITABLE (ESTIMATED)';
                  const alreadySimulated = simulatedRowIds.has(row.id);
                  const canSimulate =
                    !alreadySimulated &&
                    !rowIsStale &&
                    row.netWeth !== null &&
                    row.blockNumber > 0 &&
                    row.status !== 'INSUFFICIENT DATA' &&
                    row.status !== 'RPC ERROR';
                  const isSelected = selectedRowId === row.id;

                  return (
                    <tr
                      key={row.id}
                      onClick={() => setSelectedRowId(isSelected ? null : row.id)}
                      className={`cursor-pointer transition-colors ${
                        isSelected ? 'bg-[#182540]' : 'hover:bg-[#141f35]/70'
                      }`}
                    >
                      <td className="py-3 px-4 text-slate-200 whitespace-nowrap font-medium">
                        {row.buyPoolLabel ?? `${row.buyDex ?? 'Pool'} (${formatFeeTier(row.buyPoolFee)})`}
                      </td>
                      <td className="py-3 px-4 text-slate-200 whitespace-nowrap font-medium">
                        {row.sellPoolLabel ?? `${row.sellDex ?? 'Pool'} (${formatFeeTier(row.sellPoolFee)})`}
                      </td>
                      <td className="py-3 px-3 text-right font-mono tabular-nums text-slate-200 whitespace-nowrap">
                        {row.sizeWeth} WETH
                      </td>
                      <td
                        className={`py-3 px-3 text-right font-mono tabular-nums whitespace-nowrap ${
                          row.grossUsdc === null
                            ? 'text-slate-500'
                            : row.grossUsdc > 0
                              ? 'text-emerald-400'
                              : 'text-slate-300'
                        }`}
                      >
                        {formatUsdcSigned(row.grossUsdc)}
                      </td>
                      <td className="py-3 px-3 text-right font-mono tabular-nums text-slate-400 whitespace-nowrap">
                        {row.totalEstimatedCostsUsdc !== null
                          ? `$${formatUsdc(row.totalEstimatedCostsUsdc)}`
                          : '—'}
                      </td>
                      <td
                        className={`py-3 px-3 text-right font-mono tabular-nums font-semibold whitespace-nowrap ${
                          row.netUsdc === null
                            ? 'text-slate-500'
                            : isProfitable
                              ? 'text-emerald-400'
                              : row.netUsdc < 0
                                ? 'text-rose-400'
                                : 'text-slate-200'
                        }`}
                      >
                        {formatUsdcSigned(row.netUsdc)}
                      </td>
                      <td className="py-3 px-4 whitespace-nowrap">
                        {isProfitable ? (
                          <StatusBadge label="PROFITABLE (EST.)" tone="positive" />
                        ) : row.status === 'RPC ERROR' ? (
                          <StatusBadge label="ERROR" tone="negative" />
                        ) : row.status === 'INSUFFICIENT DATA' || rowIsStale ? (
                          <StatusBadge label="STALE / INCOMPLETE" tone="warning" />
                        ) : (
                          <StatusBadge label="BELOW COST" tone="neutral" />
                        )}
                      </td>
                      <td className="py-3 px-3 font-mono tabular-nums text-slate-400 whitespace-nowrap">
                        {fmtRelativeTime(row.timestamp)}
                      </td>
                      <td
                        className="py-3 px-4 text-right whitespace-nowrap"
                        onClick={(e) => e.stopPropagation()}
                      >
                        <button
                          type="button"
                          disabled={!canSimulate}
                          onClick={() => onSimulateTrade(row)}
                          className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-[11px] font-semibold text-slate-100 bg-[#182540] border border-slate-700 hover:bg-[#1f3052] disabled:opacity-40 disabled:cursor-not-allowed rounded-md transition-colors"
                        >
                          <FlaskConical className="w-3 h-3" aria-hidden="true" />
                          {alreadySimulated ? 'Simulated' : 'Simulate'}
                        </button>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </Panel>

      {/* Selected Route Breakdown */}
      {selectedRow && (
        <Panel className="p-5 space-y-4">
          <div className="flex items-start justify-between gap-4 pb-3 border-b border-slate-800/80">
            <div>
              <h3 className="text-sm font-semibold text-slate-100">
                Route Cost Breakdown · {selectedRow.directionLabel}
              </h3>
              <p className="text-xs text-slate-400 mt-0.5 font-mono tabular-nums">
                {selectedRow.sizeWeth} WETH · Block #{selectedRow.blockNumber.toLocaleString()} · Updated{' '}
                {formatTime(selectedRow.timestamp)}
              </p>
            </div>
            <button
              type="button"
              onClick={() => setSelectedRowId(null)}
              className="p-1.5 rounded-lg text-slate-400 hover:text-slate-100 hover:bg-[#182540]"
              aria-label="Close breakdown"
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-3 gap-6 text-xs">
            <div className="space-y-2">
              <p className="font-semibold text-slate-200">Swap Steps</p>
              <Row label="Borrowed WETH" value={`${selectedRow.sizeWeth.toFixed(6)} WETH`} />
              <Row
                label="USDC from first swap"
                value={selectedRow.usdcOut !== null ? `$${formatUsdc(selectedRow.usdcOut)}` : '—'}
              />
              <Row
                label="WETH from second swap"
                value={
                  selectedRow.wethOut !== null
                    ? `${formatWethPlain(selectedRow.wethOut, 6)} WETH`
                    : '—'
                }
              />
              <Row
                label="Profit before costs"
                value={formatUsdcSigned(selectedRow.grossUsdc)}
                tooltip="Exchange swap fees are already deducted inside the quoted output."
              />
            </div>

            <div className="space-y-2">
              <p className="font-semibold text-slate-200">Estimated Transaction Costs</p>
              <Row
                label="Flash-loan fee"
                value={
                  selectedRow.flashLoanFeeUsdc !== null
                    ? `$${formatUsdc(selectedRow.flashLoanFeeUsdc)}`
                    : '—'
                }
              />
              <Row
                label={`Network fee (${(selectedRow.gasUnitsUsed ?? settings.gasUnits).toLocaleString()} units)`}
                value={
                  selectedRow.gasCostUsdc !== null ? `$${formatUsdc(selectedRow.gasCostUsdc)}` : '—'
                }
              />
              <Row
                label={`Slippage reserve (${settings.slippageBufferPct}%)`}
                value={
                  selectedRow.slippageBufferUsdc !== null
                    ? `$${formatUsdc(selectedRow.slippageBufferUsdc)}`
                    : '—'
                }
              />
              <Row
                label="Total estimated costs"
                value={
                  selectedRow.totalEstimatedCostsUsdc !== null
                    ? `$${formatUsdc(selectedRow.totalEstimatedCostsUsdc)}`
                    : '—'
                }
              />
            </div>

            <div className="space-y-2">
              <p className="font-semibold text-slate-200">Estimated Net Result</p>
              <p
                className={`text-2xl font-semibold font-mono tabular-nums ${
                  selectedRow.netUsdc === null
                    ? 'text-slate-500'
                    : selectedRow.netUsdc > 0
                      ? 'text-emerald-400'
                      : 'text-rose-400'
                }`}
              >
                {formatUsdcSigned(selectedRow.netUsdc)}
              </p>
              <p className="font-mono tabular-nums text-slate-400">
                {formatWeth(selectedRow.netWeth, 6)} WETH ({formatPct(selectedRow.netProfitPct, 3)})
              </p>
              <p className="text-[11px] text-slate-500 pt-1">
                {selectedRow.confidenceNote}
              </p>
            </div>
          </div>
        </Panel>
      )}

      {/* Collapsible Market Discovery (all 18 pools) */}
      <Collapsible
        title="Market Discovery"
        subtitle="Inspect all discovered Arbitrum One pools, liquidity thresholds, and qualification status."
        badge={
          <StatusBadge
            label={`${summary.includedPools} / ${discoveredPools.length} QUALIFIED`}
            tone="info"
          />
        }
      >
        <MarketDiscoveryPanel
          discoveredPools={discoveredPools}
          blockConsistency={blockConsistency}
        />
      </Collapsible>
    </div>
  );
}

function Row({
  label,
  value,
  tooltip,
}: {
  label: string;
  value: string;
  tooltip?: string;
}) {
  return (
    <div className="flex items-center justify-between gap-3">
      <span className="text-slate-400 inline-flex items-center gap-1">
        {label}
        {tooltip && <InfoTip text={tooltip} />}
      </span>
      <span className="font-mono tabular-nums text-slate-100">{value}</span>
    </div>
  );
}
