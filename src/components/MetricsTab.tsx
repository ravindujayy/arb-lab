import { useMemo } from 'react';
import { Download } from 'lucide-react';
import {
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  Line,
  LineChart,
  ReferenceLine,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { PaperConfig, PaperTrade, ScanSample } from '../types';
import { average, downloadCsv, formatTime, formatWeth, formatWethPlain } from '../utils/format';

interface MetricsTabProps {
  paperConfig: PaperConfig;
  scans: ScanSample[];
  trades: PaperTrade[];
}

export function MetricsTab({ paperConfig, scans, trades }: MetricsTabProps) {
  const orderedTrades = useMemo(() => [...trades].reverse(), [trades]);

  const metrics = useMemo(() => {
    const scansRun = scans.length;
    const profitableScans = scans.filter((s) => s.hadOpportunity).length;
    const pctScansProfitable = scansRun > 0 ? (profitableScans / scansRun) * 100 : null;
    const avgGas = average(
      scans.map((s) => s.gasCostWeth).filter((v): v is number => v !== null)
    );

    let bestTrade: number | null = null;
    let worstTrade: number | null = null;
    for (const t of trades) {
      if (bestTrade === null || t.realisedNetWeth > bestTrade) bestTrade = t.realisedNetWeth;
      if (worstTrade === null || t.realisedNetWeth < worstTrade) worstTrade = t.realisedNetWeth;
    }

    return { scansRun, profitableScans, pctScansProfitable, avgGas, bestTrade, worstTrade };
  }, [scans, trades]);

  const balanceSeries = useMemo(() => {
    const points = [
      {
        label: 'Start',
        balance: Number(paperConfig.startingBalanceWeth.toFixed(6)),
      },
    ];
    for (const t of orderedTrades) {
      points.push({
        label: formatTime(t.timestamp),
        balance: Number(t.runningBalanceWeth.toFixed(6)),
      });
    }
    return points;
  }, [orderedTrades, paperConfig.startingBalanceWeth]);

  const histogramData = useMemo(() => {
    if (orderedTrades.length === 0) return [];
    const values = orderedTrades.map((t) => t.realisedNetWeth);
    const min = Math.min(...values);
    const max = Math.max(...values);

    if (min === max) {
      return [
        {
          bucket: formatWeth(min, 5),
          count: values.length,
          positive: min >= 0,
        },
      ];
    }

    const binCount = Math.min(8, Math.max(4, Math.ceil(Math.sqrt(values.length))));
    const width = (max - min) / binCount;
    const bins = Array.from({ length: binCount }, (_, i) => {
      const lo = min + i * width;
      const hi = lo + width;
      const mid = (lo + hi) / 2;
      return {
        lo,
        hi,
        bucket: `${lo.toFixed(4)}`,
        rangeLabel: `${lo.toFixed(5)} to ${hi.toFixed(5)} WETH`,
        count: 0,
        positive: mid >= 0,
      };
    });

    for (const v of values) {
      const idx = Math.min(binCount - 1, Math.floor((v - min) / width));
      bins[idx].count += 1;
    }
    return bins;
  }, [orderedTrades]);

  const handleDownloadFullLog = () => {
    const headers = [
      'record_type',
      'source',
      'timestamp_iso',
      'block_number',
      'trigger',
      'direction_label',
      'buy_pool',
      'sell_pool',
      'size_weth',
      'tier_a',
      'tier_b',
      'buy_price_usdc',
      'sell_price_usdc',
      'gross_weth',
      'gross_usdc',
      'uni_trading_fees_usdc',
      'balancer_fee_pct',
      'balancer_fee_usdc',
      'gas_cost_weth',
      'gas_cost_usdc',
      'slippage_usdc',
      'total_est_costs_usdc',
      'buffers_weth',
      'estimated_net_weth',
      'estimated_net_usdc',
      'net_profit_pct',
      'realised_net_weth',
      'realised_net_usdc',
      'running_balance_weth',
      'scan_or_requote_latency_ms',
      'quote_age_ms',
      'confidence',
      'status',
      'note',
    ];

    const rows: unknown[][] = [];

    for (const scan of [...scans].reverse()) {
      for (const r of scan.rows) {
        rows.push([
          'SCAN_QUOTE',
          'scanner',
          new Date(r.timestamp).toISOString(),
          r.blockNumber,
          r.trigger,
          r.directionLabel,
          r.buyPoolFee,
          r.sellPoolFee,
          r.sizeWeth,
          r.tierA,
          r.tierB,
          r.buyPriceUsdc ?? '',
          r.sellPriceUsdc ?? '',
          r.grossWeth ?? '',
          r.grossUsdc ?? '',
          r.uniTradingFeesUsdc ?? '',
          r.flashLoanFeePct ?? '',
          r.flashLoanFeeUsdc ?? '',
          r.gasCostWeth ?? '',
          r.gasCostUsdc ?? '',
          r.slippageBufferUsdc ?? '',
          r.totalEstimatedCostsUsdc ?? '',
          r.buffersTotalWeth ?? '',
          r.netWeth ?? '',
          r.netUsdc ?? '',
          r.netProfitPct ?? '',
          '',
          '',
          '',
          r.scanLatencyMs,
          r.quoteAgeMs,
          r.confidence,
          r.status,
          r.reason ?? '',
        ]);
      }
    }

    for (const t of orderedTrades) {
      rows.push([
        'PAPER_TRADE',
        t.source,
        new Date(t.timestamp).toISOString(),
        t.blockExecuted ?? t.blockDetected,
        t.source === 'manual-simulate' ? 'manual_simulate' : 'delayed_requote',
        t.directionLabel ?? '',
        t.tierB,
        t.tierA,
        t.sizeWeth,
        t.tierA,
        t.tierB,
        '',
        '',
        '',
        '',
        '',
        '',
        '',
        t.gasChargedWeth,
        '',
        '',
        '',
        '',
        t.estimatedNetWeth,
        t.estimatedNetUsdc ?? '',
        '',
        t.realisedNetWeth,
        t.realisedNetUsdc ?? '',
        t.runningBalanceWeth,
        t.requoteLatencyMs,
        '',
        '',
        t.status,
        t.note,
      ]);
    }

    const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
    downloadCsv(`arb-lab-full-log-${stamp}.csv`, headers, rows);
  };

  const hasCsvData = scans.length > 0 || trades.length > 0;

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4 pb-5 border-b border-slate-200">
        <div>
          <h2 className="text-lg font-semibold text-slate-900">Metrics &amp; Export</h2>
          <p className="text-sm text-slate-600 mt-1">
            Performance statistics built strictly from real Arbitrum One scan logs and simulated paper trades.
          </p>
        </div>

        <button
          type="button"
          onClick={handleDownloadFullLog}
          disabled={!hasCsvData}
          className="inline-flex items-center gap-2 px-4 py-2.5 text-xs font-semibold text-white bg-slate-900 hover:bg-slate-800 disabled:opacity-40 rounded-md transition-colors whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600"
        >
          <Download className="w-3.5 h-3.5" aria-hidden="true" />
          Download full CSV log
        </button>
      </div>

      {/* KPI Strip */}
      <div className="bg-white border border-slate-200 rounded-lg grid grid-cols-2 lg:grid-cols-5 divide-y lg:divide-y-0 divide-x divide-slate-100">
        <div className="p-4">
          <p className="text-xs text-slate-500">Scans run</p>
          <p className="text-2xl font-semibold font-mono tabular-nums text-slate-900 mt-1">
            {metrics.scansRun}
          </p>
        </div>
        <div className="p-4">
          <p className="text-xs text-slate-500">Profitable scans</p>
          <p className="text-2xl font-semibold font-mono tabular-nums text-slate-900 mt-1">
            {metrics.pctScansProfitable !== null ? `${metrics.pctScansProfitable.toFixed(1)}%` : '—'}
          </p>
          <p className="text-[11px] font-mono tabular-nums text-slate-500 mt-0.5">
            {metrics.profitableScans} of {metrics.scansRun} after all costs
          </p>
        </div>
        <div className="p-4">
          <p className="text-xs text-slate-500">Average gas cost</p>
          <p className="text-xl font-semibold font-mono tabular-nums text-slate-900 mt-1">
            {metrics.avgGas !== null ? formatWethPlain(metrics.avgGas, 6) : '—'}
            {metrics.avgGas !== null && (
              <span className="text-[11px] font-normal text-slate-500 ml-1">WETH</span>
            )}
          </p>
        </div>
        <div className="p-4">
          <p className="text-xs text-slate-500">Best trade (sim)</p>
          <p className="text-xl font-semibold font-mono tabular-nums text-emerald-700 mt-1">
            {metrics.bestTrade !== null ? formatWeth(metrics.bestTrade, 6) : '—'}
          </p>
        </div>
        <div className="p-4">
          <p className="text-xs text-slate-500">Worst trade (sim)</p>
          <p className="text-xl font-semibold font-mono tabular-nums text-red-700 mt-1">
            {metrics.worstTrade !== null ? formatWeth(metrics.worstTrade, 6) : '—'}
          </p>
        </div>
      </div>

      {/* Charts */}
      <div className="grid grid-cols-1 xl:grid-cols-2 gap-6">
        <div className="bg-white border border-slate-200 rounded-lg p-5">
          <div className="mb-4">
            <h3 className="text-sm font-semibold text-slate-900">Simulated Balance Over Time</h3>
            <p className="text-xs text-slate-500 mt-0.5">
              Paper balance in WETH across auto re-quotes and manual simulated trades
            </p>
          </div>
          <div className="h-72 w-full">
            <ResponsiveContainer width="100%" height="100%">
              <LineChart data={balanceSeries} margin={{ top: 10, right: 16, bottom: 10, left: 6 }}>
                <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" />
                <XAxis
                  dataKey="label"
                  tick={{ fontSize: 11, fill: '#64748b' }}
                  stroke="#cbd5e1"
                />
                <YAxis
                  domain={['auto', 'auto']}
                  tick={{ fontSize: 11, fill: '#64748b' }}
                  stroke="#cbd5e1"
                  width={68}
                  tickFormatter={(v: number) => v.toFixed(4)}
                />
                <Tooltip
                  formatter={(value) => [`${Number(value).toFixed(6)} WETH`, 'Balance']}
                  contentStyle={{
                    borderRadius: 6,
                    border: '1px solid #cbd5e1',
                    fontSize: 12,
                  }}
                />
                <ReferenceLine
                  y={paperConfig.startingBalanceWeth}
                  stroke="#94a3b8"
                  strokeDasharray="4 4"
                />
                <Line
                  type="monotone"
                  dataKey="balance"
                  stroke="#1d4ed8"
                  strokeWidth={2}
                  dot={{ r: 3, fill: '#1d4ed8' }}
                  activeDot={{ r: 5 }}
                />
              </LineChart>
            </ResponsiveContainer>
          </div>
          {orderedTrades.length === 0 && (
            <p className="text-xs text-slate-500 mt-2">
              Showing baseline starting balance ({paperConfig.startingBalanceWeth.toFixed(4)} WETH).
              Points appear automatically as paper trades complete.
            </p>
          )}
        </div>

        <div className="bg-white border border-slate-200 rounded-lg p-5">
          <div className="mb-4">
            <h3 className="text-sm font-semibold text-slate-900">Net Profit Distribution per Trade</h3>
            <p className="text-xs text-slate-500 mt-0.5">
              Histogram of simulated realised net outcome (WETH)
            </p>
          </div>
          {histogramData.length === 0 ? (
            <div className="h-72 flex items-center justify-center border border-dashed border-slate-200 rounded-md text-center px-6">
              <div>
                <p className="text-sm font-medium text-slate-700">No trade distribution yet</p>
                <p className="text-xs text-slate-500 mt-1">
                  Once simulated trades execute after delayed re-quotes, profit and loss buckets will plot here.
                </p>
              </div>
            </div>
          ) : (
            <div className="h-72 w-full">
              <ResponsiveContainer width="100%" height="100%">
                <BarChart data={histogramData} margin={{ top: 10, right: 16, bottom: 10, left: 0 }}>
                  <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" />
                  <XAxis
                    dataKey="bucket"
                    tick={{ fontSize: 11, fill: '#64748b' }}
                    stroke="#cbd5e1"
                  />
                  <YAxis
                    allowDecimals={false}
                    tick={{ fontSize: 11, fill: '#64748b' }}
                    stroke="#cbd5e1"
                    width={40}
                  />
                  <Tooltip
                    formatter={(value) => [value, 'Trades']}
                    contentStyle={{
                      borderRadius: 6,
                      border: '1px solid #cbd5e1',
                      fontSize: 12,
                    }}
                  />
                  <Bar dataKey="count" radius={[4, 4, 0, 0]}>
                    {histogramData.map((entry, idx) => (
                      <Cell
                        key={`cell-${idx}`}
                        fill={entry.positive ? '#16a34a' : '#dc2626'}
                      />
                    ))}
                  </Bar>
                </BarChart>
              </ResponsiveContainer>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
