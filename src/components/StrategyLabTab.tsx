import { useState } from 'react';
import {
  Bot,
  Compass,
  MessageSquare,
  Play,
  Send,
  SlidersHorizontal,
  Sparkles,
  Trash2,
} from 'lucide-react';
import type {
  AiPlatformState,
  MarketInterval,
  OptimizationReport,
  StrategyConfig,
  StrategyExplanation,
  StrategyRecord,
  StrategyStatus,
} from '../aiTypes';
import {
  askAiAssistant,
  deleteStrategy,
  generateAiStrategy,
  runOptimization,
  saveStrategy,
  setStrategyStatus,
} from '../services/aiClient';
import { DiscoveryJobsPanel } from './DiscoveryJobsPanel';
import { PageHeader, Panel, StatusBadge } from './ui';

type LabSection = 'generator' | 'library' | 'discovery' | 'optimizer' | 'assistant';

const STATUS_OPTIONS: StrategyStatus[] = [
  'DRAFT',
  'TESTING',
  'VALIDATED',
  'PAPER TRADING',
  'PAUSED',
  'REJECTED',
];

function statusTone(status: StrategyStatus): 'positive' | 'negative' | 'warning' | 'info' | 'neutral' {
  switch (status) {
    case 'PAPER TRADING':
      return 'positive';
    case 'VALIDATED':
      return 'info';
    case 'TESTING':
      return 'warning';
    case 'REJECTED':
      return 'negative';
    default:
      return 'neutral';
  }
}

interface StrategyLabTabProps {
  aiState: AiPlatformState | null;
  onUpdateAiState: (state: AiPlatformState) => void;
  focusSymbol: string;
  focusInterval: MarketInterval;
  onJumpToBacktest: (strategyId: string) => void;
}

