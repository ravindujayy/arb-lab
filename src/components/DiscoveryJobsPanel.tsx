import { useCallback, useEffect, useState } from 'react';
import { Ban, Pause, Play, RefreshCw, Search } from 'lucide-react';
import type {
  AiPlatformState,
  MarketInterval,
  SearchCandidateResult,
  SearchJobSummary,
  StrategyFamily,
} from '../aiTypes';
import {
  cancelSearchJob,
  listSearchJobs,
  pauseSearchJob,
  resumeSearchJob,
  saveStrategy,
  startSearchJob,
} from '../services/aiClient';
import { Panel, StatusBadge } from './ui';

const FAMILY_LABELS: Array<{ id: StrategyFamily; label: string }> = [
  { id: 'adx_ema_trend', label: 'ADX + EMA + DI' },
  { id: 'multi_indicator', label: 'Multi (ADX+ST+EMA)' },
  { id: 'supertrend', label: 'SuperTrend' },
  { id: 'ema_cross', label: 'EMA Cross' },
  { id: 'macd_trend', label: 'MACD Trend' },
  { id: 'rsi_reversion', label: 'RSI Reversion' },
  { id: 'bb_reversion', label: 'BB Reversion' },
];

function fmtDuration(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms)) return '—';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const sec = Math.round(ms / 1000);
  if (sec < 60) return `${sec}s`;
  const m = Math.floor(sec / 60);
  return `${m}m ${sec % 60}s`;
}

function jobTone(
  status: SearchJobSummary['status']
): 'positive' | 'negative' | 'warning' | 'info' | 'neutral' {
  switch (status) {
    case 'COMPLETED':
      return 'positive';
    case 'RUNNING':
    case 'QUEUED':
      return 'info';
    case 'PAUSED':
      return 'warning';
    case 'FAILED':
    case 'CANCELLED':
      return 'negative';
  }
}

interface DiscoveryJobsPanelProps {
  aiState: AiPlatformState | null;
  focusSymbol: string;
  focusInterval: MarketInterval;
  onUpdateAiState: (state: AiPlatformState) => void;
  onNotice: (msg: string) => void;
  onError: (msg: string) => void;
}

