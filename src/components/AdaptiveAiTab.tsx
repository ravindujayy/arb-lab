import { useCallback, useEffect, useState } from 'react';
import {
  Activity,
  Brain,
  Pause,
  Play,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  ShieldCheck,
  TrendingUp,
} from 'lucide-react';
import {
  Area,
  AreaChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import {
  SPECIALIST_CATALOG,
  type AdaptiveAiState,
  type AdaptiveRegime,
  type SpecialistId,
  type ValidationVerdict,
} from '../adaptiveTypes';
import type { MarketInterval } from '../aiTypes';
import {
  applyAdaptiveConfig,
  closeAdaptivePosition,
  controlAdaptiveDiscoveryApi,
  fetchAdaptiveState,
  rollbackAdaptiveConfig,
  runAdaptiveBacktestApi,
  runAdaptiveValidationApi,
  runMultiAssetResearchApi,
  setAdaptiveEmergencyPause,
  setAdaptiveInterval,
  startAdaptiveDiscoveryApi,
  toggleAdaptiveEngine,
  triggerAdaptiveTick,
} from '../services/adaptiveClient';
import {
  fmtRelativeTime,
  fmtUsdPlain,
  fmtUsdSigned,
  KpiCard,
  PageHeader,
  Panel,
  StatusBadge,
} from './ui';
import { ScalpEnginePanel } from './ScalpEnginePanel';

type SubView = 'live' | 'frequent' | 'validation' | 'multi-asset' | 'discovery' | 'adaptation';

function regimeTone(regime: AdaptiveRegime): 'positive' | 'negative' | 'warning' | 'info' | 'neutral' {
  switch (regime) {
    case 'STRONG_UPTREND':
      return 'positive';
    case 'STRONG_DOWNTREND':
      return 'negative';
    case 'HIGH_VOLATILITY':
      return 'warning';
    case 'LOW_VOLATILITY':
    case 'TRANSITION':
      return 'info';
    default:
      return 'neutral';
  }
}

function verdictTone(v: ValidationVerdict): 'positive' | 'negative' | 'warning' {
  if (v === 'VALIDATED') return 'positive';
  if (v === 'REJECTED') return 'negative';
  return 'warning';
}

function specialistLabel(id: SpecialistId | null | undefined): string {
  if (!id) return 'None';
  return SPECIALIST_CATALOG.find((s) => s.id === id)?.shortName ?? id;
}

export function AdaptiveAiTab() {
  const [state, setState] = useState<AdaptiveAiState | null>(null);
  const [view, setView] = useState<SubView>('live');
  const [symbol, setSymbol] = useState('BTCUSDT');
  const [interval, setIntervalVal] = useState<MarketInterval>('4h');
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const s = await fetchAdaptiveState();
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

  const runAction = async (key: string, fn: () => Promise<AdaptiveAiState>, okMsg?: string) => {
    setBusy(key);
    setError(null);
    setNotice(null);
    try {
      const next = await fn();
      setState(next);
      if (okMsg) setNotice(okMsg);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };

  const decision = state?.latestDecisions[symbol] ?? Object.values(state?.latestDecisions ?? {})[0] ?? null;
  const summary = state?.summary;
  const runtime = state?.runtime;
  const val = state?.lastValidation;
  const bt = state?.lastBacktest;
  const multi = state?.lastMultiAssetReport;

  return (
    <div className="space-y-6">
      <PageHeader
        title="Adaptive AI Trading"
        subtitle="Regime-adaptive 5-specialist ensemble with online forward-only HMM regime detection, causal GBDT + Logistic Regression forecasting, conservative cost gates, strict purged validation, and continuous server-side PAPER execution."
        actions={
          <>
            <StatusBadge label="PAPER ONLY · LIVE LOCKED" tone="info" />
            {runtime && (
              <button
                type="button"
                disabled={busy !== null}
                onClick={() =>
                  void runAction(
                    'toggle',
                    async () => (await toggleAdaptiveEngine(!runtime.autoEnabled)).state,
                    runtime.autoEnabled ? 'Auto PAPER runner paused.' : 'Auto PAPER runner started.'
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
                  const res = await triggerAdaptiveTick();
                  setNotice(res.status);
                  return res.state;
                })
              }
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-blue-600/20 text-blue-300 border border-blue-500/30 hover:bg-blue-600/30 disabled:opacity-50"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${busy === 'tick' ? 'animate-spin' : ''}`} />
              Evaluate Now
            </button>
            {runtime && (
              <button
                type="button"
                disabled={busy !== null}
                onClick={() =>
                  void runAction(
                    'emergency',
                    async () =>
                      (await setAdaptiveEmergencyPause(!runtime.emergencyPaused, 'Manual emergency pause')).state,
                    runtime.emergencyPaused ? 'Emergency pause cleared.' : 'Emergency pause engaged.'
                  )
                }
                className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold border transition-colors ${
                  runtime.emergencyPaused
                    ? 'bg-rose-500/20 text-rose-200 border-rose-500/40'
                    : 'bg-slate-900 text-rose-300 border-rose-500/30 hover:bg-rose-500/10'
                }`}
              >
                <ShieldAlert className="w-3.5 h-3.5" />
                {runtime.emergencyPaused ? 'Resume Safety' : 'Emergency Pause'}
              </button>
            )}
          </>
        }
      />

      {error && (
        <div className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-4 py-2.5 text-xs text-rose-200">
          {error}
        </div>
      )}
      {notice && (
        <div className="rounded-lg border border-blue-500/30 bg-blue-500/10 px-4 py-2.5 text-xs text-blue-200">
          {notice}
        </div>
      )}

      {/* Top KPI Row */}
      <div className="grid grid-cols-2 lg:grid-cols-6 gap-4">
        <KpiCard
          label="Active Specialist"
          value={specialistLabel(decision?.selectedSpecialist)}
          meta={decision ? `${decision.symbol} · ${decision.interval}` : 'Awaiting first evaluation'}
          tone="info"
        />
        <KpiCard
          label="Market Regime (HMM)"
          value={decision ? decision.regime.regime.replace('_', ' ') : '—'}
          meta={decision ? `Filter score ${(decision.regime.confidence * 100).toFixed(0)}% · ADX ${decision.regime.features.adx.toFixed(1)}` : 'Online forward filter · uncalibrated'}
          tone={decision ? regimeTone(decision.regime.regime) : 'neutral'}
        />
        <KpiCard
          label="AI Signal & Edge"
          value={decision ? decision.finalSignal : '—'}
          meta={
            decision
              ? `Conf ${(decision.confidence * 100).toFixed(0)}% · Edge ${decision.costGate.expectedEdgeAfterCostsPct >= 0 ? '+' : ''}${decision.costGate.expectedEdgeAfterCostsPct.toFixed(2)}%`
              : 'After fees/slip/spread'
          }
          tone={decision?.finalSignal === 'LONG' ? 'positive' : decision?.finalSignal === 'SHORT' ? 'negative' : 'neutral'}
        />
        <KpiCard
          label="Adaptive Equity"
          value={summary ? fmtUsdPlain(summary.totalEquityUsd, 2) : '—'}
          meta={summary ? `ROI ${summary.totalReturnPct >= 0 ? '+' : ''}${summary.totalReturnPct.toFixed(2)}% · DD ${summary.currentDrawdownPct.toFixed(2)}%` : 'Paper capital'}
          tone={summary && summary.totalReturnPct > 0 ? 'positive' : summary && summary.totalReturnPct < 0 ? 'negative' : 'neutral'}
        />
        <KpiCard
          label="Realized / Unrealized"
          value={summary ? fmtUsdSigned(summary.realizedPnlUsd, 2) : '—'}
          meta={summary ? `Unrealized ${fmtUsdSigned(summary.unrealizedPnlUsd, 2)}` : 'Net after all costs'}
          tone={summary && summary.realizedPnlUsd > 0 ? 'positive' : summary && summary.realizedPnlUsd < 0 ? 'negative' : 'neutral'}
        />
        <KpiCard
          label="Risk / Exposure"
          value={summary ? `${summary.exposurePct.toFixed(1)}%` : '—'}
          meta={state ? `Risk/trade ${state.activeConfig.risk.riskPerTradePct}% · v${state.activeConfig.version}` : 'ATR-sized limits'}
          tone={summary && summary.exposurePct > 45 ? 'warning' : 'neutral'}
        />
      </div>

      {/* Controls & Sub-navigation */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap gap-1.5 bg-[#0f1729] border border-slate-800/80 rounded-lg p-1">
          {([
            ['live', 'Live Ensemble & Paper'],
            ['frequent', 'Frequent / Scalp'],
            ['validation', 'Strict Validation'],
            ['multi-asset', 'Multi-Asset & Correlation'],
            ['discovery', 'Discovery Jobs'],
            ['adaptation', 'Adaptation & Versions'],
          ] as Array<[SubView, string]>).map(([id, label]) => (
            <button
              key={id}
              type="button"
              onClick={() => setView(id)}
              className={`px-3 py-1.5 rounded-md text-xs font-medium transition-colors ${
                view === id
                  ? 'bg-blue-600/25 text-blue-200 border border-blue-500/30'
                  : 'text-slate-400 hover:text-slate-200 border border-transparent'
              }`}
            >
              {label}
            </button>
          ))}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <select
            value={symbol}
            onChange={(e) => setSymbol(e.target.value)}
            className="bg-[#0f1729] border border-slate-700/80 rounded-lg px-2.5 py-1.5 text-xs text-slate-200"
          >
            {(runtime?.symbols ?? ['BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'BNBUSDT']).map((sym) => (
              <option key={sym} value={sym}>
                {sym}
              </option>
            ))}
          </select>
          <select
            value={interval}
            onChange={(e) => {
              const next = e.target.value as MarketInterval;
              setIntervalVal(next);
              void runAction('int', async () => (await setAdaptiveInterval(next)).state);
            }}
            className="bg-[#0f1729] border border-slate-700/80 rounded-lg px-2.5 py-1.5 text-xs text-slate-200"
          >
            <option value="1h">1h</option>
            <option value="4h">4h</option>
            <option value="1d">1d</option>
          </select>
          <button
            type="button"
            disabled={busy !== null}
            onClick={() =>
              void runAction(
                'bt',
                async () => {
                  const res = await runAdaptiveBacktestApi({ symbol, interval, limit: 650 });
                  setView('validation');
                  return res.state;
                },
                `Backtest finished for ${symbol} ${interval}.`
              )
            }
            className="px-3 py-1.5 rounded-lg text-xs font-medium bg-slate-800 hover:bg-slate-700 text-slate-100 border border-slate-700 disabled:opacity-50"
          >
            {busy === 'bt' ? 'Running…' : 'Backtest'}
          </button>
          <button
            type="button"
            disabled={busy !== null}
            onClick={() =>
              void runAction(
                'val',
                async () => {
                  const res = await runAdaptiveValidationApi({ symbol, interval, limit: 750 });
                  setView('validation');
                  return res.state;
                },
                `Strict validation complete for ${symbol} ${interval}.`
              )
            }
            className="px-3 py-1.5 rounded-lg text-xs font-semibold bg-emerald-600/20 hover:bg-emerald-600/30 text-emerald-200 border border-emerald-500/30 disabled:opacity-50"
          >
            {busy === 'val' ? 'Validating…' : 'Run Strict Validation'}
          </button>
        </div>
      </div>

      {/* LIVE VIEW */}
      {view === 'live' && (
        <div className="space-y-6">
          {/* Decision Explanation + HMM Probabilities */}
          <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
            <Panel className="p-5 lg:col-span-2 space-y-3">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <Brain className="w-4 h-4 text-blue-400" />
                  <h3 className="text-sm font-semibold text-slate-100">
                    Why the AI Selected This Strategy ({symbol})
                  </h3>
                </div>
                {decision && <StatusBadge label={decision.finalSignal} tone={decision.finalSignal === 'LONG' ? 'positive' : decision.finalSignal === 'SHORT' ? 'negative' : 'neutral'} />}
              </div>
              <p className="text-xs leading-relaxed text-slate-300">
                {decision?.explanation ?? 'Evaluating market regimes and specialist signals… click Evaluate Now to refresh.'}
              </p>
              {decision && (
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 pt-2 border-t border-slate-800/80 text-[11px]">
                  <div>
                    <span className="text-slate-500 block">Cost Breakdown</span>
                    <span className="font-mono text-slate-200">{decision.costGate.totalEstimatedCostPct.toFixed(3)}%</span>
                  </div>
                  <div>
                    <span className="text-slate-500 block">Expected Move</span>
                    <span className="font-mono text-slate-200">{decision.costGate.expectedMovePct.toFixed(2)}%</span>
                  </div>
                  <div>
                    <span className="text-slate-500 block">Reward / Risk</span>
                    <span className="font-mono text-slate-200">{decision.costGate.rewardToRiskRatio.toFixed(2)}×</span>
                  </div>
                  <div>
                    <span className="text-slate-500 block">Cost Gate</span>
                    <span className={decision.costGate.allowed ? 'text-emerald-300 font-semibold' : 'text-amber-300 font-semibold'}>
                      {decision.costGate.allowed ? 'PASSED' : 'FILTERED'}
                    </span>
                  </div>
                </div>
              )}
              {decision?.forecast && (
                <div className="rounded-lg bg-[#0a1020] border border-slate-800/80 px-3 py-2 text-[11px] text-slate-300 flex flex-wrap gap-x-4 gap-y-1">
                  <span className="text-blue-300 font-semibold">ML Forecast (Embargoed)</span>
                  <span className="font-mono">Prob Up: {(decision.forecast.probUp * 100).toFixed(1)}%</span>
                  <span className="font-mono">LR: {(decision.forecast.lrProbUp * 100).toFixed(1)}%</span>
                  <span className="font-mono">GBDT: {(decision.forecast.gbdtProbUp * 100).toFixed(1)}%</span>
                  <span className="text-slate-400">{decision.forecast.featureSummary}</span>
                </div>
              )}
            </Panel>

            <Panel className="p-5 space-y-3">
              <div className="flex items-center justify-between">
                <h3 className="text-sm font-semibold text-slate-100">HMM Forward-Filter Distribution</h3>
                <span className="text-[11px] text-amber-300">Causal · not calibrated probabilities</span>
              </div>
              {decision ? (
                <div className="space-y-2">
                  {Object.entries(decision.regime.hmmProbabilities)
                    .sort((a, b) => b[1] - a[1])
                    .map(([reg, prob]) => (
                      <div key={reg} className="space-y-1">
                        <div className="flex justify-between text-[11px]">
                          <span className="text-slate-300">{reg.replace('_', ' ')}</span>
                          <span className="font-mono text-slate-200">{(prob * 100).toFixed(1)}%</span>
                        </div>
                        <div className="h-1.5 rounded bg-slate-800 overflow-hidden">
                          <div
                            className={`h-full ${
                              reg === decision.regime.regime ? 'bg-blue-400' : 'bg-slate-600'
                            }`}
                            style={{ width: `${Math.max(2, prob * 100)}%` }}
                          />
                        </div>
                      </div>
                    ))}
                </div>
              ) : (
                <p className="text-xs text-slate-500">No regime snapshot yet.</p>
              )}
            </Panel>
          </div>

          {/* All 5 Specialists Scoring & Paper Performance */}
          <Panel className="overflow-hidden">
            <div className="px-5 py-3.5 border-b border-slate-800/80 flex items-center justify-between">
              <h3 className="text-sm font-semibold text-slate-100">Specialist Allocation, Live Scores & Paper Performance</h3>
              <span className="text-[11px] text-slate-500">
                Cycles: {runtime?.cyclesCompleted ?? 0} · Last tick: {fmtRelativeTime(runtime?.lastTickAt)}
              </span>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-xs">
                <thead className="bg-[#0a1020] text-slate-400 text-[11px]">
                  <tr>
                    <th className="text-left px-4 py-2.5 font-medium">Specialist</th>
                    <th className="text-left px-3 py-2.5 font-medium">Signal</th>
                    <th className="text-right px-3 py-2.5 font-medium">Score</th>
                    <th className="text-right px-3 py-2.5 font-medium">Weight</th>
                    <th className="text-right px-3 py-2.5 font-medium">Regime Fit</th>
                    <th className="text-right px-3 py-2.5 font-medium">Paper Trades</th>
                    <th className="text-right px-3 py-2.5 font-medium">Paper P&L</th>
                    <th className="text-left px-4 py-2.5 font-medium">Status / Rejection</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/60">
                  {SPECIALIST_CATALOG.map((meta) => {
                    const sig = decision?.specialists.find((s) => s.specialistId === meta.id);
                    const sc = decision?.scores.find((s) => s.specialistId === meta.id);
                    const perf = summary?.bySpecialist.find((p) => p.specialistId === meta.id);
                    const isSelected = decision?.selectedSpecialist === meta.id;
                    return (
                      <tr key={meta.id} className={isSelected ? 'bg-blue-500/8' : 'hover:bg-slate-800/25'}>
                        <td className="px-4 py-2.5">
                          <div className="font-medium text-slate-100 flex items-center gap-2">
                            {meta.shortName}
                            {isSelected && <StatusBadge label="ACTIVE" tone="info" />}
                          </div>
                          <div className="text-[10px] text-slate-500">{meta.role}</div>
                        </td>
                        <td className="px-3 py-2.5">
                          <StatusBadge
                            label={sig ? `${sig.signal} ${(sig.confidence * 100).toFixed(0)}%` : '—'}
                            tone={sig?.signal === 'LONG' ? 'positive' : sig?.signal === 'SHORT' ? 'negative' : 'neutral'}
                          />
                        </td>
                        <td className="px-3 py-2.5 text-right font-mono text-slate-200">
                          {sc ? sc.totalScore.toFixed(3) : '—'}
                        </td>
                        <td className="px-3 py-2.5 text-right font-mono text-slate-300">
                          {state ? state.activeConfig.weights[meta.id].toFixed(2) : '—'}
                        </td>
                        <td className="px-3 py-2.5 text-right font-mono text-slate-300">
                          {sc ? `${(sc.regimeCompat * 100).toFixed(0)}%` : '—'}
                        </td>
                        <td className="px-3 py-2.5 text-right font-mono text-slate-300">
                          {perf ? perf.trades : 0}
                        </td>
                        <td className={`px-3 py-2.5 text-right font-mono ${perf && perf.netProfitUsd > 0 ? 'text-emerald-400' : perf && perf.netProfitUsd < 0 ? 'text-rose-400' : 'text-slate-400'}`}>
                          {perf && perf.trades > 0 ? fmtUsdSigned(perf.netProfitUsd, 2) : '—'}
                        </td>
                        <td className="px-4 py-2.5 text-[11px] text-slate-400 max-w-[260px] truncate">
                          {sc?.rejectionReason ?? sig?.rationale ?? '—'}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </Panel>

          {/* Open Positions + Recent Events */}
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            <Panel className="overflow-hidden">
              <div className="px-5 py-3.5 border-b border-slate-800/80 flex items-center justify-between">
                <h3 className="text-sm font-semibold text-slate-100">Open Paper Positions ({state?.positions.length ?? 0})</h3>
                <span className="text-[11px] text-slate-500">Max {state?.activeConfig.risk.maxConcurrentPositions ?? 3}</span>
              </div>
              {!state || state.positions.length === 0 ? (
                <p className="p-5 text-xs text-slate-500">No open adaptive paper positions. Runner monitors closed {interval} candles continuously.</p>
              ) : (
                <div className="divide-y divide-slate-800/60">
                  {state.positions.map((p) => (
                    <div key={p.id} className="px-5 py-3 flex items-center justify-between gap-3 text-xs">
                      <div>
                        <div className="flex items-center gap-2">
                          <StatusBadge label={p.side} tone={p.side === 'LONG' ? 'positive' : 'negative'} />
                          <span className="font-semibold text-slate-100">{p.symbol}</span>
                          <span className="text-[11px] text-slate-400">{specialistLabel(p.specialistId)}</span>
                        </div>
                        <div className="text-[11px] text-slate-500 font-mono mt-1">
                          Entry ${p.entryPrice.toFixed(2)} · SL ${p.stopLossPrice.toFixed(2)} · TP ${p.takeProfitPrice.toFixed(2)} · ${p.notionalUsd.toFixed(0)}
                        </div>
                      </div>
                      <div className="text-right">
                        <div className={`font-mono font-semibold ${p.unrealizedPnlUsd >= 0 ? 'text-emerald-400' : 'text-rose-400'}`}>
                          {fmtUsdSigned(p.unrealizedPnlUsd, 2)} ({p.unrealizedPnlPct.toFixed(2)}%)
                        </div>
                        <button
                          type="button"
                          onClick={() => void runAction('close', async () => (await closeAdaptivePosition(p.id)).state)}
                          className="mt-1 text-[10px] text-slate-400 hover:text-rose-300 underline"
                        >
                          Close Paper
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </Panel>

            <Panel className="overflow-hidden">
              <div className="px-5 py-3.5 border-b border-slate-800/80 flex items-center justify-between">
                <h3 className="text-sm font-semibold text-slate-100">Engine Activity & Diagnostics</h3>
                <span className="text-[11px] text-slate-500">{state?.events.length ?? 0} events</span>
              </div>
              <div className="max-h-64 overflow-y-auto divide-y divide-slate-800/50">
                {!state || state.events.length === 0 ? (
                  <p className="p-5 text-xs text-slate-500">No events logged yet.</p>
                ) : (
                  state.events.slice(0, 20).map((ev) => (
                    <div key={ev.id} className="px-4 py-2 text-[11px] flex items-start gap-2">
                      <StatusBadge
                        label={ev.type}
                        tone={
                          ev.type === 'ORDER_OPENED' || ev.type === 'ADAPTATION'
                            ? 'info'
                            : ev.type === 'CIRCUIT_BREAKER' || ev.type === 'ERROR'
                              ? 'negative'
                              : ev.type === 'COST_REJECT' || ev.type === 'RISK_BLOCK'
                                ? 'warning'
                                : 'neutral'
                        }
                      />
                      <span className="text-slate-300 flex-1">{ev.message}</span>
                      <span className="text-slate-500 shrink-0 font-mono">
                        {new Date(ev.timestamp).toLocaleTimeString()}
                      </span>
                    </div>
                  ))
                )}
              </div>
            </Panel>
          </div>
        </div>
      )}

      {/* VALIDATION VIEW */}
      {view === 'validation' && (
        <div className="space-y-6">
          {val ? (
            <>
              <Panel className="p-5 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="flex items-center gap-2.5">
                    {val.verdict === 'VALIDATED' ? (
                      <ShieldCheck className="w-5 h-5 text-emerald-400" />
                    ) : (
                      <ShieldAlert className={`w-5 h-5 ${val.verdict === 'REJECTED' ? 'text-rose-400' : 'text-amber-300'}`} />
                    )}
                    <div>
                      <h3 className="text-sm font-semibold text-slate-100">
                        Strict Purged Validation — {val.symbol} {val.interval} ({val.candleCount} bars · {val.source})
                      </h3>
                      <p className="text-[11px] text-slate-400">{val.credibilityStatement}</p>
                    </div>
                  </div>
                  <StatusBadge label={val.verdict} tone={verdictTone(val.verdict)} />
                </div>
                <div className="flex flex-wrap gap-4 text-[11px] text-slate-400 pt-2 border-t border-slate-800/80">
                  <span>Train: {val.splitInfo.trainBars} bars</span>
                  <span>Purge/Embargo: {val.splitInfo.purgeEmbargoBars} bars</span>
                  <span>Validation: {val.splitInfo.validationBars} bars</span>
                  <span>Final Test (OOS): {val.splitInfo.testBars} bars</span>
                  <span className="text-amber-300">{val.multipleTestingWarning}</span>
                </div>
                <ul className="text-xs text-slate-300 space-y-1">
                  {val.verdictReasons.map((r, i) => (
                    <li key={i}>• {r}</li>
                  ))}
                </ul>
              </Panel>

              <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
                <KpiCard
                  label="Full Sample Net ROI"
                  value={`${val.full.netRoiPct >= 0 ? '+' : ''}${val.full.netRoiPct.toFixed(2)}%`}
                  meta={`B&H ${val.full.buyAndHoldReturnPct.toFixed(2)}% · ${val.full.totalTrades}t · DD ${val.full.maxDrawdownPct.toFixed(2)}%`}
                  tone={val.full.netRoiPct > 0 ? 'positive' : 'negative'}
                />
                <KpiCard
                  label="Validation ROI"
                  value={`${val.validation.netRoiPct >= 0 ? '+' : ''}${val.validation.netRoiPct.toFixed(2)}%`}
                  meta={`${val.validation.totalTrades}t · PF ${val.validation.profitFactor?.toFixed(2) ?? '—'}`}
                  tone={val.validation.netRoiPct > 0 ? 'positive' : 'negative'}
                />
                <KpiCard
                  label="Final Test (OOS) ROI"
                  value={`${val.test.netRoiPct >= 0 ? '+' : ''}${val.test.netRoiPct.toFixed(2)}%`}
                  meta={`${val.test.totalTrades}t · PF ${val.test.profitFactor?.toFixed(2) ?? '—'}`}
                  tone={val.test.netRoiPct > 0 ? 'positive' : 'negative'}
                />
                <KpiCard
                  label="Walk-Forward Consistency"
                  value={`${val.walkForwardConsistencyPct}%`}
                  meta={val.bootstrap ? `Bootstrap P(>0): ${val.bootstrap.probPositiveExpectancyPct}%` : 'Insufficient trades for CI'}
                  tone={val.walkForwardConsistencyPct >= 60 ? 'positive' : 'warning'}
                />
              </div>

              <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
                <Panel className="p-5 space-y-3">
                  <h3 className="text-sm font-semibold text-slate-100">Walk-Forward Folds (Embargoed)</h3>
                  <table className="w-full text-xs">
                    <thead className="text-[11px] text-slate-400">
                      <tr>
                        <th className="text-left py-1">Fold</th>
                        <th className="text-right py-1">ROI</th>
                        <th className="text-right py-1">B&H</th>
                        <th className="text-right py-1">Trades</th>
                        <th className="text-right py-1">DD</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-800/60 font-mono">
                      {val.walkForwardFolds.map((f) => (
                        <tr key={f.fold}>
                          <td className="py-1.5 text-slate-300">#{f.fold} ({f.testBars}b)</td>
                          <td className={`py-1.5 text-right ${f.netRoiPct >= 0 ? 'text-emerald-400' : 'text-rose-400'}`}>
                            {f.netRoiPct >= 0 ? '+' : ''}{f.netRoiPct.toFixed(2)}%
                          </td>
                          <td className="py-1.5 text-right text-slate-400">{f.buyAndHoldPct.toFixed(2)}%</td>
                          <td className="py-1.5 text-right text-slate-300">{f.trades}</td>
                          <td className="py-1.5 text-right text-slate-300">{f.maxDrawdownPct.toFixed(2)}%</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </Panel>

                <Panel className="p-5 space-y-3">
                  <h3 className="text-sm font-semibold text-slate-100">Cost Sensitivity & Parameter Stability</h3>
                  <div className="grid grid-cols-4 gap-2 text-center">
                    {val.costSensitivity.map((c) => (
                      <div key={c.multiplier} className="rounded-lg bg-[#0a1020] border border-slate-800/80 p-2">
                        <div className="text-[10px] text-slate-400">{c.label} Cost</div>
                        <div className={`text-xs font-mono font-semibold mt-0.5 ${c.netRoiPct >= 0 ? 'text-emerald-400' : 'text-rose-400'}`}>
                          {c.netRoiPct >= 0 ? '+' : ''}{c.netRoiPct.toFixed(2)}%
                        </div>
                        <div className="text-[10px] text-slate-500">${c.totalCostsUsd.toFixed(0)}</div>
                      </div>
                    ))}
                  </div>
                  <div className="text-[11px] text-slate-300 pt-2 border-t border-slate-800/80 flex flex-wrap justify-between gap-2">
                    <span>±15% Stability: <strong className="text-slate-100">{val.parameterStability.stabilityPct}%</strong> ({val.parameterStability.profitableCount}/{val.parameterStability.perturbationsTested} profitable)</span>
                    <span className="font-mono text-slate-400">Range {val.parameterStability.minRoiPct}% to {val.parameterStability.maxRoiPct}%</span>
                  </div>
                  {val.bootstrap && (
                    <div className="text-[11px] text-slate-400 font-mono">
                      Bootstrap 95% CI mean/trade: [{val.bootstrap.ci95LowPct}%, {val.bootstrap.ci95HighPct}%] · {val.bootstrap.iterations} resamples
                    </div>
                  )}
                </Panel>
              </div>

              {/* Baselines + ML Model Comparison */}
              <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
                <Panel className="p-5 space-y-3">
                  <h3 className="text-sm font-semibold text-slate-100">Full-Sample Comparison vs Baselines</h3>
                  <table className="w-full text-xs">
                    <thead className="text-[11px] text-slate-400">
                      <tr>
                        <th className="text-left py-1">Strategy</th>
                        <th className="text-right py-1">Net ROI</th>
                        <th className="text-right py-1">Trades</th>
                        <th className="text-right py-1">PF</th>
                        <th className="text-right py-1">DD</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-800/60 font-mono">
                      <tr className="bg-blue-500/8">
                        <td className="py-1.5 text-blue-200 font-sans font-semibold">Adaptive AI Ensemble</td>
                        <td className={`py-1.5 text-right ${val.full.netRoiPct >= 0 ? 'text-emerald-400' : 'text-rose-400'}`}>
                          {val.full.netRoiPct >= 0 ? '+' : ''}{val.full.netRoiPct.toFixed(2)}%
                        </td>
                        <td className="py-1.5 text-right">{val.full.totalTrades}</td>
                        <td className="py-1.5 text-right">{val.full.profitFactor?.toFixed(2) ?? '—'}</td>
                        <td className="py-1.5 text-right">{val.full.maxDrawdownPct.toFixed(2)}%</td>
                      </tr>
                      {val.baselinesFull.map((b) => (
                        <tr key={b.name}>
                          <td className="py-1.5 text-slate-300 font-sans">{b.name}</td>
                          <td className={`py-1.5 text-right ${b.netRoiPct >= 0 ? 'text-emerald-400' : 'text-rose-400'}`}>
                            {b.netRoiPct >= 0 ? '+' : ''}{b.netRoiPct.toFixed(2)}%
                          </td>
                          <td className="py-1.5 text-right text-slate-400">{b.totalTrades}</td>
                          <td className="py-1.5 text-right text-slate-400">{b.profitFactor?.toFixed(2) ?? '—'}</td>
                          <td className="py-1.5 text-right text-slate-400">{b.maxDrawdownPct.toFixed(2)}%</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </Panel>

                <Panel className="p-5 space-y-3">
                  <h3 className="text-sm font-semibold text-slate-100">Forecast Model Evaluation (Causal Embargoed)</h3>
                  <p className="text-[11px] text-slate-400">{val.forecastReport.note}</p>
                  <div className="grid grid-cols-2 gap-3 text-xs">
                    {[val.forecastReport.logisticRegression, val.forecastReport.gbdt].map((m) => (
                      <div key={m.model} className="rounded-lg bg-[#0a1020] border border-slate-800/80 p-3 space-y-1">
                        <div className="font-semibold text-slate-100">
                          {m.model === 'logistic_regression' ? 'Logistic Regression' : 'GBDT Stump Ensemble'}
                        </div>
                        <div className="font-mono text-[11px] text-slate-300">Acc: {m.accuracyPct}% (edge {m.edgeVsNaivePct >= 0 ? '+' : ''}{m.edgeVsNaivePct}%)</div>
                        <div className="font-mono text-[11px] text-slate-400">Brier: {m.brierScore} · LogLoss: {m.logLoss}</div>
                        <div className="font-mono text-[10px] text-slate-500">Eval bars: {m.evalSamples}</div>
                      </div>
                    ))}
                  </div>
                </Panel>
              </div>

              {/* Performance by Regime */}
              <Panel className="p-5 space-y-3">
                <h3 className="text-sm font-semibold text-slate-100">Performance by Market Regime (Full Sample)</h3>
                <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-6 gap-3">
                  {val.full.byRegime.map((r) => (
                    <div key={r.regime} className="rounded-lg bg-[#0a1020] border border-slate-800/80 p-3">
                      <StatusBadge label={r.regime.replace('_', ' ')} tone={regimeTone(r.regime)} />
                      <div className={`font-mono text-sm font-semibold mt-2 ${r.netProfitUsd >= 0 ? 'text-emerald-400' : 'text-rose-400'}`}>
                        {fmtUsdSigned(r.netProfitUsd, 0)}
                      </div>
                      <div className="text-[10px] text-slate-400 mt-0.5">
                        {r.trades}t · WR {r.winRatePct.toFixed(0)}% · PF {r.profitFactor?.toFixed(2) ?? '—'}
                      </div>
                    </div>
                  ))}
                </div>
              </Panel>
            </>
          ) : (
            <Panel className="p-8 text-center space-y-2">
              <Activity className="w-6 h-6 text-slate-500 mx-auto" />
              <p className="text-sm text-slate-300">No strict validation report run yet.</p>
              <p className="text-xs text-slate-500">Click &ldquo;Run Strict Validation&rdquo; above to run purged train/val/test, walk-forward, bootstrap, stability, and cost-sensitivity checks on real exchange data.</p>
            </Panel>
          )}

          {bt && bt.equityCurve.length > 5 && (
            <Panel className="p-5 space-y-3">
              <h3 className="text-sm font-semibold text-slate-100">
                Latest Backtest Equity Curve — {bt.symbol} {bt.interval}
              </h3>
              <div className="h-56">
                <ResponsiveContainer width="100%" height="100%">
                  <AreaChart data={bt.equityCurve}>
                    <CartesianGrid strokeDasharray="3 3" stroke="#1e293b" />
                    <XAxis dataKey="time" hide />
                    <YAxis domain={['auto', 'auto']} tick={{ fill: '#64748b', fontSize: 10 }} />
                    <Tooltip
                      contentStyle={{ background: '#0f1729', border: '1px solid #334155', fontSize: 11 }}
                      labelFormatter={(t) => new Date(Number(t)).toLocaleDateString()}
                    />
                    <Area type="monotone" dataKey="equityUsd" stroke="#38bdf8" fill="#38bdf8" fillOpacity={0.12} name="Adaptive AI" />
                    <Area type="monotone" dataKey="benchmarkUsd" stroke="#64748b" fill="transparent" name="Buy & Hold" />
                  </AreaChart>
                </ResponsiveContainer>
              </div>
            </Panel>
          )}
        </div>
      )}

      {/* MULTI-ASSET VIEW */}
      {view === 'multi-asset' && (
        <div className="space-y-6">
          <Panel className="p-5 flex flex-wrap items-center justify-between gap-3">
            <div>
              <h3 className="text-sm font-semibold text-slate-100">Multi-Asset & Multi-Timeframe Matrix</h3>
              <p className="text-xs text-slate-400">
                Tests BTC, ETH, SOL, BNB across 1h, 4h, and 1d with pairwise Pearson return correlation monitoring.
              </p>
            </div>
            <button
              type="button"
              disabled={busy !== null}
              onClick={() =>
                void runAction(
                  'multi',
                  async () => (await runMultiAssetResearchApi({ symbols: ['BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'BNBUSDT'], intervals: ['1h', '4h', '1d'], limit: 650 })).state,
                  'Multi-asset research complete.'
                )
              }
              className="px-3.5 py-1.5 rounded-lg text-xs font-semibold bg-blue-600/20 text-blue-200 border border-blue-500/30 hover:bg-blue-600/30 disabled:opacity-50"
            >
              {busy === 'multi' ? 'Scanning 12 markets…' : 'Run Multi-Asset Research'}
            </button>
          </Panel>

          {multi && (
            <>
              <Panel className="p-5 space-y-2">
                <p className="text-xs text-slate-200">{multi.summary}</p>
                {multi.highCorrelationWarnings.map((w, i) => (
                  <p key={i} className="text-[11px] text-amber-300">⚠ {w}</p>
                ))}
              </Panel>
              <Panel className="overflow-hidden">
                <div className="overflow-x-auto">
                  <table className="w-full text-xs">
                    <thead className="bg-[#0a1020] text-slate-400 text-[11px]">
                      <tr>
                        <th className="text-left px-4 py-2.5">Asset / TF</th>
                        <th className="text-left px-3 py-2.5">Verdict</th>
                        <th className="text-right px-3 py-2.5">Full ROI</th>
                        <th className="text-right px-3 py-2.5">B&H</th>
                        <th className="text-right px-3 py-2.5">VAL ROI</th>
                        <th className="text-right px-3 py-2.5">TEST ROI</th>
                        <th className="text-right px-3 py-2.5">DD</th>
                        <th className="text-right px-3 py-2.5">WF %</th>
                        <th className="text-left px-4 py-2.5">Top Specialist</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-800/60 font-mono">
                      {multi.cells.map((c) => (
                        <tr key={`${c.symbol}-${c.interval}`} className="hover:bg-slate-800/25">
                          <td className="px-4 py-2 font-sans font-medium text-slate-100">{c.symbol} {c.interval}</td>
                          <td className="px-3 py-2"><StatusBadge label={c.verdict} tone={verdictTone(c.verdict)} /></td>
                          <td className={`px-3 py-2 text-right ${c.fullRoiPct >= 0 ? 'text-emerald-400' : 'text-rose-400'}`}>{c.fullRoiPct >= 0 ? '+' : ''}{c.fullRoiPct}%</td>
                          <td className="px-3 py-2 text-right text-slate-400">{c.buyAndHoldPct}%</td>
                          <td className={`px-3 py-2 text-right ${c.valRoiPct >= 0 ? 'text-emerald-400' : 'text-rose-400'}`}>{c.valRoiPct >= 0 ? '+' : ''}{c.valRoiPct}%</td>
                          <td className={`px-3 py-2 text-right ${c.testRoiPct >= 0 ? 'text-emerald-400' : 'text-rose-400'}`}>{c.testRoiPct >= 0 ? '+' : ''}{c.testRoiPct}% ({c.testTrades}t)</td>
                          <td className="px-3 py-2 text-right text-slate-300">{c.maxDrawdownPct}%</td>
                          <td className="px-3 py-2 text-right text-slate-300">{c.walkForwardConsistencyPct}%</td>
                          <td className="px-4 py-2 font-sans text-slate-300">{specialistLabel(c.topSpecialist)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </Panel>

              <Panel className="p-5 space-y-3">
                <h3 className="text-sm font-semibold text-slate-100">Return Correlation Matrix</h3>
                <div className="overflow-x-auto">
                  <table className="text-xs font-mono">
                    <thead>
                      <tr>
                        <th className="px-3 py-1" />
                        {multi.symbols.map((s) => (
                          <th key={s} className="px-3 py-1 text-slate-400">{s}</th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {multi.symbols.map((row) => (
                        <tr key={row}>
                          <td className="px-3 py-1 font-semibold text-slate-300">{row}</td>
                          {multi.symbols.map((col) => {
                            const v = multi.correlationMatrix[row]?.[col] ?? 0;
                            return (
                              <td
                                key={col}
                                className={`px-3 py-1 text-center rounded ${
                                  row === col ? 'text-slate-500' : v >= 0.72 ? 'text-amber-300' : 'text-slate-200'
                                }`}
                              >
                                {v.toFixed(2)}
                              </td>
                            );
                          })}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </Panel>
            </>
          )}
        </div>
      )}

      {/* DISCOVERY JOBS VIEW */}
      {view === 'discovery' && (
        <div className="space-y-4">
          <Panel className="p-5 flex flex-wrap items-center justify-between gap-3">
            <div>
              <h3 className="text-sm font-semibold text-slate-100">Bounded Resumable Adaptive Discovery</h3>
              <p className="text-xs text-slate-400">
                Ranks strictly on TRAIN + VALIDATION (never on final TEST). Total configs evaluated all-time: <strong className="text-slate-200">{state?.totalConfigsTestedAllTime ?? 0}</strong>.
              </p>
            </div>
            <button
              type="button"
              disabled={busy !== null}
              onClick={() =>
                void runAction(
                  'disc',
                  async () => (await startAdaptiveDiscoveryApi({ symbol, interval, limit: 650, maxCombinations: 16 })).state,
                  `Started adaptive discovery job for ${symbol} ${interval}.`
                )
              }
              className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg text-xs font-semibold bg-blue-600/20 text-blue-200 border border-blue-500/30 hover:bg-blue-600/30"
            >
              <TrendingUp className="w-3.5 h-3.5" />
              Start Bounded Search (16)
            </button>
          </Panel>

          {(state?.discoveryJobs ?? []).map((job) => (
            <Panel key={job.id} className="p-5 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <StatusBadge label={job.status} tone={job.status === 'COMPLETED' ? 'positive' : job.status === 'FAILED' ? 'negative' : 'info'} />
                  <span className="text-xs font-semibold text-slate-100">{job.symbol} {job.interval}</span>
                  <span className="text-[11px] font-mono text-slate-400">
                    {job.testedCount}/{job.totalCombinations} ({job.progressPct}%) · {job.elapsedMs}ms · Pass {job.passedCount} / Inconcl {job.inconclusiveCount}
                  </span>
                </div>
                <div className="flex gap-1.5">
                  {job.status === 'RUNNING' && (
                    <button type="button" onClick={() => void runAction('dp', async () => (await controlAdaptiveDiscoveryApi(job.id, 'pause')).state)} className="px-2 py-1 text-[11px] rounded bg-slate-800 text-slate-200">Pause</button>
                  )}
                  {job.status === 'PAUSED' && (
                    <button type="button" onClick={() => void runAction('dr', async () => (await controlAdaptiveDiscoveryApi(job.id, 'resume')).state)} className="px-2 py-1 text-[11px] rounded bg-blue-600/20 text-blue-200">Resume</button>
                  )}
                  {(job.status === 'RUNNING' || job.status === 'PAUSED') && (
                    <button type="button" onClick={() => void runAction('dc', async () => (await controlAdaptiveDiscoveryApi(job.id, 'cancel')).state)} className="px-2 py-1 text-[11px] rounded bg-rose-500/20 text-rose-200">Cancel</button>
                  )}
                </div>
              </div>
              {job.topCandidates.length > 0 && (
                <div className="overflow-x-auto">
                  <table className="w-full text-[11px] font-mono">
                    <thead className="text-slate-400">
                      <tr>
                        <th className="text-left py-1">Candidate</th>
                        <th className="text-right py-1">Train</th>
                        <th className="text-right py-1">VAL</th>
                        <th className="text-right py-1">TEST (Holdout)</th>
                        <th className="text-left py-1 px-2">Verdict</th>
                        <th className="text-right py-1">Action</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-800/50">
                      {job.topCandidates.slice(0, 6).map((c) => (
                        <tr key={c.id}>
                          <td className="py-1.5 font-sans text-slate-200">{c.label}</td>
                          <td className="py-1.5 text-right text-slate-400">{c.trainRoiPct}%</td>
                          <td className={`py-1.5 text-right ${c.valRoiPct >= 0 ? 'text-emerald-400' : 'text-rose-400'}`}>{c.valRoiPct}% ({c.valTrades}t)</td>
                          <td className={`py-1.5 text-right ${c.testRoiPct >= 0 ? 'text-emerald-400' : 'text-rose-400'}`}>{c.testRoiPct}% ({c.testTrades}t)</td>
                          <td className="py-1.5 px-2"><StatusBadge label={c.verdict} tone={verdictTone(c.verdict)} /></td>
                          <td className="py-1.5 text-right">
                            <button
                              type="button"
                              onClick={() =>
                                void runAction(
                                  'apply',
                                  async () => (await applyAdaptiveConfig(c.config, `Promoted ${c.label} (${job.id})`)).state,
                                  `Applied ${c.label} (risk limits preserved).`
                                )
                              }
                              className="text-blue-300 hover:underline font-sans"
                            >
                              Promote
                            </button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </Panel>
          ))}
        </div>
      )}

      {/* ADAPTATION & VERSIONS VIEW */}
      {view === 'adaptation' && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          <Panel className="p-5 space-y-3">
            <h3 className="text-sm font-semibold text-slate-100">Configuration Versions & Rollback</h3>
            <p className="text-[11px] text-slate-400">
              Every adaptation or promotion creates an immutable snapshot. Hard risk limits are never mutated by online adaptation.
            </p>
            <div className="divide-y divide-slate-800/60 max-h-80 overflow-y-auto">
              {(state?.configVersions ?? []).map((v) => (
                <div key={v.version} className="py-2.5 flex items-center justify-between text-xs gap-2">
                  <div>
                    <div className="font-semibold text-slate-200 flex items-center gap-2">
                      v{v.version}
                      {state?.activeConfig.version === v.version && <StatusBadge label="CURRENT" tone="positive" />}
                    </div>
                    <div className="text-[10px] text-slate-500 font-mono">
                      ADX&gt;{v.adxTrendThreshold} · SL{v.trendSlAtr}/TP{v.trendTpAtr} · Edge {v.costs.minEdgeMultiple}× · {new Date(v.createdAt).toLocaleString()}
                    </div>
                  </div>
                  {state?.activeConfig.version !== v.version && (
                    <button
                      type="button"
                      onClick={() =>
                        void runAction(
                          'rb',
                          async () => (await rollbackAdaptiveConfig(v.version)).state,
                          `Rolled back to v${v.version}.`
                        )
                      }
                      className="inline-flex items-center gap-1 px-2.5 py-1 rounded bg-slate-800 text-slate-200 hover:bg-slate-700 text-[11px]"
                    >
                      <RotateCcw className="w-3 h-3" /> Rollback
                    </button>
                  )}
                </div>
              ))}
            </div>
          </Panel>

          <Panel className="p-5 space-y-3">
            <h3 className="text-sm font-semibold text-slate-100">Online Adaptation Log</h3>
            {!state || state.adaptationEvents.length === 0 ? (
              <p className="text-xs text-slate-500">
                No automatic weight adjustments yet. Online adaptation only triggers after every 3 completed trades per specialist, clamped strictly within [0.4, 1.6].
              </p>
            ) : (
              <div className="divide-y divide-slate-800/60 max-h-80 overflow-y-auto">
                {state.adaptationEvents.map((ev) => (
                  <div key={ev.id} className="py-2.5 text-xs space-y-1">
                    <div className="flex justify-between">
                      <span className="font-mono text-blue-300">v{ev.configVersionFrom} → v{ev.configVersionTo}</span>
                      <span className="text-[10px] text-slate-500">{new Date(ev.timestamp).toLocaleString()}</span>
                    </div>
                    <p className="text-[11px] text-slate-300">{ev.reason}</p>
                  </div>
                ))}
              </div>
            )}
          </Panel>
        </div>
      )}

      {/* FREQUENT / SCALPING VIEW */}
      {view === 'frequent' && <ScalpEnginePanel />}
    </div>
  );
}