export function StrategyLabTab({
  aiState,
  onUpdateAiState,
  focusSymbol,
  focusInterval,
  onJumpToBacktest,
}: StrategyLabTabProps) {
  const [section, setSection] = useState<LabSection>('generator');
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Generator state
  const [prompt, setPrompt] = useState(
    'Create a conservative BTC trend pullback strategy on 1h using EMA 20/50 alignment, RSI recovery above 40, daily EMA 50 filter, ATR stop loss and take profit.'
  );
  const [genBusy, setGenBusy] = useState(false);
  const [draftResult, setDraftResult] = useState<{
    config: StrategyConfig;
    explanation: StrategyExplanation;
    originalPrompt: string;
  } | null>(null);

  // Optimizer state
  const [optStrategyId, setOptStrategyId] = useState<string>('');
  const [optLimit, setOptLimit] = useState('500');
  const [optBusy, setOptBusy] = useState(false);
  const [activeReport, setActiveReport] = useState<OptimizationReport | null>(null);

  // Assistant state
  const [question, setQuestion] = useState('');
  const [chatBusy, setChatBusy] = useState(false);

  const strategies = aiState?.strategies ?? [];
  const selectedOptStrat = optStrategyId || strategies[0]?.id || '';

  const handleGenerate = async () => {
    setGenBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await generateAiStrategy({
        prompt,
        symbol: focusSymbol,
        timeframe: focusInterval,
      });
      setDraftResult(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setGenBusy(false);
    }
  };

  const handleSaveDraft = async () => {
    if (!draftResult) return;
    setError(null);
    try {
      const res = await saveStrategy({
        config: draftResult.config,
        explanation: draftResult.explanation,
        source: 'ai-generated',
        originalPrompt: draftResult.originalPrompt,
      });
      onUpdateAiState(res.state);
      setNotice(`Saved "${res.strategy.config.name}" to Strategy Library as DRAFT.`);
      setDraftResult(null);
      setSection('library');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleStatusChange = async (id: string, status: StrategyStatus) => {
    setError(null);
    try {
      const res = await setStrategyStatus(id, status);
      onUpdateAiState(res.state);
      setNotice(`Updated strategy status to ${status}.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleDelete = async (strat: StrategyRecord) => {
    setError(null);
    try {
      const res = await deleteStrategy(strat.id);
      onUpdateAiState(res.state);
      setNotice(`Deleted "${strat.config.name}".`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleOptimize = async () => {
    if (!selectedOptStrat) return;
    setOptBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await runOptimization({
        strategyId: selectedOptStrat,
        startingBalanceUsd: aiState?.risk.aiStartingCapitalUsd ?? 10_000,
        limit: Number(optLimit) || 500,
        withAiSummary: true,
      });
      onUpdateAiState(res.state);
      setActiveReport(res.report);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setOptBusy(false);
    }
  };

  const handleSaveOptimized = async (report: OptimizationReport) => {
    if (!report.bestCandidate) return;
    setError(null);
    try {
      const res = await saveStrategy({
        config: {
          ...report.bestCandidate.config,
          name: `${report.strategyName} (OOS Opt)`,
        },
        explanation: {
          entryRationale: `Optimized variation (${report.bestCandidate.label}) selected using chronological out-of-sample evaluation.`,
          exitRationale: `Stop-loss and take-profit scaled from baseline to address: ${report.losingTradeAnalysis.dominantLossMode}.`,
          marketRegime: 'Validated only on sampled historical window — paper trade before increasing trust.',
          majorRisks: ['Overfitting risk persists on small samples', 'Real spreads/slippage can degrade results'],
          weaknesses: report.warnings.length > 0 ? report.warnings : ['Requires ongoing forward paper monitoring.'],
          aiSummary: report.aiAnalysis,
        },
        source: 'optimized',
        parentStrategyId: report.strategyId,
      });
      onUpdateAiState(res.state);
      setNotice(`Saved optimized variant "${res.strategy.config.name}" to library as DRAFT.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleAskAssistant = async () => {
    const q = question.trim();
    if (!q) return;
    setChatBusy(true);
    setError(null);
    try {
      const res = await askAiAssistant({
        question: q,
        symbol: focusSymbol,
        interval: focusInterval,
      });
      onUpdateAiState(res.state);
      setQuestion('');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setChatBusy(false);
    }
  };

  const displayReport = activeReport ?? aiState?.optimizations[0] ?? null;

  return (
    <div className="space-y-6">
      <PageHeader
        title="AI Strategy Lab"
        subtitle="Create structured rule strategies from natural language, manage versioned strategy workflows, run out-of-sample optimization, and query the grounded research assistant."
        actions={
          <StatusBadge
            label={aiState?.geminiConfigured ? 'AI Ready (Server-Side)' : 'AI Key Missing'}
            tone={aiState?.geminiConfigured ? 'positive' : 'warning'}
          />
        }
      />

      <div className="flex flex-wrap gap-1 bg-[#0f1729] border border-slate-800/80 rounded-xl p-1 w-fit">
        {[
          { id: 'generator' as LabSection, label: 'AI Generator', icon: Sparkles },
          { id: 'library' as LabSection, label: `Library (${strategies.length})`, icon: Bot },
          { id: 'discovery' as LabSection, label: 'Discovery Jobs', icon: Compass },
          { id: 'optimizer' as LabSection, label: 'Optimizer', icon: SlidersHorizontal },
          { id: 'assistant' as LabSection, label: 'Research Assistant', icon: MessageSquare },
        ].map((item) => {
          const Icon = item.icon;
          const active = section === item.id;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => setSection(item.id)}
              className={`inline-flex items-center gap-1.5 px-3 py-2 rounded-lg text-xs font-medium transition-colors ${
                active ? 'bg-[#182540] text-[#afddff]' : 'text-slate-400 hover:text-slate-100'
              }`}
            >
              <Icon className="w-3.5 h-3.5" />
              {item.label}
            </button>
          );
        })}
      </div>

      {error && (
        <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 px-4 py-3 text-xs text-rose-200">
          {error}
        </div>
      )}
      {notice && (
        <div className="rounded-xl border border-emerald-500/30 bg-emerald-500/10 px-4 py-3 text-xs text-emerald-200">
          {notice}
        </div>
      )}

      {/* GENERATOR */}
      {section === 'generator' && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
          <Panel className="p-5 space-y-4">
            <h2 className="text-sm font-semibold text-slate-100">
              Describe Your Strategy in Plain English
            </h2>
            <p className="text-xs text-slate-400 leading-relaxed">
              The generator outputs a validated structured JSON rule set (never executable code)
              compatible with the backtester, optimizer, and paper trading engine.
            </p>
            <textarea
              rows={5}
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              className="w-full rounded-lg bg-[#0b1222] border border-slate-700/80 p-3 text-xs text-slate-100 leading-relaxed focus:outline-none focus:ring-2 focus:ring-blue-500"
              placeholder="Example: Long ETH on 4h when SuperTrend is bullish and RSI crosses above 45..."
            />
            <div className="flex items-center justify-between text-xs text-slate-400">
              <span>
                Default market: <strong className="text-slate-200">{focusSymbol}</strong> ·{' '}
                <strong className="text-slate-200">{focusInterval}</strong>
              </span>
              <button
                type="button"
                onClick={() => void handleGenerate()}
                disabled={genBusy}
                className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-blue-600 hover:bg-blue-500 text-xs font-semibold text-white disabled:opacity-50"
              >
                <Sparkles className="w-3.5 h-3.5" />
                {genBusy ? 'Generating…' : 'Generate Strategy'}
              </button>
            </div>
          </Panel>

          <Panel className="p-5 space-y-4">
            <h2 className="text-sm font-semibold text-slate-100">Structured Output Preview</h2>
            {!draftResult ? (
              <p className="text-xs text-slate-500 py-8 text-center">
                Generate a strategy to review entry/exit rules, risk limits, and honest risks before saving.
              </p>
            ) : (
              <div className="space-y-4 text-xs">
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <p className="text-sm font-semibold text-slate-100">
                      {draftResult.config.name}
                    </p>
                    <p className="text-slate-400 mt-0.5">{draftResult.config.description}</p>
                  </div>
                  <StatusBadge label={draftResult.config.direction} tone="info" />
                </div>

                <div className="grid grid-cols-2 gap-2">
                  <div className="rounded-lg bg-[#0b1222] border border-slate-800 p-2.5">
                    <span className="text-slate-500">Market</span>
                    <p className="font-mono text-slate-200 mt-0.5">
                      {draftResult.config.symbol} · {draftResult.config.timeframe} ({draftResult.config.marketType})
                    </p>
                  </div>
                  <div className="rounded-lg bg-[#0b1222] border border-slate-800 p-2.5">
                    <span className="text-slate-500">SL / TP / Risk</span>
                    <p className="font-mono text-slate-200 mt-0.5">
                      {draftResult.config.risk.stopLossValue} ({draftResult.config.risk.stopLossType}) /{' '}
                      {draftResult.config.risk.takeProfitValue} ({draftResult.config.risk.takeProfitType}) ·{' '}
                      {draftResult.config.risk.riskPerTradePct}%
                    </p>
                  </div>
                </div>

                <div className="space-y-1.5 text-slate-300">
                  <p>
                    <strong className="text-slate-100">Entry:</strong>{' '}
                    {draftResult.explanation.entryRationale}
                  </p>
                  <p>
                    <strong className="text-slate-100">Exit:</strong>{' '}
                    {draftResult.explanation.exitRationale}
                  </p>
                  <p>
                    <strong className="text-slate-100">Best Regime:</strong>{' '}
                    {draftResult.explanation.marketRegime}
                  </p>
                  <p>
                    <strong className="text-amber-300">Risks:</strong>{' '}
                    {draftResult.explanation.majorRisks.join(' · ')}
                  </p>
                </div>

                <details className="rounded-lg bg-[#0b1222] border border-slate-800 p-3">
                  <summary className="cursor-pointer text-slate-400">
                    Inspect JSON Rule AST
                  </summary>
                  <pre className="mt-2 text-[11px] font-mono text-slate-300 overflow-x-auto max-h-48">
                    {JSON.stringify(draftResult.config, null, 2)}
                  </pre>
                </details>

                <button
                  type="button"
                  onClick={() => void handleSaveDraft()}
                  className="w-full py-2.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white font-semibold"
                >
                  Save to Strategy Library (DRAFT)
                </button>
              </div>
            )}
          </Panel>
        </div>
      )}

      {/* LIBRARY + RESEARCH OVERVIEW */}
      {section === 'library' && (() => {
        const tested = strategies.filter((s) => s.lastBacktestSummary && s.lastBacktestSummary.totalTrades > 0);
        const sortedByNet = [...tested].sort(
          (a, b) => (b.lastBacktestSummary?.netProfitUsd ?? 0) - (a.lastBacktestSummary?.netProfitUsd ?? 0)
        );
        const best = sortedByNet[0] ?? null;
        const worst = sortedByNet.length > 0 ? sortedByNet[sortedByNet.length - 1] : null;
        const paperPnlByStrategy = new Map<string, number>();
        for (const t of aiState?.trades ?? []) {
          paperPnlByStrategy.set(t.strategyId, (paperPnlByStrategy.get(t.strategyId) ?? 0) + t.netPnlUsd);
        }
        const wfByStrategy = new Map<string, number>();
        for (const opt of aiState?.optimizations ?? []) {
          if (opt.strategyId && opt.walkForwardStability !== undefined && !wfByStrategy.has(opt.strategyId)) {
            wfByStrategy.set(opt.strategyId, opt.walkForwardStability);
          }
        }
        return (
          <div className="space-y-4">
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4 text-xs">
              <Panel className="p-4 flex items-center justify-between gap-3">
                <div>
                  <p className="text-slate-400">Best Tested Strategy (Net After Costs)</p>
                  <p className="text-sm font-semibold text-slate-100 mt-0.5">
                    {best ? best.config.name : 'No backtested strategies with trades'}
                  </p>
                  {best?.lastBacktestSummary && (
                    <p className="font-mono text-slate-400 mt-0.5">
                      {best.lastBacktestSummary.totalTrades}t · DD -{best.lastBacktestSummary.maxDrawdownPct.toFixed(1)}% · Risk {best.lastBacktestSummary.riskScore ?? '—'}/100
                    </p>
                  )}
                </div>
                {best?.lastBacktestSummary && (
                  <span
                    className={`font-mono text-sm font-semibold ${
                      best.lastBacktestSummary.netProfitUsd > 0 ? 'text-emerald-400' : 'text-rose-400'
                    }`}
                  >
                    {best.lastBacktestSummary.returnPct >= 0 ? '+' : ''}
                    {best.lastBacktestSummary.returnPct.toFixed(2)}%
                  </span>
                )}
              </Panel>
              <Panel className="p-4 flex items-center justify-between gap-3">
                <div>
                  <p className="text-slate-400">Worst Tested Strategy (Net After Costs)</p>
                  <p className="text-sm font-semibold text-slate-100 mt-0.5">
                    {worst ? worst.config.name : 'No backtested strategies with trades'}
                  </p>
                  {worst?.lastBacktestSummary && (
                    <p className="font-mono text-slate-400 mt-0.5">
                      {worst.lastBacktestSummary.totalTrades}t · DD -{worst.lastBacktestSummary.maxDrawdownPct.toFixed(1)}% · Risk {worst.lastBacktestSummary.riskScore ?? '—'}/100
                    </p>
                  )}
                </div>
                {worst?.lastBacktestSummary && (
                  <span
                    className={`font-mono text-sm font-semibold ${
                      worst.lastBacktestSummary.netProfitUsd > 0 ? 'text-emerald-400' : 'text-rose-400'
                    }`}
                  >
                    {worst.lastBacktestSummary.returnPct >= 0 ? '+' : ''}
                    {worst.lastBacktestSummary.returnPct.toFixed(2)}%
                  </span>
                )}
              </Panel>
            </div>

            <Panel className="overflow-hidden">
              <div className="px-5 py-4 border-b border-slate-800/80 flex items-center justify-between">
                <h2 className="text-sm font-semibold text-slate-100">Strategy Library & Lifecycle</h2>
                <span className="text-xs text-slate-500">
                  No strategy is ever promoted to live execution
                </span>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full text-xs text-left">
                  <thead className="bg-[#0b1222] text-slate-400">
                    <tr>
                      <th className="px-4 py-3 font-medium">Strategy</th>
                      <th className="px-4 py-3 font-medium">Market</th>
                      <th className="px-4 py-3 font-medium text-right">Backtest Net</th>
                      <th className="px-4 py-3 font-medium text-right">DD / Risk / WF</th>
                      <th className="px-4 py-3 font-medium text-right">Paper P&L</th>
                      <th className="px-4 py-3 font-medium">Status</th>
                      <th className="px-4 py-3 font-medium text-right">Actions</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-800/70">
                    {strategies.map((s) => {
                      const paperPnl = paperPnlByStrategy.get(s.id);
                      const wf = wfByStrategy.get(s.id);
                      return (
                        <tr key={s.id} className="hover:bg-[#141f35]/40">
                          <td className="px-4 py-3">
                            <p className="font-medium text-slate-100">
                              {s.config.name}{' '}
                              <span className="text-slate-500 font-mono">v{s.version}</span>
                            </p>
                            <p className="text-[11px] text-slate-500 line-clamp-1 max-w-sm">
                              {s.config.description}
                            </p>
                          </td>
                          <td className="px-4 py-3 font-mono text-slate-300">
                            {s.config.symbol} · {s.config.timeframe} ({s.config.direction})
                          </td>
                          <td className="px-4 py-3 text-right font-mono">
                            {s.lastBacktestSummary ? (
                              <span
                                className={
                                  s.lastBacktestSummary.totalTrades === 0
                                    ? 'text-slate-400'
                                    : s.lastBacktestSummary.netProfitUsd > 0
                                      ? 'text-emerald-400'
                                      : 'text-rose-400'
                                }
                              >
                                {s.lastBacktestSummary.returnPct >= 0 ? '+' : ''}
                                {s.lastBacktestSummary.returnPct.toFixed(2)}% (
                                {s.lastBacktestSummary.totalTrades}t)
                              </span>
                            ) : (
                              <span className="text-slate-500">Not run</span>
                            )}
                          </td>
                          <td className="px-4 py-3 text-right font-mono text-slate-300">
                            {s.lastBacktestSummary
                              ? `-${s.lastBacktestSummary.maxDrawdownPct.toFixed(1)}% · R${s.lastBacktestSummary.riskScore ?? '—'} · WF ${wf !== undefined ? `${wf}%` : '—'}`
                              : '—'}
                          </td>
                          <td className="px-4 py-3 text-right font-mono">
                            {paperPnl !== undefined ? (
                              <span className={paperPnl >= 0 ? 'text-emerald-400' : 'text-rose-400'}>
                                {paperPnl >= 0 ? '+' : ''}${paperPnl.toFixed(2)}
                              </span>
                            ) : (
                              <span className="text-slate-500">—</span>
                            )}
                          </td>
                          <td className="px-4 py-3">
                            <select
                              value={s.status}
                              onChange={(e) => void handleStatusChange(s.id, e.target.value as StrategyStatus)}
                              className="bg-[#0b1222] border border-slate-700/80 rounded px-2 py-1 text-[11px] text-slate-200"
                            >
                              {STATUS_OPTIONS.map((st) => (
                                <option key={st} value={st}>
                                  {st}
                                </option>
                              ))}
                            </select>
                            <span className="ml-2 hidden xl:inline-flex">
                              <StatusBadge label={s.status} tone={statusTone(s.status)} />
                            </span>
                          </td>
                          <td className="px-4 py-3 text-right space-x-2 whitespace-nowrap">
                            <button
                              type="button"
                              onClick={() => onJumpToBacktest(s.id)}
                              className="px-2.5 py-1 rounded bg-blue-600/20 text-blue-300 hover:bg-blue-600/30 font-medium"
                            >
                              Backtest
                            </button>
                            <button
                              type="button"
                              onClick={() => {
                                setOptStrategyId(s.id);
                                setSection('optimizer');
                              }}
                              className="px-2.5 py-1 rounded bg-slate-800 hover:bg-slate-700 text-slate-200"
                            >
                              Optimize
                            </button>
                            <button
                              type="button"
                              onClick={() => void handleDelete(s)}
                              className="p-1 rounded text-slate-500 hover:text-rose-400"
                              aria-label={`Delete ${s.config.name}`}
                            >
                              <Trash2 className="w-3.5 h-3.5 inline" />
                            </button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </Panel>
          </div>
        );
      })()}

      {/* DISCOVERY JOBS */}
      {section === 'discovery' && (
        <DiscoveryJobsPanel
          aiState={aiState}
          focusSymbol={focusSymbol}
          focusInterval={focusInterval}
          onUpdateAiState={onUpdateAiState}
          onNotice={(msg) => {
            setError(null);
            setNotice(msg);
          }}
          onError={(msg) => {
            setNotice(null);
            setError(msg);
          }}
        />
      )}

      {/* OPTIMIZER */}
      {section === 'optimizer' && (
        <div className="space-y-6">
          <Panel className="p-5 flex flex-wrap items-end gap-4">
            <label className="text-xs flex-1 min-w-[220px]">
              <span className="text-slate-400">Strategy to Optimize</span>
              <select
                value={selectedOptStrat}
                onChange={(e) => setOptStrategyId(e.target.value)}
                className="mt-1 w-full bg-[#0b1222] border border-slate-700/80 rounded-lg px-3 py-2 text-slate-100"
              >
                {strategies.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.config.name} ({s.config.symbol} · {s.config.timeframe})
                  </option>
                ))}
              </select>
            </label>
            <label className="text-xs w-36">
              <span className="text-slate-400">History Bars</span>
              <input
                type="number"
                min={180}
                max={1000}
                value={optLimit}
                onChange={(e) => setOptLimit(e.target.value)}
                className="mt-1 w-full bg-[#0b1222] border border-slate-700/80 rounded-lg px-3 py-2 text-slate-100 font-mono"
              />
            </label>
            <button
              type="button"
              onClick={() => void handleOptimize()}
              disabled={optBusy || !selectedOptStrat}
              className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-blue-600 hover:bg-blue-500 text-xs font-semibold text-white disabled:opacity-50"
            >
              <Play className="w-3.5 h-3.5" />
              {optBusy ? 'Running OOS Search…' : 'Run Optimization'}
            </button>
          </Panel>

          {displayReport ? (
            <Panel className="p-5 space-y-5">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <h3 className="text-sm font-semibold text-slate-100">
                    {displayReport.strategyName} · {displayReport.symbol} {displayReport.interval}
                  </h3>
                  <p className="text-xs text-slate-400 mt-0.5">
                    Split: {displayReport.splitInfo.trainBars} Train ({displayReport.splitInfo.trainPct}%) /{' '}
                    {displayReport.splitInfo.validationBars} Val ({displayReport.splitInfo.validationPct}%) /{' '}
                    {displayReport.splitInfo.testBars} Test ({displayReport.splitInfo.testPct}%) ·{' '}
                    {displayReport.candidatesPassed}/{displayReport.candidatesTested} passed stability checks
                  </p>
                </div>
                <StatusBadge
                  label={displayReport.status.replace(/_/g, ' ')}
                  tone={
                    displayReport.status === 'IMPROVED'
                      ? 'positive'
                      : displayReport.status === 'REJECTED_OVERFIT'
                        ? 'negative'
                        : 'warning'
                  }
                />
              </div>

              {displayReport.overfittingWarning && (
                <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 p-3 text-xs text-amber-200">
                  {displayReport.overfittingWarning}
                </div>
              )}

              <div className="grid grid-cols-1 md:grid-cols-2 gap-4 text-xs">
                <div className="rounded-lg bg-[#0b1222] border border-slate-800 p-4 space-y-1.5">
                  <p className="font-semibold text-slate-200">Baseline Losing Trade Analysis</p>
                  <p className="text-slate-400">
                    Dominant mode: <span className="text-slate-200">{displayReport.losingTradeAnalysis.dominantLossMode}</span>
                  </p>
                  <p className="text-slate-400 font-mono">
                    Losses: {displayReport.losingTradeAnalysis.totalLosses} · SL exits:{' '}
                    {displayReport.losingTradeAnalysis.stopLossExits} · Avg loss:{' '}
                    ${displayReport.losingTradeAnalysis.avgLossUsd.toFixed(2)}
                  </p>
                </div>
                {displayReport.aiAnalysis && (
                  <div className="rounded-lg bg-blue-500/10 border border-blue-500/25 p-4 space-y-1.5">
                    <p className="font-semibold text-blue-200">AI Risk Analyst Review</p>
                    <p className="text-slate-200 leading-relaxed">{displayReport.aiAnalysis}</p>
                  </div>
                )}
              </div>

              {displayReport.bestCandidate && (
                <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg bg-emerald-500/10 border border-emerald-500/25 p-4 text-xs">
                  <div>
                    <p className="font-semibold text-emerald-200">
                      Best Passing Candidate: {displayReport.bestCandidate.label}
                    </p>
                    <p className="text-slate-300 mt-0.5 font-mono">
                      Train {displayReport.bestCandidate.trainMetrics.returnPct.toFixed(2)}% · Val{' '}
                      {displayReport.bestCandidate.validationMetrics.returnPct.toFixed(2)}% · Test{' '}
                      {displayReport.bestCandidate.testMetrics.returnPct.toFixed(2)}% · Overfit:{' '}
                      {displayReport.bestCandidate.overfittingFlag} (
                      {displayReport.bestCandidate.overfittingScore}/100) · Regime:{' '}
                      {displayReport.bestCandidate.regimeStabilityScore ?? '—'}/100 · Risk:{' '}
                      {displayReport.bestCandidate.riskScore ?? '—'}/100 · WF:{' '}
                      {displayReport.walkForwardStability ?? '—'}%
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => void handleSaveOptimized(displayReport)}
                    className="px-3 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white font-semibold"
                  >
                    Save Variant as DRAFT
                  </button>
                </div>
              )}

              {displayReport.walkForwardFolds.length > 0 && (
                <div>
                  <p className="text-xs font-semibold text-slate-300 mb-2">Walk-Forward Validation Folds</p>
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 text-xs">
                    {displayReport.walkForwardFolds.map((wf) => (
                      <div key={wf.fold} className="rounded-lg bg-[#0b1222] border border-slate-800 p-3 font-mono">
                        <p className="text-slate-400">Fold {wf.fold}</p>
                        <p className="text-slate-200 mt-1">
                          Train: {wf.trainReturnPct.toFixed(2)}%
                        </p>
                        <p className={wf.testReturnPct >= 0 ? 'text-emerald-400' : 'text-rose-400'}>
                          OOS Test: {wf.testReturnPct.toFixed(2)}% ({wf.testTrades}t, DD {wf.testDrawdownPct.toFixed(1)}%)
                        </p>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </Panel>
          ) : (
            <Panel className="p-8 text-center text-xs text-slate-500">
              No optimization reports yet. Choose a strategy above and run an out-of-sample search.
            </Panel>
          )}
        </div>
      )}

      {/* GROUNDED RESEARCH ASSISTANT */}
      {section === 'assistant' && (
        <Panel className="p-5 space-y-4">
          <div className="flex items-center justify-between">
            <div>
              <h2 className="text-sm font-semibold text-slate-100">
                AI Trading Research Assistant
              </h2>
              <p className="text-xs text-slate-400">
                Grounded strictly in real live exchange indicators, backtests, AI paper positions, and Arbitrum scanner data.
              </p>
            </div>
            <StatusBadge label="READ-ONLY DATA" tone="info" />
          </div>

          <div className="max-h-[380px] overflow-y-auto space-y-3 rounded-xl bg-[#0b1222] border border-slate-800 p-4">
            {(aiState?.assistantHistory ?? []).length === 0 ? (
              <div className="text-xs text-slate-500 space-y-2 py-4">
                <p>Ask questions about live platform state, such as:</p>
                <div className="flex flex-wrap gap-2">
                  {[
                    `What is the current ${focusSymbol} ${focusInterval} market regime?`,
                    'Why is Arbitrum Auto Shadow skipping or running right now?',
                    'Summarize my saved backtests and flag any overfitting risks.',
                  ].map((s) => (
                    <button
                      key={s}
                      type="button"
                      onClick={() => setQuestion(s)}
                      className="px-2.5 py-1.5 rounded-lg bg-[#141f35] border border-slate-700/80 text-slate-300 hover:text-white"
                    >
                      {s}
                    </button>
                  ))}
                </div>
              </div>
            ) : (
              (aiState?.assistantHistory ?? []).map((m) => (
                <div
                  key={m.id}
                  className={`rounded-lg p-3 text-xs leading-relaxed ${
                    m.role === 'user'
                      ? 'bg-[#182540] text-slate-100 ml-8'
                      : 'bg-[#0f1729] border border-slate-800 text-slate-200 mr-8'
                  }`}
                >
                  <p className="whitespace-pre-wrap">{m.content}</p>
                  {m.groundingNotes && m.groundingNotes.length > 0 && (
                    <p className="mt-2 text-[10px] text-slate-500">
                      {m.groundingNotes.join(' · ')}
                    </p>
                  )}
                </div>
              ))
            )}
          </div>

          <div className="flex gap-2">
            <input
              type="text"
              value={question}
              onChange={(e) => setQuestion(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !chatBusy) void handleAskAssistant();
              }}
              placeholder={`Ask about ${focusSymbol}, backtests, AI paper risk, or Arbitrum arbitrage…`}
              className="flex-1 rounded-lg bg-[#0b1222] border border-slate-700/80 px-3 py-2.5 text-xs text-slate-100"
            />
            <button
              type="button"
              onClick={() => void handleAskAssistant()}
              disabled={chatBusy || !question.trim()}
              className="inline-flex items-center gap-1.5 px-4 py-2.5 rounded-lg bg-blue-600 hover:bg-blue-500 text-xs font-semibold text-white disabled:opacity-50"
            >
              <Send className="w-3.5 h-3.5" />
              {chatBusy ? 'Analyzing…' : 'Ask'}
            </button>
          </div>
        </Panel>
      )}
    </div>
  );
}