export function DiscoveryJobsPanel({
  aiState,
  focusSymbol,
  focusInterval,
  onUpdateAiState,
  onNotice,
  onError,
}: DiscoveryJobsPanelProps) {
  const [jobs, setJobs] = useState<SearchJobSummary[]>([]);
  const [selectedJobId, setSelectedJobId] = useState<string>('');
  const [symbol, setSymbol] = useState(focusSymbol);
  const [interval, setIntervalVal] = useState<MarketInterval>(
    focusInterval === '1m' || focusInterval === '5m' ? '4h' : focusInterval
  );
  const [limit, setLimit] = useState('800');
  const [maxCombinations, setMaxCombinations] = useState('36');
  const [concurrency, setConcurrency] = useState('1');
  const [includeShort, setIncludeShort] = useState(true);
  const [families, setFamilies] = useState<StrategyFamily[]>([
    'adx_ema_trend',
    'multi_indicator',
    'supertrend',
    'ema_cross',
    'macd_trend',
    'bb_reversion',
  ]);
  const [busy, setBusy] = useState(false);

  const loadJobs = useCallback(async () => {
    try {
      const res = await listSearchJobs();
      setJobs(res.jobs);
      setSelectedJobId((prev) => prev || res.jobs[0]?.id || '');
    } catch {
      // Keep quiet during background polling
    }
  }, []);

  useEffect(() => {
    void loadJobs();
  }, [loadJobs]);

  const hasActiveJob = jobs.some((j) => j.status === 'QUEUED' || j.status === 'RUNNING');

  useEffect(() => {
    if (!hasActiveJob) return;
    const t = setInterval(() => {
      void loadJobs();
    }, 1500);
    return () => clearInterval(t);
  }, [hasActiveJob, loadJobs]);

  const toggleFamily = (id: StrategyFamily) => {
    setFamilies((prev) =>
      prev.includes(id)
        ? prev.length > 1
          ? prev.filter((f) => f !== id)
          : prev
        : [...prev, id]
    );
  };

  const handleStart = async () => {
    setBusy(true);
    try {
      const res = await startSearchJob({
        symbol,
        interval,
        limit: Number(limit) || 800,
        startingBalanceUsd: aiState?.risk.aiStartingCapitalUsd ?? 10_000,
        families,
        maxCombinations: Number(maxCombinations) || 36,
        concurrency: Number(concurrency) || 1,
        includeShort,
      });
      setJobs(res.jobs);
      setSelectedJobId(res.job.id);
      onNotice(`Started background strategy search job ${res.job.id} (${res.job.totalCombinations} combinations).`);
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleControl = async (
    action: 'pause' | 'resume' | 'cancel',
    jobId: string
  ) => {
    try {
      const res =
        action === 'pause'
          ? await pauseSearchJob(jobId)
          : action === 'resume'
            ? await resumeSearchJob(jobId)
            : await cancelSearchJob(jobId);
      setJobs(res.jobs);
      onNotice(`Job ${jobId} → ${res.job.status}`);
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleSaveCandidate = async (c: SearchCandidateResult) => {
    try {
      const res = await saveStrategy({
        config: { ...c.config, name: `${c.config.name} [${c.paramHash.slice(0, 6)}]` },
        explanation: {
          entryRationale: `Discovered via multi-objective out-of-sample search (${c.label}, hash ${c.paramHash}).`,
          exitRationale: `ATR stop ${c.config.risk.stopLossValue}× / target ${c.config.risk.takeProfitValue}×.`,
          marketRegime: `Regime stability ${c.regimeStabilityScore}/100 · Walk-forward consistency ${c.walkForwardConsistency}%.`,
          majorRisks:
            c.rejectionReasons.length > 0
              ? c.rejectionReasons
              : ['Paper trade forward before trusting historical edge.'],
          weaknesses: [
            `Full-sample DD ${c.fullMetrics.maxDrawdownPct.toFixed(2)}% · Risk score ${c.riskScore}/100`,
          ],
        },
        source: 'optimized',
      });
      onUpdateAiState(res.state);
      onNotice(`Saved "${res.strategy.config.name}" to Library as DRAFT.`);
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    }
  };

  const activeJob = jobs.find((j) => j.id === selectedJobId) ?? jobs[0] ?? null;

  return (
    <div className="space-y-6">
      <Panel className="p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-sm font-semibold text-slate-100">
              Resumable Strategy Discovery Engine
            </h2>
            <p className="text-xs text-slate-400">
              Bounded background search with deterministic parameter hashes, incremental disk checkpoints, pause/resume/cancel, and restart recovery.
            </p>
          </div>
          <button
            type="button"
            onClick={() => void loadJobs()}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-xs text-slate-200"
          >
            <RefreshCw className="w-3.5 h-3.5" />
            Refresh
          </button>
        </div>

        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3 text-xs">
          <label>
            <span className="text-slate-400">Symbol</span>
            <select
              value={symbol}
              onChange={(e) => setSymbol(e.target.value)}
              className="mt-1 w-full bg-[#0b1222] border border-slate-700/80 rounded-lg px-2.5 py-2 text-slate-100"
            >
              {(aiState?.symbols ?? ['BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'BNBUSDT']).map((sym) => (
                <option key={sym} value={sym}>
                  {sym}
                </option>
              ))}
            </select>
          </label>
          <label>
            <span className="text-slate-400">Timeframe</span>
            <select
              value={interval}
              onChange={(e) => setIntervalVal(e.target.value as MarketInterval)}
              className="mt-1 w-full bg-[#0b1222] border border-slate-700/80 rounded-lg px-2.5 py-2 text-slate-100"
            >
              {(['15m', '1h', '4h', '1d'] as MarketInterval[]).map((tf) => (
                <option key={tf} value={tf}>
                  {tf}
                </option>
              ))}
            </select>
          </label>
          <label>
            <span className="text-slate-400">History Bars</span>
            <input
              type="number"
              min={180}
              max={1000}
              value={limit}
              onChange={(e) => setLimit(e.target.value)}
              className="mt-1 w-full bg-[#0b1222] border border-slate-700/80 rounded-lg px-2.5 py-2 font-mono text-slate-100"
            />
          </label>
          <label>
            <span className="text-slate-400">Max Combos</span>
            <input
              type="number"
              min={1}
              max={200}
              value={maxCombinations}
              onChange={(e) => setMaxCombinations(e.target.value)}
              className="mt-1 w-full bg-[#0b1222] border border-slate-700/80 rounded-lg px-2.5 py-2 font-mono text-slate-100"
            />
          </label>
          <label>
            <span className="text-slate-400">Workers</span>
            <select
              value={concurrency}
              onChange={(e) => setConcurrency(e.target.value)}
              className="mt-1 w-full bg-[#0b1222] border border-slate-700/80 rounded-lg px-2.5 py-2 font-mono text-slate-100"
            >
              <option value="1">1 (safe)</option>
              <option value="2">2</option>
              <option value="3">3</option>
              <option value="4">4</option>
            </select>
          </label>
          <label className="flex items-end gap-2 pb-2 text-slate-300 cursor-pointer">
            <input
              type="checkbox"
              checked={includeShort}
              onChange={(e) => setIncludeShort(e.target.checked)}
              className="rounded border-slate-600 bg-[#0b1222]"
            />
            <span>Long + Short</span>
          </label>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap gap-1.5 text-[11px]">
            {FAMILY_LABELS.map((fam) => {
              const active = families.includes(fam.id);
              return (
                <button
                  key={fam.id}
                  type="button"
                  onClick={() => toggleFamily(fam.id)}
                  className={`px-2.5 py-1 rounded-lg border transition-colors ${
                    active
                      ? 'bg-[#182540] border-blue-500/40 text-[#afddff]'
                      : 'bg-[#0b1222] border-slate-800 text-slate-500 hover:text-slate-300'
                  }`}
                >
                  {fam.label}
                </button>
              );
            })}
          </div>
          <button
            type="button"
            onClick={() => void handleStart()}
            disabled={busy}
            className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-blue-600 hover:bg-blue-500 text-xs font-semibold text-white disabled:opacity-50"
          >
            <Search className="w-3.5 h-3.5" />
            {busy ? 'Queueing…' : 'Start Discovery Job'}
          </button>
        </div>
      </Panel>

      {/* Jobs list + active job details */}
      {jobs.length === 0 ? (
        <Panel className="p-8 text-center text-xs text-slate-500">
          No discovery jobs yet. Start a bounded search above to evaluate strategies across train / validation / test splits and market regimes.
        </Panel>
      ) : (
        <div className="space-y-4">
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3">
            {jobs.slice(0, 6).map((j) => (
              <button
                key={j.id}
                type="button"
                onClick={() => setSelectedJobId(j.id)}
                className={`text-left rounded-xl border p-3.5 transition-colors text-xs ${
                  activeJob?.id === j.id
                    ? 'bg-[#141f35] border-blue-500/40'
                    : 'bg-[#0f1729] border-slate-800/80 hover:border-slate-700'
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="font-mono font-semibold text-slate-100">
                    {j.config.symbol} · {j.config.interval}
                  </span>
                  <StatusBadge label={j.status} tone={jobTone(j.status)} />
                </div>
                <div className="mt-2 h-1.5 w-full rounded-full bg-slate-800 overflow-hidden">
                  <div
                    className="h-full bg-blue-500 transition-all"
                    style={{ width: `${Math.min(100, j.progressPct)}%` }}
                  />
                </div>
                <p className="mt-2 font-mono text-[11px] text-slate-400">
                  {j.testedCount}/{j.totalCombinations} ({j.progressPct.toFixed(0)}%) · Pass {j.passedCount} · Fail {j.failedCount} · {fmtDuration(j.elapsedMs)}
                </p>
              </button>
            ))}
          </div>

          {activeJob && (
            <Panel className="overflow-hidden">
              <div className="px-5 py-4 border-b border-slate-800/80 flex flex-wrap items-center justify-between gap-3">
                <div>
                  <h3 className="text-sm font-semibold text-slate-100 flex items-center gap-2">
                    Job {activeJob.id} · {activeJob.config.symbol} {activeJob.config.interval}
                    <StatusBadge label={activeJob.status} tone={jobTone(activeJob.status)} />
                  </h3>
                  <p className="text-xs text-slate-400 font-mono mt-0.5">
                    Tested {activeJob.testedCount}/{activeJob.totalCombinations} · Remaining {activeJob.remainingCount} · Passed {activeJob.passedCount} · Failed {activeJob.failedCount} · Elapsed {fmtDuration(activeJob.elapsedMs)} · ETA {fmtDuration(activeJob.etaMs)}
                  </p>
                </div>
                <div className="flex items-center gap-2">
                  {(activeJob.status === 'RUNNING' || activeJob.status === 'QUEUED') && (
                    <button
                      type="button"
                      onClick={() => void handleControl('pause', activeJob.id)}
                      className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-amber-500/20 text-amber-200 hover:bg-amber-500/30 text-xs"
                    >
                      <Pause className="w-3.5 h-3.5" />
                      Pause
                    </button>
                  )}
                  {activeJob.status === 'PAUSED' && (
                    <button
                      type="button"
                      onClick={() => void handleControl('resume', activeJob.id)}
                      className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-emerald-500/20 text-emerald-200 hover:bg-emerald-500/30 text-xs"
                    >
                      <Play className="w-3.5 h-3.5" />
                      Resume
                    </button>
                  )}
                  {(activeJob.status === 'RUNNING' ||
                    activeJob.status === 'QUEUED' ||
                    activeJob.status === 'PAUSED') && (
                    <button
                      type="button"
                      onClick={() => void handleControl('cancel', activeJob.id)}
                      className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-rose-500/20 text-rose-200 hover:bg-rose-500/30 text-xs"
                    >
                      <Ban className="w-3.5 h-3.5" />
                      Cancel
                    </button>
                  )}
                </div>
              </div>

              {activeJob.error && (
                <div className="mx-5 mt-4 rounded-lg border border-rose-500/30 bg-rose-500/10 p-3 text-xs text-rose-200">
                  {activeJob.error}
                </div>
              )}

              <div className="overflow-x-auto">
                <table className="w-full text-xs text-left">
                  <thead className="bg-[#0b1222] text-slate-400">
                    <tr>
                      <th className="px-4 py-2.5">Candidate</th>
                      <th className="px-4 py-2.5 text-right">Full Net</th>
                      <th className="px-4 py-2.5 text-right">OOS (Val+Test)</th>
                      <th className="px-4 py-2.5 text-right">PF / RF</th>
                      <th className="px-4 py-2.5 text-right">DD %</th>
                      <th className="px-4 py-2.5 text-right">WF / Regime</th>
                      <th className="px-4 py-2.5 text-right">Risk</th>
                      <th className="px-4 py-2.5">Status</th>
                      <th className="px-4 py-2.5 text-right">Action</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-800/70">
                    {activeJob.topResults.map((c) => {
                      const oosNet = c.validationMetrics.netProfitUsd + c.testMetrics.netProfitUsd;
                      return (
                        <tr key={c.paramHash} className="hover:bg-[#141f35]/40">
                          <td className="px-4 py-2.5">
                            <p className="font-medium text-slate-100">{c.label}</p>
                            <p className="text-[10px] font-mono text-slate-500">
                              {c.family} · {c.fullMetrics.totalTrades}t · {c.paramHash.slice(0, 8)}
                            </p>
                          </td>
                          <td
                            className={`px-4 py-2.5 text-right font-mono font-semibold ${
                              c.fullMetrics.netProfitUsd > 0 ? 'text-emerald-400' : 'text-rose-400'
                            }`}
                          >
                            {c.fullMetrics.returnPct >= 0 ? '+' : ''}
                            {c.fullMetrics.returnPct.toFixed(2)}%
                          </td>
                          <td
                            className={`px-4 py-2.5 text-right font-mono ${
                              oosNet > 0 ? 'text-emerald-400' : 'text-rose-400'
                            }`}
                          >
                            {oosNet >= 0 ? '+' : ''}${oosNet.toFixed(0)}
                          </td>
                          <td className="px-4 py-2.5 text-right font-mono text-slate-300">
                            {c.fullMetrics.profitFactor?.toFixed(2) ?? '—'} /{' '}
                            {c.recoveryFactor?.toFixed(2) ?? '—'}
                          </td>
                          <td className="px-4 py-2.5 text-right font-mono text-slate-300">
                            -{c.fullMetrics.maxDrawdownPct.toFixed(1)}%
                          </td>
                          <td className="px-4 py-2.5 text-right font-mono text-slate-300">
                            {c.walkForwardConsistency}% / {c.regimeStabilityScore}
                          </td>
                          <td className="px-4 py-2.5 text-right font-mono text-slate-300">
                            {c.riskScore}
                          </td>
                          <td className="px-4 py-2.5">
                            <StatusBadge
                              label={c.passed ? 'PASS' : 'REJECT'}
                              tone={c.passed ? 'positive' : 'negative'}
                            />
                            {!c.passed && c.rejectionReasons[0] && (
                              <p className="text-[10px] text-slate-500 mt-0.5 max-w-[180px] truncate" title={c.rejectionReasons.join('; ')}>
                                {c.rejectionReasons[0]}
                              </p>
                            )}
                          </td>
                          <td className="px-4 py-2.5 text-right">
                            <button
                              type="button"
                              onClick={() => void handleSaveCandidate(c)}
                              className="px-2.5 py-1 rounded bg-slate-800 hover:bg-slate-700 text-slate-200 whitespace-nowrap"
                            >
                              Save Draft
                            </button>
                          </td>
                        </tr>
                      );
                    })}
                    {activeJob.topResults.length === 0 && (
                      <tr>
                        <td colSpan={9} className="px-4 py-6 text-center text-slate-500">
                          Evaluating candidates…
                        </td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>
            </Panel>
          )}
        </div>
      )}
    </div>
  );
}
