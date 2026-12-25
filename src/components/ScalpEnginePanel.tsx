import { useCallback, useEffect, useState } from 'react';
import {
  Activity,
  CheckCircle2,
  Pause,
  Play,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  XCircle,
  Zap,
} from 'lucide-react';
import {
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
import {
  SCALP_INTERVALS,
  SCALP_STYLE_CATALOG,
  SCALP_TARGET_GRID,
  type ScalpExecutionMode,
  type ScalpInterval,
  type ScalpPaperState,
  type ScalpStyle,
} from '../scalpTypes';
import type { ValidationVerdict } from '../adaptiveTypes';
import {
  closeScalpPositionApi,
  fetchScalpState,
  runExecutionMatrixApi,
  runExecutionOptimizeApi,
  runScalpBacktestApi,
  runScalpMatrixApi,
  runScalpOptimizeApi,
  toggleScalpEngine,
  triggerScalpTick,
  updateScalpConfigApi,
} from '../services/adaptiveClient';
import { ScalpCostAttributionPanel } from './ScalpCostAttributionPanel';
import { ScalpPaperCostLedgerPanel } from './ScalpPaperCostLedgerPanel';
import { ScalpProfitabilityPanel } from './ScalpProfitabilityPanel';
import {
  fmtRelativeTime,
  fmtUsdSigned,
  KpiCard,
  Panel,
  StatusBadge,
} from './ui';

function verdictTone(v: ValidationVerdict): 'positive' | 'negative' | 'warning' {
  if (v === 'VALIDATED') return 'positive';
  if (v === 'REJECTED') return 'negative';
  return 'warning';
}

function styleLabel(id: ScalpStyle | 'ensemble' | null): string {
  if (!id) return 'Cash';
  if (id === 'ensemble') return '5-Style Ensemble';
  return SCALP_STYLE_CATALOG.find((s) => s.id === id)?.shortName ?? id;
}

export function ScalpEnginePanel() {
  const [state, setState] = useState<ScalpPaperState | null>(null);
  const [symbol, setSymbol] = useState('BTCUSDT');
  const [interval, setIntervalVal] = useState<ScalpInterval>('5m');
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const s = await fetchScalpState();
      setState(s);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  useEffect(() => {
    void load();
    const timer = window.setInterval(() => {
      void load();
    }, 6_000);
    return () => window.clearInterval(timer);
  }, [load]);

  const runAction = async (key: string, fn: () => Promise<ScalpPaperState>, msg?: string) => {
    setBusy(key);
    setError(null);
    setNotice(null);
    try {
      const next = await fn();
      setState(next);
      if (msg) setNotice(msg);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };

  const cfg = state?.config;
  const runtime = state?.runtime;
  const cmp = state?.lastComparison;
  const opt = state?.lastOptimization;
  const matrix = state?.lastMatrix;
  const exRep = state?.lastExecutionReport;
  const exMat = state?.lastExecutionMatrix;
  const liveDecision = state?.latestDecisions[symbol] ?? Object.values(state?.latestDecisions ?? {})[0] ?? null;

  // Compute live round-trip cost preview for current mode & net target
  const mode: ScalpExecutionMode = cfg?.costs.executionMode ?? 'maker_limit';
  const feeRt = cfg ? ((mode === 'maker_limit' ? cfg.costs.makerFeeBps : cfg.costs.takerFeeBps) * 2) / 100 : 0.08;
  const slipRt = cfg ? ((mode === 'maker_limit' ? cfg.costs.makerSlippageBps : cfg.costs.takerSlippageBps) * 2) / 100 : 0.03;
  const spreadPct = cfg ? cfg.costs.spreadBps / 100 : 0.02;
  const totalRtCost = feeRt + slipRt + spreadPct;
  const targetNet = cfg?.targetNetProfitPct ?? 0.2;
  const grossTpNeeded = targetNet + totalRtCost;
  const costSharePct = grossTpNeeded > 0 ? (totalRtCost / grossTpNeeded) * 100 : 100;

  return (
    <div className="space-y-6">
      {/* Header & Controls */}
      <Panel className="p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <Zap className="w-5 h-5 text-amber-300" />
            <div>
              <h3 className="text-sm font-semibold text-slate-100">
                Frequent Trading &amp; Net-Profit Scalping Engine
              </h3>
              <p className="text-[11px] text-slate-400">
                1m/3m/5m/15m · 5 styles (Momentum, Micro-Trend, EMA Pullback, VWAP Revert, Range Scalp) · exact cost-aware TP · PAPER ONLY.
              </p>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <StatusBadge label="LIVE LOCKED" tone="info" />
            {state?.dailyProfitLocked && <StatusBadge label="PROFIT PROTECTED" tone="positive" />}
            {runtime && (
              <button
                type="button"
                disabled={busy !== null}
                onClick={() =>
                  void runAction(
                    'toggle',
                    async () => (await toggleScalpEngine(!runtime.autoEnabled)).state,
                    runtime.autoEnabled ? 'Scalp PAPER runner paused.' : 'Scalp PAPER runner enabled.'
                  )
                }
                className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold border transition-colors ${
                  runtime.autoEnabled
                    ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30 hover:bg-emerald-500/25'
                    : 'bg-slate-800 text-slate-200 border-slate-700 hover:bg-slate-700'
                }`}
              >
                {runtime.autoEnabled ? <Pause className="w-3.5 h-3.5" /> : <Play className="w-3.5 h-3.5" />}
                {runtime.autoEnabled ? 'Running' : 'Paused'}
              </button>
            )}
            <button
              type="button"
              disabled={busy !== null}
              onClick={() =>
                void runAction('tick', async () => {
                  const res = await triggerScalpTick();
                  setNotice(res.status);
                  return res.state;
                })
              }
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-blue-600/20 text-blue-200 border border-blue-500/30 hover:bg-blue-600/30 disabled:opacity-50"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${busy === 'tick' ? 'animate-spin' : ''}`} />
              Tick Now
            </button>
          </div>
        </div>

        {/* Config selectors + Research buttons */}
        <div className="flex flex-wrap items-center justify-between gap-3 pt-3 border-t border-slate-800/80">
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <select
              value={symbol}
              onChange={(e) => setSymbol(e.target.value)}
              className="bg-[#0a1020] border border-slate-700/80 rounded-lg px-2.5 py-1.5 text-slate-200"
            >
              {(runtime?.symbols ?? ['BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'BNBUSDT']).map((s) => (
                <option key={s} value={s}>{s}</option>
              ))}
            </select>
            <select
              value={interval}
              onChange={(e) => {
                const next = e.target.value as ScalpInterval;
                setIntervalVal(next);
                void runAction('int', async () => (await updateScalpConfigApi({ interval: next })).state);
              }}
              className="bg-[#0a1020] border border-slate-700/80 rounded-lg px-2.5 py-1.5 text-slate-200"
            >
              {SCALP_INTERVALS.map((iv) => (
                <option key={iv} value={iv}>{iv}</option>
              ))}
            </select>
            <select
              value={mode}
              onChange={(e) => {
                const nextMode = e.target.value as ScalpExecutionMode;
                if (!cfg) return;
                void runAction(
                  'mode',
                  async () => (await updateScalpConfigApi({ config: { costs: { ...cfg.costs, executionMode: nextMode } } })).state,
                  `Execution mode set to ${nextMode === 'maker_limit' ? 'Maker Limit' : 'Taker Market'}.`
                );
              }}
              className="bg-[#0a1020] border border-slate-700/80 rounded-lg px-2.5 py-1.5 text-slate-200"
            >
              <option value="maker_limit">Maker Limit (4 bps/side)</option>
              <option value="taker_market">Taker Market (10 bps/side)</option>
            </select>
            <select
              value={targetNet}
              onChange={(e) => {
                const nextTarget = Number(e.target.value);
                void runAction(
                  'tgt',
                  async () => (await updateScalpConfigApi({ config: { targetNetProfitPct: nextTarget } })).state,
                  `Target net profit set to +${nextTarget.toFixed(2)}% after all costs.`
                );
              }}
              className="bg-[#0a1020] border border-slate-700/80 rounded-lg px-2.5 py-1.5 text-slate-200"
            >
              {SCALP_TARGET_GRID.map((t) => (
                <option key={t} value={t}>+{t.toFixed(2)}% net TP</option>
              ))}
            </select>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={busy !== null}
              onClick={() =>
                void runAction(
                  'bt',
                  async () => (await runScalpBacktestApi({ symbol, interval, limit: 900 })).state,
                  `Head-to-head comparison complete for ${symbol} ${interval}.`
                )
              }
              className="px-3 py-1.5 rounded-lg text-xs font-semibold bg-emerald-600/20 hover:bg-emerald-600/30 text-emerald-200 border border-emerald-500/30 disabled:opacity-50"
            >
              {busy === 'bt' ? 'Comparing…' : 'Compare vs Adaptive AI'}
            </button>
            <button
              type="button"
              disabled={busy !== null}
              onClick={() =>
                void runAction(
                  'opt',
                  async () => (await runScalpOptimizeApi({ symbol, interval, limit: 900 })).state,
                  `Swept net-profit targets (0.10%–0.40%) & styles on ${symbol} ${interval}.`
                )
              }
              className="px-3 py-1.5 rounded-lg text-xs font-semibold bg-blue-600/20 hover:bg-blue-600/30 text-blue-200 border border-blue-500/30 disabled:opacity-50"
            >
              {busy === 'opt' ? 'Sweeping…' : 'Sweep Targets (0.10–0.40%)'}
            </button>
            <button
              type="button"
              disabled={busy !== null}
              onClick={() =>
                void runAction(
                  'mat',
                  async () => (await runScalpMatrixApi({ symbols: ['BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'BNBUSDT'], intervals: ['1m', '3m', '5m', '15m'], limit: 700 })).state,
                  'Scanned 16 short-timeframe markets.'
                )
              }
              className="px-3 py-1.5 rounded-lg text-xs font-medium bg-slate-800 hover:bg-slate-700 text-slate-100 border border-slate-700 disabled:opacity-50"
            >
              {busy === 'mat' ? 'Scanning 16…' : 'Scan 1m–15m Matrix'}
            </button>
            <button
              type="button"
              disabled={busy !== null}
              onClick={() =>
                void runAction(
                  'exopt',
                  async () => (await runExecutionOptimizeApi({ symbol, interval, limit: 1000 })).state,
                  `Realistic maker execution audit complete for ${symbol} ${interval}.`
                )
              }
              className="px-3 py-1.5 rounded-lg text-xs font-semibold bg-amber-500/15 hover:bg-amber-500/25 text-amber-200 border border-amber-500/30 disabled:opacity-50"
            >
              {busy === 'exopt' ? 'Auditing…' : 'Realistic Exec Audit'}
            </button>
            <button
              type="button"
              disabled={busy !== null}
              onClick={() =>
                void runAction(
                  'exmat',
                  async () => (await runExecutionMatrixApi({ symbols: ['BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'BNBUSDT'], intervals: ['1m', '3m', '5m', '15m'], limit: 900 })).state,
                  'Audited all 16 markets with realistic maker execution.'
                )
              }
              className="px-3 py-1.5 rounded-lg text-xs font-medium bg-slate-800 hover:bg-slate-700 text-amber-200 border border-amber-500/25 disabled:opacity-50"
            >
              {busy === 'exmat' ? 'Auditing 16…' : 'Audit 1m–15m Matrix'}
            </button>
          </div>
        </div>

        {/* Cost Math Transparency Bar */}
        <div className="grid grid-cols-2 sm:grid-cols-5 gap-3 rounded-lg bg-[#0a1020] border border-slate-800/80 px-4 py-2.5 text-[11px]">
          <div>
            <span className="text-slate-500 block">Round-Trip Fees</span>
            <span className="font-mono text-slate-200">{feeRt.toFixed(3)}%</span>
          </div>
          <div>
            <span className="text-slate-500 block">Spread + Slippage</span>
            <span className="font-mono text-slate-200">{(spreadPct + slipRt).toFixed(3)}%</span>
          </div>
          <div>
            <span className="text-slate-500 block">Est. Total RT Cost</span>
            <span className="font-mono text-amber-300">{totalRtCost.toFixed(3)}%</span>
          </div>
          <div>
            <span className="text-slate-500 block">Required Gross TP</span>
            <span className="font-mono text-blue-300">+{grossTpNeeded.toFixed(3)}%</span>
          </div>
          <div>
            <span className="text-slate-500 block">Cost Share of Gross TP</span>
            <span className={`font-mono font-semibold ${costSharePct > 65 ? 'text-rose-400' : costSharePct > 50 ? 'text-amber-300' : 'text-emerald-400'}`}>
              {costSharePct.toFixed(1)}% {costSharePct > 65 ? '(Blocked)' : ''}
            </span>
          </div>
        </div>
      </Panel>

      <ScalpCostAttributionPanel interval={interval} />
      <ScalpPaperCostLedgerPanel />
      <ScalpProfitabilityPanel />

      {error && (
        <div className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-4 py-2.5 text-xs text-rose-200">{error}</div>
      )}
      {notice && (
        <div className="rounded-lg border border-blue-500/30 bg-blue-500/10 px-4 py-2.5 text-xs text-blue-200">{notice}</div>
      )}

      {/* Frequency KPIs from comparison report (or live paper metrics) */}
      {(() => {
        const m = cmp ? cmp.full : state?.metrics;
        return (
          <div className="grid grid-cols-2 md:grid-cols-5 gap-4">
            <KpiCard
              label="Trades / Day"
              value={m ? m.avgTradesPerDay.toFixed(1) : '—'}
              meta={m ? `${m.totalTrades} closed · ${m.cashIdleBarsPct.toFixed(0)}% cash idle` : 'Active session frequency'}
              tone="info"
            />
            <KpiCard
              label="Median Hold"
              value={m && m.medianHoldMinutes !== null ? `${m.medianHoldMinutes.toFixed(0)}m` : '—'}
              meta={m && m.avgHoldMinutes !== null ? `Avg ${m.avgHoldMinutes.toFixed(0)}m` : 'Short holding horizon'}
              tone="neutral"
            />
            <KpiCard
              label="Net Profit / Trade"
              value={m && m.totalTrades > 0 ? `${fmtUsdSigned(m.netProfitPerTradeUsd, 2)}` : '—'}
              meta={m && m.totalTrades > 0 ? `${m.netProfitPerTradePct >= 0 ? '+' : ''}${m.netProfitPerTradePct.toFixed(3)}% · WR ${m.winRatePct.toFixed(1)}%` : 'After all fees/slip'}
              tone={m && m.netProfitPerTradeUsd > 0 ? 'positive' : m && m.totalTrades > 0 ? 'negative' : 'neutral'}
            />
            <KpiCard
              label="Profit Factor / Streak"
              value={m && m.profitFactor !== null ? m.profitFactor.toFixed(2) : '—'}
              meta={m ? `Max consec. loss: ${m.maxConsecutiveLosses} · Daily DD ${m.maxDailyDrawdownPct.toFixed(2)}%` : 'Target PF > 1.15'}
              tone={m && m.profitFactor !== null && m.profitFactor > 1.15 ? 'positive' : m && m.totalTrades > 0 ? 'negative' : 'neutral'}
            />
            <KpiCard
              label="Profitable Days / Costs"
              value={m && m.activeDays > 0 ? `${m.profitableDaysPct.toFixed(0)}%` : '—'}
              meta={m ? `Costs ${m.costsAsPctOfGrossProfit !== null ? `${m.costsAsPctOfGrossProfit}%` : '—'} of gross profit` : 'Cost drag ratio'}
              tone={m && m.profitableDaysPct >= 55 ? 'positive' : m && m.activeDays > 0 ? 'warning' : 'neutral'}
            />
          </div>
        );
      })()}

      {/* Head-to-Head Comparison & 7-Gate Verdict */}
      {cmp ? (
        <div className="space-y-4">
          <Panel className="p-5 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-2.5">
                {cmp.verdict === 'VALIDATED' ? (
                  <ShieldCheck className="w-5 h-5 text-emerald-400" />
                ) : (
                  <ShieldAlert className={`w-5 h-5 ${cmp.verdict === 'REJECTED' ? 'text-rose-400' : 'text-amber-300'}`} />
                )}
                <div>
                  <h4 className="text-sm font-semibold text-slate-100">
                    Head-to-Head: {cmp.symbol} {cmp.interval} ({cmp.executionMode}, +{cmp.targetNetProfitPct.toFixed(2)}% net TP · {cmp.candleCount} bars · {cmp.source})
                  </h4>
                  <p className="text-[11px] text-slate-400">{cmp.credibilityStatement}</p>
                </div>
              </div>
              <StatusBadge label={cmp.verdict} tone={verdictTone(cmp.verdict)} />
            </div>

            <div className="overflow-x-auto">
              <table className="w-full text-xs">
                <thead className="bg-[#0a1020] text-slate-400 text-[11px]">
                  <tr>
                    <th className="text-left px-3 py-2">Strategy / Slice</th>
                    <th className="text-right px-3 py-2">Net ROI</th>
                    <th className="text-right px-3 py-2">Trades</th>
                    <th className="text-right px-3 py-2">Win Rate</th>
                    <th className="text-right px-3 py-2">PF</th>
                    <th className="text-right px-3 py-2">Expectancy</th>
                    <th className="text-right px-3 py-2">Max DD</th>
                    <th className="text-right px-3 py-2">Costs</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/60 font-mono">
                  <tr className="bg-blue-500/8">
                    <td className="px-3 py-2 font-sans font-semibold text-blue-200">Frequent / Scalp (Full 1×)</td>
                    <td className={`px-3 py-2 text-right ${cmp.full.netRoiPct >= 0 ? 'text-emerald-400' : 'text-rose-400'}`}>{cmp.full.netRoiPct >= 0 ? '+' : ''}{cmp.full.netRoiPct.toFixed(2)}%</td>
                    <td className="px-3 py-2 text-right">{cmp.full.totalTrades}</td>
                    <td className="px-3 py-2 text-right">{cmp.full.winRatePct.toFixed(1)}%</td>
                    <td className="px-3 py-2 text-right">{cmp.full.profitFactor?.toFixed(2) ?? '—'}</td>
                    <td className="px-3 py-2 text-right">{fmtUsdSigned(cmp.full.expectancyUsd, 2)}</td>
                    <td className="px-3 py-2 text-right">{cmp.full.maxDrawdownPct.toFixed(2)}%</td>
                    <td className="px-3 py-2 text-right text-slate-400">${cmp.full.totalCostsUsd.toFixed(0)}</td>
                  </tr>
                  <tr>
                    <td className="px-3 py-2 font-sans text-slate-200">Frequent / Scalp (OOS Test)</td>
                    <td className={`px-3 py-2 text-right ${cmp.test.netRoiPct >= 0 ? 'text-emerald-400' : 'text-rose-400'}`}>{cmp.test.netRoiPct >= 0 ? '+' : ''}{cmp.test.netRoiPct.toFixed(2)}%</td>
                    <td className="px-3 py-2 text-right">{cmp.test.totalTrades}</td>
                    <td className="px-3 py-2 text-right">{cmp.test.winRatePct.toFixed(1)}%</td>
                    <td className="px-3 py-2 text-right">{cmp.test.profitFactor?.toFixed(2) ?? '—'}</td>
                    <td className="px-3 py-2 text-right">{fmtUsdSigned(cmp.test.expectancyUsd, 2)}</td>
                    <td className="px-3 py-2 text-right">{cmp.test.maxDrawdownPct.toFixed(2)}%</td>
                    <td className="px-3 py-2 text-right text-slate-400">${cmp.test.totalCostsUsd.toFixed(0)}</td>
                  </tr>
                  <tr>
                    <td className="px-3 py-2 font-sans text-amber-200">Frequent / Scalp (2× Cost Stress)</td>
                    <td className={`px-3 py-2 text-right ${cmp.stress2x.netRoiPct >= 0 ? 'text-emerald-400' : 'text-rose-400'}`}>{cmp.stress2x.netRoiPct >= 0 ? '+' : ''}{cmp.stress2x.netRoiPct.toFixed(2)}%</td>
                    <td className="px-3 py-2 text-right">{cmp.stress2x.totalTrades}</td>
                    <td className="px-3 py-2 text-right">{cmp.stress2x.winRatePct.toFixed(1)}%</td>
                    <td className="px-3 py-2 text-right">{cmp.stress2x.profitFactor?.toFixed(2) ?? '—'}</td>
                    <td className="px-3 py-2 text-right">{fmtUsdSigned(cmp.stress2x.expectancyUsd, 2)}</td>
                    <td className="px-3 py-2 text-right">{cmp.stress2x.maxDrawdownPct.toFixed(2)}%</td>
                    <td className="px-3 py-2 text-right text-slate-400">${cmp.stress2x.totalCostsUsd.toFixed(0)}</td>
                  </tr>
                  <tr className="border-t border-slate-700">
                    <td className="px-3 py-2 font-sans text-slate-300">Adaptive AI Ensemble (Full, same costs)</td>
                    <td className={`px-3 py-2 text-right ${cmp.adaptiveEnsembleFull.netRoiPct >= 0 ? 'text-emerald-400' : 'text-rose-400'}`}>{cmp.adaptiveEnsembleFull.netRoiPct >= 0 ? '+' : ''}{cmp.adaptiveEnsembleFull.netRoiPct.toFixed(2)}%</td>
                    <td className="px-3 py-2 text-right">{cmp.adaptiveEnsembleFull.totalTrades}</td>
                    <td className="px-3 py-2 text-right">{cmp.adaptiveEnsembleFull.winRatePct.toFixed(1)}%</td>
                    <td className="px-3 py-2 text-right">{cmp.adaptiveEnsembleFull.profitFactor?.toFixed(2) ?? '—'}</td>
                    <td className="px-3 py-2 text-right">{fmtUsdSigned(cmp.adaptiveEnsembleFull.expectancyUsd, 2)}</td>
                    <td className="px-3 py-2 text-right">{cmp.adaptiveEnsembleFull.maxDrawdownPct.toFixed(2)}%</td>
                    <td className="px-3 py-2 text-right text-slate-400">${cmp.adaptiveEnsembleFull.totalCostsUsd.toFixed(0)}</td>
                  </tr>
                  <tr>
                    <td className="px-3 py-2 font-sans text-slate-400">Adaptive AI Ensemble (OOS Test, same costs)</td>
                    <td className={`px-3 py-2 text-right ${cmp.adaptiveEnsembleTest.netRoiPct >= 0 ? 'text-emerald-400' : 'text-rose-400'}`}>{cmp.adaptiveEnsembleTest.netRoiPct >= 0 ? '+' : ''}{cmp.adaptiveEnsembleTest.netRoiPct.toFixed(2)}%</td>
                    <td className="px-3 py-2 text-right">{cmp.adaptiveEnsembleTest.totalTrades}</td>
                    <td className="px-3 py-2 text-right">{cmp.adaptiveEnsembleTest.winRatePct.toFixed(1)}%</td>
                    <td className="px-3 py-2 text-right">{cmp.adaptiveEnsembleTest.profitFactor?.toFixed(2) ?? '—'}</td>
                    <td className="px-3 py-2 text-right">{fmtUsdSigned(cmp.adaptiveEnsembleTest.expectancyUsd, 2)}</td>
                    <td className="px-3 py-2 text-right">{cmp.adaptiveEnsembleTest.maxDrawdownPct.toFixed(2)}%</td>
                    <td className="px-3 py-2 text-right text-slate-400">${cmp.adaptiveEnsembleTest.totalCostsUsd.toFixed(0)}</td>
                  </tr>
                </tbody>
              </table>
            </div>

            {/* 7 Strict Gates */}
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2 pt-2">
              {cmp.gates.map((g) => (
                <div key={g.label} className="rounded-lg bg-[#0a1020] border border-slate-800/80 px-3 py-2 flex items-start gap-2 text-[11px]">
                  {g.passed ? (
                    <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400 shrink-0 mt-0.5" />
                  ) : (
                    <XCircle className="w-3.5 h-3.5 text-rose-400 shrink-0 mt-0.5" />
                  )}
                  <div>
                    <div className="font-medium text-slate-200">{g.label}</div>
                    <div className="font-mono text-slate-400">{g.actual}</div>
                    <div className="text-[10px] text-slate-500">Req: {g.required}</div>
                  </div>
                </div>
              ))}
            </div>
          </Panel>

          {/* Daily P&L Chart + Rejection Diagnostics */}
          <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
            <Panel className="p-5 lg:col-span-2 space-y-3">
              <h4 className="text-sm font-semibold text-slate-100">Daily Net P&amp;L ({cmp.full.activeDays} active day(s))</h4>
              {cmp.full.dailyPnlSeries.length > 0 ? (
                <div className="h-44">
                  <ResponsiveContainer width="100%" height="100%">
                    <BarChart data={cmp.full.dailyPnlSeries}>
                      <CartesianGrid strokeDasharray="3 3" stroke="#1e293b" />
                      <XAxis dataKey="day" tick={{ fill: '#64748b', fontSize: 10 }} />
                      <YAxis tick={{ fill: '#64748b', fontSize: 10 }} />
                      <ReferenceLine y={0} stroke="#475569" />
                      <Tooltip contentStyle={{ background: '#0f1729', border: '1px solid #334155', fontSize: 11 }} />
                      <Bar dataKey="netPnlUsd" name="Net P&L ($)">
                        {cmp.full.dailyPnlSeries.map((entry) => (
                          <Cell key={entry.day} fill={entry.netPnlUsd >= 0 ? '#10b981' : '#f43f5e'} />
                        ))}
                      </Bar>
                    </BarChart>
                  </ResponsiveContainer>
                </div>
              ) : (
                <p className="text-xs text-slate-500">No closed trades in this sample.</p>
              )}
            </Panel>

            <Panel className="p-5 space-y-2.5">
              <h4 className="text-sm font-semibold text-slate-100">Adaptive Cash &amp; Filter Rejections</h4>
              <div className="space-y-1.5 text-[11px] font-mono">
                {([
                  ['Cost Gate (unprofitable)', cmp.full.rejections.costGate],
                  ['Liquidity / Spread', cmp.full.rejections.liquiditySpread],
                  ['Volatility Bounds', cmp.full.rejections.volatility],
                  ['Loss Cooldown', cmp.full.rejections.cooldown],
                  ['Daily Freq Cap', cmp.full.rejections.frequencyCap],
                  ['Daily Profit Lock', cmp.full.rejections.dailyProfitLock],
                  ['Daily Loss Limit', cmp.full.rejections.dailyLossLimit],
                  ['DD Circuit Breaker', cmp.full.rejections.drawdownBreaker],
                  ['No Qualified Setup', cmp.full.rejections.noSignal],
                ] as Array<[string, number]>).map(([lbl, count]) => (
                  <div key={lbl} className="flex justify-between border-b border-slate-800/50 pb-1">
                    <span className="font-sans text-slate-400">{lbl}</span>
                    <span className="text-slate-200">{count}</span>
                  </div>
                ))}
              </div>
            </Panel>
          </div>
        </div>
      ) : (
        <Panel className="p-8 text-center space-y-2">
          <Activity className="w-6 h-6 text-slate-500 mx-auto" />
          <p className="text-sm text-slate-300">No scalping comparison run yet.</p>
          <p className="text-xs text-slate-500">
            Click &ldquo;Compare vs Adaptive AI&rdquo; to benchmark the frequent-trading engine head-to-head on identical candles and execution costs.
          </p>
        </Panel>
      )}

      {/* Target Optimization Sweep Table */}
      {opt && (
        <Panel className="overflow-hidden">
          <div className="px-5 py-3.5 border-b border-slate-800/80 space-y-1">
            <h4 className="text-sm font-semibold text-slate-100">
              Net Profit Target Sweep (0.10% – 0.40%) — {opt.symbol} {opt.interval}
            </h4>
            <p className="text-[11px] text-slate-400">{opt.summary}</p>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead className="bg-[#0a1020] text-slate-400 text-[11px]">
                <tr>
                  <th className="text-left px-4 py-2">Style / Mode</th>
                  <th className="text-right px-2 py-2">Net TP</th>
                  <th className="text-right px-2 py-2">Gross TP</th>
                  <th className="text-right px-2 py-2">Full ROI</th>
                  <th className="text-right px-2 py-2">T/Day</th>
                  <th className="text-right px-2 py-2">WR</th>
                  <th className="text-right px-2 py-2">PF</th>
                  <th className="text-right px-2 py-2">OOS</th>
                  <th className="text-right px-2 py-2">2× Cost</th>
                  <th className="text-left px-3 py-2">Verdict</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/60 font-mono">
                {opt.rows.slice(0, 14).map((r, i) => (
                  <tr key={`${r.executionMode}-${r.targetNetProfitPct}-${r.styleGroup}-${i}`} className="hover:bg-slate-800/25">
                    <td className="px-4 py-2 font-sans text-slate-200">
                      {styleLabel(r.styleGroup)}{' '}
                      <span className="text-[10px] text-slate-500">({r.executionMode === 'maker_limit' ? 'maker' : 'taker'})</span>
                    </td>
                    <td className="px-2 py-2 text-right text-blue-300">+{r.targetNetProfitPct.toFixed(2)}%</td>
                    <td className="px-2 py-2 text-right text-slate-400">+{r.requiredGrossTpPct.toFixed(2)}%</td>
                    <td className={`px-2 py-2 text-right ${r.fullRoiPct >= 0 ? 'text-emerald-400' : 'text-rose-400'}`}>{r.fullRoiPct >= 0 ? '+' : ''}{r.fullRoiPct}%</td>
                    <td className="px-2 py-2 text-right text-slate-300">{r.avgTradesPerDay}</td>
                    <td className="px-2 py-2 text-right text-slate-300">{r.winRatePct}%</td>
                    <td className="px-2 py-2 text-right text-slate-300">{r.profitFactor ?? '—'}</td>
                    <td className={`px-2 py-2 text-right ${r.testRoiPct >= 0 ? 'text-emerald-400' : 'text-rose-400'}`}>{r.testRoiPct >= 0 ? '+' : ''}{r.testRoiPct}% ({r.testTrades}t)</td>
                    <td className={`px-2 py-2 text-right ${r.stress2xRoiPct >= 0 ? 'text-emerald-400' : 'text-rose-400'}`}>{r.stress2xRoiPct >= 0 ? '+' : ''}{r.stress2xRoiPct}%</td>
                    <td className="px-3 py-2"><StatusBadge label={r.verdict} tone={verdictTone(r.verdict)} /></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Panel>
      )}

      {/* Multi-Asset Short-Timeframe Matrix */}
      {matrix && (
        <Panel className="overflow-hidden">
          <div className="px-5 py-3.5 border-b border-slate-800/80 space-y-1">
            <h4 className="text-sm font-semibold text-slate-100">Short-Timeframe Matrix (1m / 3m / 5m / 15m)</h4>
            <p className="text-[11px] text-slate-400">{matrix.summary}</p>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead className="bg-[#0a1020] text-slate-400 text-[11px]">
                <tr>
                  <th className="text-left px-4 py-2">Asset / TF</th>
                  <th className="text-left px-2 py-2">Verdict</th>
                  <th className="text-right px-2 py-2">Full ROI</th>
                  <th className="text-right px-2 py-2">OOS</th>
                  <th className="text-right px-2 py-2">2× Cost</th>
                  <th className="text-right px-2 py-2">T/Day</th>
                  <th className="text-right px-2 py-2">Med Hold</th>
                  <th className="text-right px-2 py-2">WR</th>
                  <th className="text-right px-2 py-2">PF</th>
                  <th className="text-right px-4 py-2">DD</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/60 font-mono">
                {matrix.cells.map((c) => (
                  <tr key={`${c.symbol}-${c.interval}`} className="hover:bg-slate-800/25">
                    <td className="px-4 py-2 font-sans text-slate-100">{c.symbol} {c.interval}</td>
                    <td className="px-2 py-2"><StatusBadge label={c.verdict} tone={verdictTone(c.verdict)} /></td>
                    <td className={`px-2 py-2 text-right ${c.fullRoiPct >= 0 ? 'text-emerald-400' : 'text-rose-400'}`}>{c.fullRoiPct >= 0 ? '+' : ''}{c.fullRoiPct}%</td>
                    <td className={`px-2 py-2 text-right ${c.testRoiPct >= 0 ? 'text-emerald-400' : 'text-rose-400'}`}>{c.testRoiPct >= 0 ? '+' : ''}{c.testRoiPct}%</td>
                    <td className={`px-2 py-2 text-right ${c.stress2xRoiPct >= 0 ? 'text-emerald-400' : 'text-rose-400'}`}>{c.stress2xRoiPct >= 0 ? '+' : ''}{c.stress2xRoiPct}%</td>
                    <td className="px-2 py-2 text-right text-slate-300">{c.avgTradesPerDay}</td>
                    <td className="px-2 py-2 text-right text-slate-300">{c.medianHoldMinutes !== null ? `${c.medianHoldMinutes}m` : '—'}</td>
                    <td className="px-2 py-2 text-right text-slate-300">{c.winRatePct}%</td>
                    <td className="px-2 py-2 text-right text-slate-300">{c.profitFactor ?? '—'}</td>
                    <td className="px-4 py-2 text-right text-slate-300">{c.maxDrawdownPct}%</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Panel>
      )}

      {/* Realistic Maker Execution Optimization Audit */}
      {exRep && (
        <Panel className="p-5 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h4 className="text-sm font-semibold text-slate-100">
                Realistic Maker Execution Audit — {exRep.symbol} {exRep.interval} (+{exRep.selectedTargetNetPct.toFixed(2)}% net TP · SL {exRep.selectedStopLossRatio}×)
              </h4>
              <p className="text-[11px] text-slate-400">{exRep.credibilityStatement}</p>
            </div>
            <StatusBadge label={exRep.verdict} tone={verdictTone(exRep.verdict)} />
          </div>

          <div className="grid grid-cols-2 sm:grid-cols-6 gap-2.5 text-[11px] rounded-lg bg-[#0a1020] border border-slate-800/80 p-3 font-mono">
            <div><span className="font-sans text-slate-500 block">Submitted / Filled</span>{exRep.full.executionStats.ordersSubmitted} / {exRep.full.executionStats.fullFills + exRep.full.executionStats.partialFills} ({exRep.full.executionStats.fillRatePct}%)</div>
            <div><span className="font-sans text-slate-500 block">Partial / Missed</span>{exRep.full.executionStats.partialFills} / {exRep.full.executionStats.missedFills}</div>
            <div><span className="font-sans text-slate-500 block">Exp / Canc / Repl</span>{exRep.full.executionStats.expiredOrders} / {exRep.full.executionStats.cancelledOrders} / {exRep.full.executionStats.replacedOrders}</div>
            <div><span className="font-sans text-slate-500 block">TP Maker / Taker SL</span>{exRep.full.executionStats.makerTpExits} / {exRep.full.executionStats.emergencyTakerExits}</div>
            <div><span className="font-sans text-slate-500 block">Adverse Sel.</span>${exRep.full.totalAdverseSelectionUsd.toFixed(2)}</div>
            <div>
              <span className="font-sans text-slate-500 block">OOS Bootstrap 95% CI</span>
              {exRep.bootstrap ? `${exRep.bootstrap.ci95LowPct}%..${exRep.bootstrap.ci95HighPct}%` : 'Low N'}
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-2">
            {exRep.gates.map((g) => (
              <div key={g.label} className="rounded-lg bg-[#0a1020] border border-slate-800/80 px-2.5 py-2 flex items-start gap-2 text-[10px]">
                {g.passed ? (
                  <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400 shrink-0 mt-0.5" />
                ) : (
                  <XCircle className="w-3.5 h-3.5 text-rose-400 shrink-0 mt-0.5" />
                )}
                <div className="min-w-0">
                  <div className="font-medium text-slate-200 truncate">{g.label}</div>
                  <div className="font-mono text-slate-400">{g.actual}</div>
                </div>
              </div>
            ))}
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-3 gap-3 text-[11px]">
            <div className="rounded-lg bg-[#0a1020] border border-slate-800/80 p-3 space-y-1.5">
              <div className="font-semibold text-slate-200">OOS Subfolds ({exRep.walkForwardConsistencyPct}% pos)</div>
              {exRep.walkForwardFolds.map((f) => (
                <div key={f.fold} className="flex justify-between font-mono text-slate-400">
                  <span className="font-sans">Fold {f.fold} ({f.trades}t, fill {f.fillRatePct}%)</span>
                  <span className={f.netRoiPct >= 0 ? 'text-emerald-400' : 'text-rose-400'}>{f.netRoiPct >= 0 ? '+' : ''}{f.netRoiPct}%</span>
                </div>
              ))}
            </div>
            <div className="rounded-lg bg-[#0a1020] border border-slate-800/80 p-3 space-y-1.5">
              <div className="font-semibold text-slate-200">Full-Period Cost Sensitivity (1× / 1.5× / 2×)</div>
              {exRep.costSensitivity.map((r) => (
                <div key={r.label} className="flex justify-between font-mono text-slate-400">
                  <span>{r.label} ({r.trades}t, ${r.totalCostsUsd})</span>
                  <span className={r.netRoiPct >= 0 ? 'text-emerald-400' : 'text-rose-400'}>{r.netRoiPct >= 0 ? '+' : ''}{r.netRoiPct}%</span>
                </div>
              ))}
            </div>
            <div className="rounded-lg bg-[#0a1020] border border-slate-800/80 p-3 space-y-1.5">
              <div className="font-semibold text-slate-200">OOS ±15% Stability ({exRep.parameterStability.profitableCount}/{exRep.parameterStability.perturbationsTested})</div>
              {exRep.parameterStability.samples.map((s) => (
                <div key={s.label} className="flex justify-between font-mono text-slate-400">
                  <span className="font-sans">{s.label}</span>
                  <span className={s.roiPct >= 0 ? 'text-emerald-400' : 'text-rose-400'}>{s.roiPct >= 0 ? '+' : ''}{s.roiPct}%</span>
                </div>
              ))}
            </div>
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-3 text-[11px]">
            <div className="overflow-x-auto rounded-lg bg-[#0a1020] border border-slate-800/80">
              <table className="w-full">
                <thead className="text-slate-500 border-b border-slate-800">
                  <tr>
                    <th className="text-left px-3 py-1.5">Benchmark (Full)</th>
                    <th className="text-right px-2 py-1.5">ROI</th>
                    <th className="text-right px-2 py-1.5">Trades</th>
                    <th className="text-right px-2 py-1.5">PF</th>
                    <th className="text-right px-3 py-1.5">DD</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/50 font-mono">
                  {exRep.benchmarksFull.map((b) => (
                    <tr key={b.name}>
                      <td className="px-3 py-1 font-sans text-slate-300">{b.name}</td>
                      <td className={`px-2 py-1 text-right ${b.netRoiPct >= 0 ? 'text-emerald-400' : 'text-rose-400'}`}>{b.netRoiPct >= 0 ? '+' : ''}{b.netRoiPct}%</td>
                      <td className="px-2 py-1 text-right text-slate-400">{b.trades}</td>
                      <td className="px-2 py-1 text-right text-slate-400">{b.profitFactor ?? '—'}</td>
                      <td className="px-3 py-1 text-right text-slate-400">{b.maxDrawdownPct}%</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="overflow-x-auto rounded-lg bg-[#0a1020] border border-slate-800/80">
              <table className="w-full">
                <thead className="text-slate-500 border-b border-slate-800">
                  <tr>
                    <th className="text-left px-3 py-1.5">Specialist Audit (TRAIN+VAL)</th>
                    <th className="text-right px-2 py-1.5">TRAIN</th>
                    <th className="text-right px-2 py-1.5">VAL</th>
                    <th className="text-left px-3 py-1.5">Status</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/50 font-mono">
                  {exRep.specialistAudit.map((sp) => (
                    <tr key={sp.style}>
                      <td className="px-3 py-1 font-sans text-slate-300">{styleLabel(sp.style)}</td>
                      <td className={`px-2 py-1 text-right ${sp.trainRoiPct >= 0 ? 'text-emerald-400' : 'text-rose-400'}`}>{sp.trainRoiPct}% ({sp.trainTrades}t)</td>
                      <td className={`px-2 py-1 text-right ${sp.valRoiPct >= 0 ? 'text-emerald-400' : 'text-rose-400'}`}>{sp.valRoiPct}% ({sp.valTrades}t)</td>
                      <td className="px-3 py-1 font-sans">{sp.enabled ? <span className="text-emerald-400">Active</span> : <span className="text-rose-400">Disabled</span>}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </Panel>
      )}

      {exMat && (
        <Panel className="overflow-hidden">
          <div className="px-5 py-3.5 border-b border-slate-800/80 space-y-1">
            <h4 className="text-sm font-semibold text-slate-100">Realistic Execution Matrix (16 Markets)</h4>
            <p className="text-[11px] text-slate-400">{exMat.summary}</p>
            <p className="text-[11px] text-amber-200/90 font-mono">{exMat.eth5mAssessment}</p>
            <p className="text-[11px] text-amber-200/90 font-mono">{exMat.bnb5mAssessment}</p>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead className="bg-[#0a1020] text-slate-400 text-[11px]">
                <tr>
                  <th className="text-left px-4 py-2">Asset / TF</th>
                  <th className="text-left px-2 py-2">Verdict</th>
                  <th className="text-right px-2 py-2">TP/SL</th>
                  <th className="text-right px-2 py-2">Full</th>
                  <th className="text-right px-2 py-2">OOS</th>
                  <th className="text-right px-2 py-2">2× Cost</th>
                  <th className="text-right px-2 py-2">Fill</th>
                  <th className="text-right px-2 py-2">WF</th>
                  <th className="text-right px-2 py-2">Stab</th>
                  <th className="text-right px-4 py-2">PF / DD</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/60 font-mono">
                {exMat.cells.map((c) => (
                  <tr key={`${c.symbol}-${c.interval}`} className="hover:bg-slate-800/25">
                    <td className="px-4 py-2 font-sans text-slate-100">{c.symbol} {c.interval}</td>
                    <td className="px-2 py-2"><StatusBadge label={c.verdict} tone={verdictTone(c.verdict)} /></td>
                    <td className="px-2 py-2 text-right text-slate-400">{c.selectedTargetNetPct}%/{c.selectedStopLossRatio}×</td>
                    <td className={`px-2 py-2 text-right ${c.fullRoiPct >= 0 ? 'text-emerald-400' : 'text-rose-400'}`}>{c.fullRoiPct >= 0 ? '+' : ''}{c.fullRoiPct}%</td>
                    <td className={`px-2 py-2 text-right ${c.testRoiPct >= 0 ? 'text-emerald-400' : 'text-rose-400'}`}>{c.testRoiPct >= 0 ? '+' : ''}{c.testRoiPct}%</td>
                    <td className={`px-2 py-2 text-right ${c.stress2xRoiPct >= 0 ? 'text-emerald-400' : 'text-rose-400'}`}>{c.stress2xRoiPct >= 0 ? '+' : ''}{c.stress2xRoiPct}%</td>
                    <td className="px-2 py-2 text-right text-slate-300">{c.fillRatePct}%</td>
                    <td className="px-2 py-2 text-right text-slate-300">{c.wfConsistencyPct}%</td>
                    <td className="px-2 py-2 text-right text-slate-300">{c.stabilityPct}%</td>
                    <td className="px-4 py-2 text-right text-slate-300">{c.profitFactor ?? '—'} / {c.maxDrawdownPct}%</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Panel>
      )}

      {/* Live PAPER Runner Snapshot + Positions */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <Panel className="p-5 space-y-3">
          <div className="flex items-center justify-between">
            <h4 className="text-sm font-semibold text-slate-100">
              Live PAPER Scalp Runner ({state?.positions.length ?? 0} open · {state?.pendingOrders?.length ?? 0} resting)
            </h4>
            <span className="text-[11px] text-slate-500">
              Cycles: {runtime?.cyclesCompleted ?? 0} · {fmtRelativeTime(runtime?.lastTickAt)}
            </span>
          </div>
          {liveDecision && (
            <div className="rounded-lg bg-[#0a1020] border border-slate-800/80 p-3 text-[11px] space-y-1">
              <div className="flex justify-between">
                <span className="text-slate-300 font-semibold">{liveDecision.symbol} · {liveDecision.interval} ({liveDecision.regime})</span>
                <StatusBadge label={liveDecision.signal} tone={liveDecision.signal === 'LONG' ? 'positive' : liveDecision.signal === 'SHORT' ? 'negative' : 'neutral'} />
              </div>
              <p className="text-slate-400">{liveDecision.status}</p>
              <div className="font-mono text-slate-500">
                ATR {liveDecision.atrPct.toFixed(3)}% · Vol {liveDecision.volumeRatio.toFixed(2)}× · VWAP z={liveDecision.vwapZScore !== null ? liveDecision.vwapZScore.toFixed(2) : '—'}
              </div>
            </div>
          )}
          {state && state.positions.length > 0 ? (
            <div className="divide-y divide-slate-800/60">
              {state.positions.map((p) => (
                <div key={p.id} className="py-2.5 flex items-center justify-between text-xs">
                  <div>
                    <div className="flex items-center gap-2">
                      <StatusBadge label={p.side} tone={p.side === 'LONG' ? 'positive' : 'negative'} />
                      <span className="font-semibold text-slate-100">{p.symbol}</span>
                      <span className="text-[10px] text-slate-400">{styleLabel(p.style)}</span>
                    </div>
                    <div className="text-[10px] font-mono text-slate-500 mt-0.5">
                      Entry ${p.entryPrice.toFixed(2)} · TP ${p.takeProfitPrice.toFixed(2)} · SL ${p.stopLossPrice.toFixed(2)}
                    </div>
                  </div>
                  <div className="text-right">
                    <div className={`font-mono font-semibold ${p.unrealizedPnlUsd >= 0 ? 'text-emerald-400' : 'text-rose-400'}`}>
                      {fmtUsdSigned(p.unrealizedPnlUsd, 2)}
                    </div>
                    <button
                      type="button"
                      onClick={() => void runAction('cls', async () => (await closeScalpPositionApi(p.id)).state)}
                      className="text-[10px] text-slate-400 hover:text-rose-300 underline"
                    >
                      Close Paper
                    </button>
                  </div>
                </div>
              ))}
            </div>
          ) : (
            <p className="text-xs text-slate-500">No open scalp paper positions — staying in cash until cost-adjusted edge clears filters.</p>
          )}
        </Panel>

        <Panel className="overflow-hidden">
          <div className="px-5 py-3.5 border-b border-slate-800/80 flex items-center justify-between">
            <h4 className="text-sm font-semibold text-slate-100">Scalp Activity Log</h4>
            <span className="text-[11px] text-slate-500">Today: {fmtUsdSigned(state?.todayRealizedPnlUsd ?? 0, 2)} ({state?.todayTradesCount ?? 0}t)</span>
          </div>
          <div className="max-h-60 overflow-y-auto divide-y divide-slate-800/50">
            {!state || state.events.length === 0 ? (
              <p className="p-5 text-xs text-slate-500">No scalp events recorded yet.</p>
            ) : (
              state.events.slice(0, 18).map((ev) => (
                <div key={ev.id} className="px-4 py-2 text-[11px] flex items-start gap-2">
                  <StatusBadge
                    label={ev.type}
                    tone={
                      ev.type === 'ORDER_OPENED' || ev.type === 'PROFIT_LOCK'
                        ? 'info'
                        : ev.type === 'CIRCUIT_BREAKER' || ev.type === 'ERROR'
                          ? 'negative'
                          : ev.type === 'FILTER_REJECT' || ev.type === 'COOLDOWN'
                            ? 'warning'
                            : 'neutral'
                    }
                  />
                  <span className="text-slate-300 flex-1">{ev.message}</span>
                  <span className="text-slate-500 font-mono shrink-0">{new Date(ev.timestamp).toLocaleTimeString()}</span>
                </div>
              ))
            )}
          </div>
        </Panel>
      </div>
    </div>
  );
}
