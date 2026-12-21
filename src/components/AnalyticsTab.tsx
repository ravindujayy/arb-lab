import { useMemo, useState } from 'react';
import {
  Area,
  AreaChart,
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  ReferenceLine,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import type { PaperConfig, PaperTrade, ShadowSimulationResult } from '../types';
import { formatWeth, formatWethPlain } from '../utils/format';
import {
  KpiCard,
  PageHeader,
  Panel,
  StatusBadge,
  fmtUsdSigned,
  plainFailureLabel,
} from './ui';
import type { PaperStats } from './PaperTab';

type RangeKey = '24h' | '7d' | '30d' | 'all';

interface AnalyticsTabProps {
  shadowSimulations: ShadowSimulationResult[];
  paperTrades: PaperTrade[];
  paperConfig: PaperConfig;
  paperStats: PaperStats;
}

const RANGE_OPTIONS: { key: RangeKey; label: string; ms: number | null }[] = [
  { key: '24h', label: '24h', ms: 24 * 60 * 60 * 1000 },
  { key: '7d', label: '7d', ms: 7 * 24 * 60 * 60 * 1000 },
  { key: '30d', label: '30d', ms: 30 * 24 * 60 * 60 * 1000 },
  { key: 'all', label: 'All', ms: null },
];

function isValidShadow(s: ShadowSimulationResult): boolean {
  return (
    !s.isDeliberateTest &&
    (s.simulationStatus === 'SIMULATED_PROFITABLE' ||
      s.simulationStatus === 'SIMULATED_UNPROFITABLE') &&
    s.forkNetUsdc !== null &&
    Number.isFinite(s.forkNetUsdc)
  );
}

interface GroupedStat {
  label: string;
  total: number;
  wins: number;
  failures: number;
  avgNetUsdc: number | null;
  cumNetUsdc: number | null;
}

function groupSimulations(
  sims: ShadowSimulationResult[],
  keyFn: (s: ShadowSimulationResult) => string
): GroupedStat[] {
  const map = new Map<string, ShadowSimulationResult[]>();
  for (const s of sims) {
    const k = keyFn(s);
    const list = map.get(k);
    if (list) list.push(s);
    else map.set(k, [s]);
  }
  const rows: GroupedStat[] = [];
  for (const [label, list] of map.entries()) {
    const valid = list.filter(isValidShadow);
    const wins = valid.filter((s) => s.simulationStatus === 'SIMULATED_PROFITABLE').length;
    const failures = list.filter(
      (s) => s.simulationStatus === 'REVERTED' || s.simulationStatus === 'FAILED'
    ).length;
    const nets = valid.map((s) => s.forkNetUsdc as number);
    rows.push({
      label,
      total: list.length,
      wins,
      failures,
      avgNetUsdc: nets.length > 0 ? nets.reduce((a, b) => a + b, 0) / nets.length : null,
      cumNetUsdc: nets.length > 0 ? nets.reduce((a, b) => a + b, 0) : null,
    });
  }
  return rows.sort((a, b) => (b.avgNetUsdc ?? -Infinity) - (a.avgNetUsdc ?? -Infinity));
}

export function AnalyticsTab({
  shadowSimulations,
  paperTrades,
  paperConfig,
  paperStats,
}: AnalyticsTabProps) {
  const [range, setRange] = useState<RangeKey>('all');

  const cutoffMs = useMemo(() => {
    const opt = RANGE_OPTIONS.find((r) => r.key === range);
    return opt?.ms ? Date.now() - opt.ms : null;
  }, [range]);

  const filteredShadow = useMemo(() => {
    return shadowSimulations.filter((s) => {
      if (s.isDeliberateTest) return false;
      if (cutoffMs !== null && s.timestamp < cutoffMs) return false;
      return true;
    });
  }, [shadowSimulations, cutoffMs]);

  const filteredPaper = useMemo(() => {
    return paperTrades.filter((t) => {
      if (cutoffMs !== null && t.timestamp < cutoffMs) return false;
      return true;
    });
  }, [paperTrades, cutoffMs]);

  const shadowStats = useMemo(() => {
    const valid = filteredShadow
      .filter(isValidShadow)
      .sort((a, b) => a.timestamp - b.timestamp);

    const wins = valid.filter((s) => s.simulationStatus === 'SIMULATED_PROFITABLE').length;
    const winRatePct = valid.length > 0 ? (wins / valid.length) * 100 : null;
    const nets = valid.map((s) => s.forkNetUsdc as number);
    const totalNet = nets.length > 0 ? nets.reduce((a, b) => a + b, 0) : null;
    const avgNet = nets.length > 0 ? totalNet! / nets.length : null;
    const gasVals = valid
      .map((s) => s.measuredGasUsed ?? s.forkGasUsed)
      .filter((v): v is number => v !== null && Number.isFinite(v));
    const avgGas = gasVals.length > 0 ? gasVals.reduce((a, b) => a + b, 0) / gasVals.length : null;

    let cum = 0;
    const cumSeries = valid.map((s, idx) => {
      cum += s.forkNetUsdc ?? 0;
      return {
        index: idx + 1,
        time: new Date(s.timestamp).toLocaleTimeString([], {
          hour: '2-digit',
          minute: '2-digit',
        }),
        net: Number((s.forkNetUsdc ?? 0).toFixed(4)),
        cumulative: Number(cum.toFixed(4)),
        route: `${s.sellPoolLabel || s.sellDex} → ${s.buyPoolLabel || s.buyDex}`,
      };
    });

    const failureCounts = new Map<string, number>();
    for (const s of filteredShadow) {
      if (s.failureCategory && s.failureCategory !== 'NONE') {
        const label = plainFailureLabel(s.failureCategory);
        failureCounts.set(label, (failureCounts.get(label) ?? 0) + 1);
      }
    }
    const failures = Array.from(failureCounts.entries())
      .map(([reason, count]) => ({ reason, count }))
      .sort((a, b) => b.count - a.count);

    const byRoute = groupSimulations(
      filteredShadow,
      (s) => `${s.sellPoolLabel || s.sellDex} → ${s.buyPoolLabel || s.buyDex}`
    );
    const bySize = groupSimulations(filteredShadow, (s) => `${s.sizeWeth} WETH`).sort(
      (a, b) => parseFloat(a.label) - parseFloat(b.label)
    );

    return {
      total: filteredShadow.length,
      validCount: valid.length,
      wins,
      winRatePct,
      totalNet,
      avgNet,
      avgGas,
      cumSeries,
      failures,
      byRoute,
      bySize,
    };
  }, [filteredShadow]);

  const paperRangeStats = useMemo(() => {
    const wins = filteredPaper.filter((t) => t.status === 'SUCCESS').length;
    const losses = filteredPaper.length - wins;
    const netWeth = filteredPaper.reduce((sum, t) => sum + t.realisedNetWeth, 0);
    const usdcTrades = filteredPaper.filter(
      (t) => t.realisedNetUsdc !== null && Number.isFinite(t.realisedNetUsdc)
    );
    const netUsdc =
      usdcTrades.length > 0
        ? usdcTrades.reduce((sum, t) => sum + (t.realisedNetUsdc ?? 0), 0)
        : null;
    const equityCurve = [...filteredPaper]
      .sort((a, b) => a.timestamp - b.timestamp)
      .map((t) => ({
        time: new Date(t.timestamp).toLocaleTimeString([], {
          hour: '2-digit',
          minute: '2-digit',
        }),
        balance: Number(t.runningBalanceWeth.toFixed(6)),
      }));
    return { count: filteredPaper.length, wins, losses, netWeth, netUsdc, equityCurve };
  }, [filteredPaper]);

  return (
    <div className="space-y-8">
      <PageHeader
        title="Analytics"
        subtitle="Historical performance broken down by system. Shadow Execution simulations and Paper Trading records are never combined."
        actions={
          <div className="inline-flex items-center p-1 bg-[#0f1729] border border-slate-800/80 rounded-lg">
            {RANGE_OPTIONS.map((opt) => (
              <button
                key={opt.key}
                type="button"
                onClick={() => setRange(opt.key)}
                className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
                  range === opt.key
                    ? 'bg-[#1a2844] text-[#afddff]'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>
        }
      />

      {/* Section 1: Shadow Execution Performance */}
      <section className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-base font-semibold text-slate-100">
              Shadow Execution Performance
            </h2>
            <p className="text-xs text-slate-400 mt-0.5">
              Isolated atomic flash-loan simulations on Arbitrum One (test runs excluded).
            </p>
          </div>
          <StatusBadge label="SIMULATED DATA" tone="info" />
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-4">
          <KpiCard
            label="Win Rate (Shadow)"
            value={shadowStats.winRatePct !== null ? `${shadowStats.winRatePct.toFixed(1)}%` : '—'}
            meta={`${shadowStats.wins} profitable of ${shadowStats.validCount}`}
            tone={
              shadowStats.winRatePct === null
                ? 'neutral'
                : shadowStats.winRatePct > 0
                  ? 'positive'
                  : 'neutral'
            }
          />
          <KpiCard
            label="Cumulative Net P&L"
            value={fmtUsdSigned(shadowStats.totalNet, 4)}
            meta="Shadow simulations only"
            tone={
              shadowStats.totalNet === null
                ? 'neutral'
                : shadowStats.totalNet > 0
                  ? 'positive'
                  : 'negative'
            }
          />
          <KpiCard
            label="Average Net Result"
            value={fmtUsdSigned(shadowStats.avgNet, 4)}
            meta="Per completed simulation"
            tone={
              shadowStats.avgNet === null
                ? 'neutral'
                : shadowStats.avgNet > 0
                  ? 'positive'
                  : 'negative'
            }
          />
          <KpiCard
            label="Average Gas Used"
            value={shadowStats.avgGas !== null ? Math.round(shadowStats.avgGas).toLocaleString() : '—'}
            meta="Measured network gas units"
            tooltip="Average measured gas required to execute the full simulated flash-loan transaction."
          />
          <KpiCard
            label="Total Simulations"
            value={shadowStats.total.toLocaleString('en-US')}
            meta={`${shadowStats.total - shadowStats.validCount} reverted or failed`}
          />
        </div>

        <div className="grid grid-cols-1 xl:grid-cols-2 gap-4">
          <Panel className="p-5">
            <div className="mb-4">
              <h3 className="text-sm font-semibold text-slate-100">
                Cumulative Simulated Net P&amp;L (USDC)
              </h3>
              <p className="text-xs text-slate-400 mt-0.5">
                Running sum across completed Shadow Execution simulations.
              </p>
            </div>
            {shadowStats.cumSeries.length === 0 ? (
              <div className="h-60 flex items-center justify-center text-xs text-slate-500">
                No completed shadow simulations in this date range.
              </div>
            ) : (
              <div className="h-60 w-full">
                <ResponsiveContainer width="100%" height="100%">
                  <AreaChart data={shadowStats.cumSeries}>
                    <defs>
                      <linearGradient id="shadowCumGrad" x1="0" y1="0" x2="0" y2="1">
                        <stop offset="5%" stopColor="#60a5fa" stopOpacity={0.28} />
                        <stop offset="95%" stopColor="#60a5fa" stopOpacity={0} />
                      </linearGradient>
                    </defs>
                    <CartesianGrid strokeDasharray="3 3" stroke="#1e2c45" />
                    <XAxis
                      dataKey="time"
                      tick={{ fill: '#64748b', fontSize: 11 }}
                      axisLine={{ stroke: '#1e2c45' }}
                      tickLine={false}
                    />
                    <YAxis
                      tick={{ fill: '#64748b', fontSize: 11 }}
                      axisLine={false}
                      tickLine={false}
                      tickFormatter={(v) => `$${Number(v).toFixed(2)}`}
                      width={64}
                    />
                    <ReferenceLine y={0} stroke="#334155" strokeDasharray="4 4" />
                    <Tooltip
                      contentStyle={{
                        backgroundColor: '#141f35',
                        borderColor: '#293856',
                        borderRadius: '8px',
                        fontSize: '12px',
                        color: '#e2e8f0',
                      }}
                      formatter={(val: unknown) => [fmtUsdSigned(Number(val), 4), 'Cumulative Net']}
                    />
                    <Area
                      type="monotone"
                      dataKey="cumulative"
                      stroke="#60a5fa"
                      strokeWidth={2}
                      fill="url(#shadowCumGrad)"
                    />
                  </AreaChart>
                </ResponsiveContainer>
              </div>
            )}
          </Panel>

          <Panel className="p-5">
            <div className="mb-4">
              <h3 className="text-sm font-semibold text-slate-100">
                Result Per Simulation (USDC)
              </h3>
              <p className="text-xs text-slate-400 mt-0.5">
                Individual net outcome for each completed simulation in order.
              </p>
            </div>
            {shadowStats.cumSeries.length === 0 ? (
              <div className="h-60 flex items-center justify-center text-xs text-slate-500">
                No completed shadow simulations in this date range.
              </div>
            ) : (
              <div className="h-60 w-full">
                <ResponsiveContainer width="100%" height="100%">
                  <BarChart data={shadowStats.cumSeries}>
                    <CartesianGrid strokeDasharray="3 3" stroke="#1e2c45" />
                    <XAxis
                      dataKey="time"
                      tick={{ fill: '#64748b', fontSize: 11 }}
                      axisLine={{ stroke: '#1e2c45' }}
                      tickLine={false}
                    />
                    <YAxis
                      tick={{ fill: '#64748b', fontSize: 11 }}
                      axisLine={false}
                      tickLine={false}
                      tickFormatter={(v) => `$${Number(v).toFixed(2)}`}
                      width={64}
                    />
                    <ReferenceLine y={0} stroke="#334155" />
                    <Tooltip
                      contentStyle={{
                        backgroundColor: '#141f35',
                        borderColor: '#293856',
                        borderRadius: '8px',
                        fontSize: '12px',
                        color: '#e2e8f0',
                      }}
                      formatter={(val: unknown) => [fmtUsdSigned(Number(val), 4), 'Simulated Net']}
                    />
                    <Bar dataKey="net" radius={[3, 3, 0, 0]}>
                      {shadowStats.cumSeries.map((entry) => (
                        <Cell
                          key={entry.index}
                          fill={entry.net > 0 ? '#10b981' : '#f43f5e'}
                        />
                      ))}
                    </Bar>
                  </BarChart>
                </ResponsiveContainer>
              </div>
            )}
          </Panel>
        </div>

        {/* Breakdown tables */}
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
          <BreakdownTable title="Performance by DEX Route" rows={shadowStats.byRoute} />
          <BreakdownTable title="Performance by Trade Size" rows={shadowStats.bySize} />
          <Panel className="overflow-hidden">
            <div className="px-5 py-3.5 border-b border-slate-800/80">
              <h3 className="text-sm font-semibold text-slate-100">Failure Breakdown</h3>
            </div>
            {shadowStats.failures.length === 0 ? (
              <p className="p-5 text-xs text-slate-500">
                No failures or reverts recorded in this range.
              </p>
            ) : (
              <ul className="divide-y divide-slate-800/60 text-xs">
                {shadowStats.failures.map((item) => (
                  <li
                    key={item.reason}
                    className="px-5 py-3 flex items-center justify-between gap-3"
                  >
                    <span className="text-slate-300">{item.reason}</span>
                    <span className="font-mono tabular-nums font-semibold text-rose-400">
                      {item.count}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </Panel>
        </div>
      </section>

      {/* Section 2: Paper Trading Performance (strictly separate) */}
      <section className="space-y-4 pt-2 border-t border-slate-800/80">
        <div className="flex flex-wrap items-center justify-between gap-2 pt-4">
          <div>
            <h2 className="text-base font-semibold text-slate-100">
              Paper Trading Performance
            </h2>
            <p className="text-xs text-slate-400 mt-0.5">
              Separate simulated account balance and trade ledger. Never combined with Shadow
              Execution totals above.
            </p>
          </div>
          <StatusBadge label="SEPARATE LEDGER" tone="neutral" />
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
          <KpiCard
            label="Paper Balance"
            value={`${formatWethPlain(paperStats.currentBalanceWeth, 4)} WETH`}
            meta={`Started at ${paperConfig.startingBalanceWeth} WETH`}
          />
          <KpiCard
            label="Paper P&L (Range)"
            value={
              paperRangeStats.count > 0
                ? paperRangeStats.netUsdc !== null
                  ? fmtUsdSigned(paperRangeStats.netUsdc, 2)
                  : `${formatWeth(paperRangeStats.netWeth, 6)} WETH`
                : '—'
            }
            meta={`${paperRangeStats.count} paper trade${paperRangeStats.count === 1 ? '' : 's'} in range`}
            tone={
              paperRangeStats.count === 0
                ? 'neutral'
                : paperRangeStats.netWeth > 0
                  ? 'positive'
                  : 'negative'
            }
          />
          <KpiCard
            label="Profitable / Unprofitable"
            value={`${paperRangeStats.wins} / ${paperRangeStats.losses}`}
            meta={
              paperRangeStats.count > 0
                ? `${((paperRangeStats.wins / paperRangeStats.count) * 100).toFixed(1)}% win rate`
                : 'No paper trades recorded'
            }
          />
          <KpiCard
            label="Max Drawdown (All Time)"
            value={`${paperStats.maxDrawdownPct.toFixed(2)}%`}
            meta={`${formatWethPlain(paperStats.maxDrawdownWeth, 6)} WETH`}
          />
        </div>

        {paperRangeStats.count === 0 ? (
          <Panel className="p-8 text-center">
            <p className="text-sm font-medium text-slate-300">
              No paper trades recorded yet. Shadow Execution simulations are stored separately.
            </p>
          </Panel>
        ) : (
          <Panel className="p-5">
            <h3 className="text-sm font-semibold text-slate-100 mb-4">
              Paper Account Balance Over Time (WETH)
            </h3>
            <div className="h-56 w-full">
              <ResponsiveContainer width="100%" height="100%">
                <AreaChart data={paperRangeStats.equityCurve}>
                  <CartesianGrid strokeDasharray="3 3" stroke="#1e2c45" />
                  <XAxis
                    dataKey="time"
                    tick={{ fill: '#64748b', fontSize: 11 }}
                    axisLine={{ stroke: '#1e2c45' }}
                    tickLine={false}
                  />
                  <YAxis
                    domain={['auto', 'auto']}
                    tick={{ fill: '#64748b', fontSize: 11 }}
                    axisLine={false}
                    tickLine={false}
                    width={64}
                  />
                  <Tooltip
                    contentStyle={{
                      backgroundColor: '#141f35',
                      borderColor: '#293856',
                      borderRadius: '8px',
                      fontSize: '12px',
                      color: '#e2e8f0',
                    }}
                  />
                  <Area
                    type="monotone"
                    dataKey="balance"
                    stroke="#10b981"
                    strokeWidth={2}
                    fill="#10b981"
                    fillOpacity={0.12}
                  />
                </AreaChart>
              </ResponsiveContainer>
            </div>
          </Panel>
        )}
      </section>
    </div>
  );
}

function BreakdownTable({ title, rows }: { title: string; rows: GroupedStat[] }) {
  return (
    <Panel className="overflow-hidden">
      <div className="px-5 py-3.5 border-b border-slate-800/80">
        <h3 className="text-sm font-semibold text-slate-100">{title}</h3>
      </div>
      {rows.length === 0 ? (
        <p className="p-5 text-xs text-slate-500">No simulation data in this range.</p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-xs">
            <thead>
              <tr className="border-b border-slate-800/80 text-slate-400 text-[11px]">
                <th className="py-2.5 px-4 text-left font-medium">Group</th>
                <th className="py-2.5 px-3 text-right font-medium">Runs</th>
                <th className="py-2.5 px-3 text-right font-medium">Failed</th>
                <th className="py-2.5 px-4 text-right font-medium">Avg Net</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/60">
              {rows.slice(0, 8).map((row) => (
                <tr key={row.label} className="hover:bg-[#141f35]/70 transition-colors">
                  <td className="py-2.5 px-4 text-slate-200 whitespace-nowrap">{row.label}</td>
                  <td className="py-2.5 px-3 text-right font-mono tabular-nums text-slate-400">
                    {row.total}
                  </td>
                  <td className="py-2.5 px-3 text-right font-mono tabular-nums text-slate-400">
                    {row.failures}
                  </td>
                  <td
                    className={`py-2.5 px-4 text-right font-mono tabular-nums font-semibold whitespace-nowrap ${
                      row.avgNetUsdc === null
                        ? 'text-slate-500'
                        : row.avgNetUsdc > 0
                          ? 'text-emerald-400'
                          : 'text-rose-400'
                    }`}
                  >
                    {fmtUsdSigned(row.avgNetUsdc, 4)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Panel>
  );
}
