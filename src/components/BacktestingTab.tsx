import { useEffect, useState } from 'react';
import { AlertTriangle, Play } from 'lucide-react';
import {
  Area,
  AreaChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import type { AiPlatformState, BacktestResult } from '../aiTypes';
import { runBacktest } from '../services/aiClient';
import { fmtUsdPlain, fmtUsdSigned, KpiCard, PageHeader, Panel, StatusBadge } from './ui';

interface BacktestingTabProps {
  aiState: AiPlatformState | null;
  onUpdateAiState: (state: AiPlatformState) => void;
  preselectedStrategyId?: string;
}

export function BacktestingTab({
  aiState,
  onUpdateAiState,
  preselectedStrategyId,
}: BacktestingTabProps) {
  const strategies = aiState?.strategies ?? [];
  const [strategyId, setStrategyId] = useState(preselectedStrategyId || strategies[0]?.id || '');
  const [startingBalance, setStartingBalance] = useState('10000');
  const [limit, setLimit] = useState('400');
  const [useMakerFees, setUseMakerFees] = useState(false);
  const [includeFunding, setIncludeFunding] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [selectedResult, setSelectedResult] = useState<BacktestResult | null>(null);

  useEffect(() => {
    if (preselectedStrategyId) setStrategyId(preselectedStrategyId);
    else if (!strategyId && strategies[0]?.id) setStrategyId(strategies[0].id);
  }, [preselectedStrategyId, strategies, strategyId]);

  const activeResult = selectedResult ?? aiState?.backtests[0] ?? null;

  const handleRun = async () => {
    if (!strategyId) return;
    setBusy(true);
    setError(null);
    try {
      const res = await runBacktest({
        strategyId,
        startingBalanceUsd: Number(startingBalance) || 10_000,
        limit: Number(limit) || 400,
        useMakerFees,
        includeFunding,
      });
      onUpdateAiState(res.state);
      setSelectedResult(res.result);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const equityChartData = (activeResult?.equityCurve ?? []).map((p) => ({
    date: new Date(p.time).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }),
    equity: p.equityUsd,
    benchmark: p.benchmarkEquityUsd,
    drawdown: p.drawdownPct,
  }));

  return (
    <div className="space-y-6">
      <PageHeader
        title="Historical Backtesting"
        subtitle="Look-ahead-free bar-by-bar simulation modeling real OHLCV candles, maker/taker fees, slippage, optional funding rates, and conservative SL/TP execution."
      />

      <Panel className="p-5 grid grid-cols-1 md:grid-cols-5 gap-4 items-end">
        <label className="text-xs md:col-span-2">
          <span className="text-slate-400">Strategy</span>
          <select
            value={strategyId}
            onChange={(e) => setStrategyId(e.target.value)}
            className="mt-1 w-full bg-[#0b1222] border border-slate-700/80 rounded-lg px-3 py-2 text-slate-100"
          >
            {strategies.map((s) => (
              <option key={s.id} value={s.id}>
                {s.config.name} ({s.config.symbol} · {s.config.timeframe})
              </option>
            ))}
          </select>
        </label>
        <label className="text-xs">
          <span className="text-slate-400">Starting USD</span>
          <input
            type="number"
            min={100}
            step={500}
            value={startingBalance}
            onChange={(e) => setStartingBalance(e.target.value)}
            className="mt-1 w-full bg-[#0b1222] border border-slate-700/80 rounded-lg px-3 py-2 text-slate-100 font-mono"
          />
        </label>
        <label className="text-xs">
          <span className="text-slate-400">Bars (80–1000)</span>
          <input
            type="number"
            min={80}
            max={1000}
            value={limit}
            onChange={(e) => setLimit(e.target.value)}
            className="mt-1 w-full bg-[#0b1222] border border-slate-700/80 rounded-lg px-3 py-2 text-slate-100 font-mono"
          />
        </label>
        <button
          type="button"
          onClick={() => void handleRun()}
          disabled={busy || !strategyId}
          className="inline-flex items-center justify-center gap-1.5 py-2.5 px-4 rounded-lg bg-blue-600 hover:bg-blue-500 text-xs font-semibold text-white disabled:opacity-50"
        >
          <Play className="w-3.5 h-3.5" />
          {busy ? 'Running…' : 'Run Backtest'}
        </button>

        <div className="md:col-span-5 flex flex-wrap gap-4 text-xs text-slate-300 pt-1">
          <label className="inline-flex items-center gap-1.5 cursor-pointer">
            <input
              type="checkbox"
              checked={useMakerFees}
              onChange={(e) => setUseMakerFees(e.target.checked)}
            />
            Use maker fee tier (unchecked = taker)
          </label>
          <label className="inline-flex items-center gap-1.5 cursor-pointer">
            <input
              type="checkbox"
              checked={includeFunding}
              onChange={(e) => setIncludeFunding(e.target.checked)}
            />
            Include funding drag for perpetual strategies
          </label>
        </div>
      </Panel>

      {error && (
        <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 px-4 py-3 text-xs text-rose-200 flex items-center gap-2">
          <AlertTriangle className="w-4 h-4 shrink-0" />
          <span>{error}</span>
        </div>
      )}

      {activeResult && (
        <>
          {activeResult.metrics.warnings.length > 0 && (
            <div className="rounded-xl border border-amber-500/30 bg-amber-500/10 px-4 py-3 text-xs text-amber-200 space-y-1">
              {activeResult.metrics.warnings.map((w, i) => (
                <p key={i}>• {w}</p>
              ))}
            </div>
          )}

          <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
            <KpiCard
              label="Net Return"
              value={`${activeResult.metrics.returnPct >= 0 ? '+' : ''}${activeResult.metrics.returnPct.toFixed(2)}%`}
              meta={`${fmtUsdSigned(activeResult.metrics.netProfitUsd, 2)} vs B&H ${activeResult.metrics.buyAndHoldReturnPct.toFixed(2)}%`}
              tone={activeResult.metrics.netProfitUsd >= 0 ? 'positive' : 'negative'}
            />
            <KpiCard
              label="Win Rate / Trades"
              value={`${activeResult.metrics.winRatePct.toFixed(1)}%`}
              meta={`${activeResult.metrics.winningTrades}W / ${activeResult.metrics.losingTrades}L (${activeResult.metrics.totalTrades} total)`}
              tone={activeResult.metrics.smallSampleWarning ? 'warning' : 'neutral'}
            />
            <KpiCard
              label="Max Drawdown"
              value={`-${activeResult.metrics.maxDrawdownPct.toFixed(2)}%`}
              meta={`${fmtUsdPlain(activeResult.metrics.maxDrawdownUsd, 2)} peak-to-trough`}
              tone={activeResult.metrics.maxDrawdownPct > 15 ? 'negative' : 'neutral'}
            />
            <KpiCard
              label="Profit Factor / Costs"
              value={
                activeResult.metrics.profitFactor !== null
                  ? activeResult.metrics.profitFactor.toFixed(2)
                  : '—'
              }
              meta={`Costs: ${fmtUsdPlain(activeResult.metrics.totalCostsUsd, 2)} (fee/slip/spread${activeResult.metrics.totalSpreadUsd ? ` ${fmtUsdPlain(activeResult.metrics.totalSpreadUsd, 2)}` : ''}/fund)`}
              tone="neutral"
            />
          </div>

          <Panel className="p-5 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h2 className="text-sm font-semibold text-slate-100">
                  Equity Curve · {activeResult.strategyName} ({activeResult.symbol}{' '}
                  {activeResult.interval})
                </h2>
                <p className="text-xs text-slate-400">
                  Source: {activeResult.source} · {activeResult.candleCount} bars · Exposure{' '}
                  {activeResult.metrics.exposurePct.toFixed(1)}% · Sharpe{' '}
                  {activeResult.metrics.sharpeRatio !== null
                    ? activeResult.metrics.sharpeRatio.toFixed(2)
                    : 'n/a'}{' '}
                  · Sortino{' '}
                  {activeResult.metrics.sortinoRatio !== null
                    ? activeResult.metrics.sortinoRatio.toFixed(2)
                    : 'n/a'}{' '}
                  · RF{' '}
                  {activeResult.metrics.recoveryFactor != null
                    ? activeResult.metrics.recoveryFactor.toFixed(2)
                    : 'n/a'}{' '}
                  · Avg Hold{' '}
                  {activeResult.metrics.avgHoldingHours != null
                    ? `${activeResult.metrics.avgHoldingHours.toFixed(1)}h`
                    : 'n/a'}{' '}
                  · Risk {activeResult.metrics.riskScore ?? '—'}/100
                </p>
              </div>
              <div className="flex items-center gap-2">
                <StatusBadge
                  label={
                    activeResult.metrics.totalTrades === 0
                      ? 'NO TRADES'
                      : (activeResult.metrics.isNetProfitable ?? activeResult.metrics.netProfitUsd > 0)
                        ? 'NET PROFITABLE'
                        : 'UNPROFITABLE'
                  }
                  tone={
                    activeResult.metrics.totalTrades === 0
                      ? 'neutral'
                      : (activeResult.metrics.isNetProfitable ?? activeResult.metrics.netProfitUsd > 0)
                        ? 'positive'
                        : 'negative'
                  }
                />
                <StatusBadge label="BACKTEST SIMULATED" tone="info" />
              </div>
            </div>
            {(activeResult.metrics.regimeBreakdown?.length ?? 0) > 0 && (
              <div className="flex flex-wrap gap-2 text-[11px]">
                {activeResult.metrics.regimeBreakdown?.map((rg) => (
                  <div
                    key={rg.regime}
                    className="rounded-lg bg-[#0b1222] border border-slate-800 px-2.5 py-1.5 font-mono flex items-center gap-2"
                  >
                    <span className="text-slate-400 font-sans">{rg.regime.replace(/_/g, ' ')}</span>
                    <span className={rg.netProfitUsd >= 0 ? 'text-emerald-400' : 'text-rose-400'}>
                      {fmtUsdSigned(rg.netProfitUsd, 2)}
                    </span>
                    <span className="text-slate-500">
                      ({rg.trades}t · {rg.winRatePct.toFixed(0)}%)
                    </span>
                  </div>
                ))}
              </div>
            )}
            <div className="h-[280px] w-full">
              <ResponsiveContainer width="100%" height="100%">
                <AreaChart data={equityChartData}>
                  <CartesianGrid stroke="#1e293b" strokeDasharray="3 3" vertical={false} />
                  <XAxis dataKey="date" stroke="#64748b" fontSize={11} minTickGap={30} />
                  <YAxis
                    stroke="#64748b"
                    fontSize={11}
                    width={72}
                    domain={['auto', 'auto']}
                    tickFormatter={(v) => `$${Number(v).toLocaleString()}`}
                  />
                  <Tooltip
                    contentStyle={{
                      backgroundColor: '#0c1323',
                      border: '1px solid #334155',
                      borderRadius: '8px',
                      fontSize: '12px',
                    }}
                  />
                  <Area
                    type="monotone"
                    dataKey="equity"
                    name="Strategy Equity"
                    stroke="#60a5fa"
                    fill="#3b82f6"
                    fillOpacity={0.14}
                    strokeWidth={2}
                  />
                  <Area
                    type="monotone"
                    dataKey="benchmark"
                    name="Buy & Hold"
                    stroke="#64748b"
                    fill="transparent"
                    strokeDasharray="4 4"
                    strokeWidth={1.5}
                  />
                </AreaChart>
              </ResponsiveContainer>
            </div>
          </Panel>

          {/* Trades table */}
          <Panel className="overflow-hidden">
            <div className="px-5 py-4 border-b border-slate-800/80">
              <h2 className="text-sm font-semibold text-slate-100">
                Simulated Backtest Trades ({activeResult.trades.length})
              </h2>
            </div>
            {activeResult.trades.length === 0 ? (
              <div className="p-6 text-center text-xs text-slate-500">
                Zero trades triggered during this window. Try a longer bar history or adjust entry thresholds.
              </div>
            ) : (
              <div className="overflow-x-auto max-h-[340px]">
                <table className="w-full text-xs text-left">
                  <thead className="bg-[#0b1222] text-slate-400 sticky top-0">
                    <tr>
                      <th className="px-4 py-2.5">Side</th>
                      <th className="px-4 py-2.5">Entry</th>
                      <th className="px-4 py-2.5">Exit</th>
                      <th className="px-4 py-2.5">Reason</th>
                      <th className="px-4 py-2.5 text-right">Bars</th>
                      <th className="px-4 py-2.5 text-right">Costs</th>
                      <th className="px-4 py-2.5 text-right">Net P&L</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-800/70 font-mono">
                    {activeResult.trades.map((t) => (
                      <tr key={t.id}>
                        <td className="px-4 py-2">
                          <StatusBadge
                            label={t.side}
                            tone={t.side === 'LONG' ? 'positive' : 'negative'}
                          />
                        </td>
                        <td className="px-4 py-2 text-slate-200">{fmtUsdPlain(t.entryPrice, 2)}</td>
                        <td className="px-4 py-2 text-slate-200">{fmtUsdPlain(t.exitPrice, 2)}</td>
                        <td className="px-4 py-2 text-slate-400 font-sans">{t.exitReason}</td>
                        <td className="px-4 py-2 text-right text-slate-400">{t.barsHeld}</td>
                        <td className="px-4 py-2 text-right text-slate-400">
                          {fmtUsdPlain(t.feesUsd + t.slippageUsd + t.fundingUsd, 2)}
                        </td>
                        <td
                          className={`px-4 py-2 text-right font-semibold ${
                            t.netPnlUsd >= 0 ? 'text-emerald-400' : 'text-rose-400'
                          }`}
                        >
                          {fmtUsdSigned(t.netPnlUsd, 2)} ({t.returnPct.toFixed(2)}%)
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Panel>
        </>
      )}

      {/* Saved Runs */}
      {(aiState?.backtests.length ?? 0) > 1 && (
        <Panel className="overflow-hidden">
          <div className="px-5 py-4 border-b border-slate-800/80">
            <h2 className="text-sm font-semibold text-slate-100">Saved Backtest Runs</h2>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-xs text-left">
              <thead className="bg-[#0b1222] text-slate-400">
                <tr>
                  <th className="px-4 py-2.5">Strategy</th>
                  <th className="px-4 py-2.5">Market</th>
                  <th className="px-4 py-2.5 text-right">Trades</th>
                  <th className="px-4 py-2.5 text-right">Win %</th>
                  <th className="px-4 py-2.5 text-right">Return</th>
                  <th className="px-4 py-2.5 text-right">Max DD</th>
                  <th className="px-4 py-2.5 text-right">View</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/70">
                {aiState?.backtests.map((b) => (
                  <tr key={b.id} className="hover:bg-[#141f35]/40">
                    <td className="px-4 py-2.5 text-slate-100 font-medium">{b.strategyName}</td>
                    <td className="px-4 py-2.5 font-mono text-slate-400">
                      {b.symbol} · {b.interval}
                    </td>
                    <td className="px-4 py-2.5 text-right font-mono text-slate-300">
                      {b.metrics.totalTrades}
                    </td>
                    <td className="px-4 py-2.5 text-right font-mono text-slate-300">
                      {b.metrics.winRatePct.toFixed(1)}%
                    </td>
                    <td
                      className={`px-4 py-2.5 text-right font-mono font-semibold ${
                        b.metrics.returnPct >= 0 ? 'text-emerald-400' : 'text-rose-400'
                      }`}
                    >
                      {b.metrics.returnPct >= 0 ? '+' : ''}
                      {b.metrics.returnPct.toFixed(2)}%
                    </td>
                    <td className="px-4 py-2.5 text-right font-mono text-slate-400">
                      -{b.metrics.maxDrawdownPct.toFixed(2)}%
                    </td>
                    <td className="px-4 py-2.5 text-right">
                      <button
                        type="button"
                        onClick={() => setSelectedResult(b)}
                        className="px-2.5 py-1 rounded bg-slate-800 hover:bg-slate-700 text-slate-200"
                      >
                        Inspect
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Panel>
      )}
    </div>
  );
}
