import { Fragment, useMemo, useState } from 'react';
import {
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  Play,
  ShieldAlert,
  Square,
  Trash2,
  WifiOff,
} from 'lucide-react';
import type {
  QuoteRow,
  ScannerConnectionState,
  ShadowConfig,
  ShadowRuntimeMeta,
  ShadowSimulationResult,
} from '../types';
import {
  Collapsible,
  KpiCard,
  PageHeader,
  Panel,
  StatusBadge,
  fmtRelativeTime,
  fmtUsdSigned,
  plainFailureLabel,
} from './ui';

interface ShadowTabProps {
  config: ShadowConfig;
  meta: ShadowRuntimeMeta;
  simulations: ShadowSimulationResult[];
  latestRows: QuoteRow[];
  scannerState: ScannerConnectionState;
  lastSuccessAt: number | null;
  lastBlock: number | null;
  isRunning: boolean;
  botConnected: boolean;
  onChangeConfig: (patch: Partial<ShadowConfig>) => void;
  onStartAuto: () => Promise<void>;
  onStopAuto: () => Promise<void>;
  onSimulateBest: () => Promise<void>;
  onRunDeliberateTest: (
    type: 'slippage' | 'flashloan' | 'strict-repay' | 'rpc-failure'
  ) => Promise<void>;
  onClearHistory: () => Promise<void>;
  errorMessage: string | null;
}

function fmtWeth(val: number | null | undefined, digits = 6): string {
  if (val === null || val === undefined || !Number.isFinite(val)) return '—';
  const sign = val > 0 ? '+' : val < 0 ? '−' : '';
  return `${sign}${Math.abs(val).toFixed(digits)}`;
}

function fmtTime(ts: number): string {
  return new Date(ts).toLocaleTimeString([], {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

function simBadge(sim: ShadowSimulationResult) {
  if (sim.simulationStatus === 'SIMULATED_PROFITABLE') {
    return <StatusBadge label="SIMULATED PROFIT" tone="positive" />;
  }
  if (sim.simulationStatus === 'SIMULATED_UNPROFITABLE') {
    return <StatusBadge label="SIMULATED LOSS" tone="warning" />;
  }
  if (sim.simulationStatus === 'REVERTED') {
    return <StatusBadge label="REVERTED" tone="negative" />;
  }
  return <StatusBadge label="FAILED" tone="negative" />;
}

function isCompleteValidSim(s: ShadowSimulationResult): boolean {
  return (
    !s.isDeliberateTest &&
    (s.simulationStatus === 'SIMULATED_PROFITABLE' ||
      s.simulationStatus === 'SIMULATED_UNPROFITABLE') &&
    s.forkNetUsdc !== null &&
    Number.isFinite(s.forkNetUsdc) &&
    (s.measuredGasUsed ?? s.forkGasUsed) !== null
  );
}

export function ShadowTab({
  config,
  meta,
  simulations,
  latestRows,
  scannerState,
  lastSuccessAt,
  lastBlock,
  isRunning,
  botConnected,
  onStartAuto,
  onStopAuto,
  onSimulateBest,
  onRunDeliberateTest,
  onClearHistory,
  errorMessage,
}: ShadowTabProps) {
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [expandedId, setExpandedId] = useState<string | null>(null);

  const stats = useMemo(() => {
    const total = simulations.length;
    const succeeded = simulations.filter((s) => s.strictTxSucceeded).length;
    const reverted = simulations.filter(
      (s) => s.simulationStatus === 'REVERTED' || s.simulationStatus === 'FAILED'
    ).length;
    const profitable = simulations.filter(
      (s) => !s.isDeliberateTest && s.simulationStatus === 'SIMULATED_PROFITABLE'
    ).length;
    const unprofitable = simulations.filter(
      (s) => !s.isDeliberateTest && s.simulationStatus === 'SIMULATED_UNPROFITABLE'
    ).length;
    const valid = simulations.filter(isCompleteValidSim);
    const nets = valid.map((s) => s.forkNetUsdc as number);
    const avgNetUsdc =
      nets.length > 0 ? nets.reduce((sum, v) => sum + v, 0) / nets.length : null;
    const lastSimAt = simulations[0]?.timestamp ?? meta.lastAutoSimAt;

    return { total, succeeded, reverted, profitable, unprofitable, avgNetUsdc, lastSimAt };
  }, [simulations, meta.lastAutoSimAt]);

  const handleAction = async (key: string, fn: () => Promise<void>) => {
    if (busyAction) return;
    setBusyAction(key);
    try {
      await fn();
    } finally {
      setBusyAction(null);
    }
  };

  const schedulerLabel =
    meta.schedulerState === 'running' && meta.autoRunning
      ? 'Running'
      : meta.schedulerState === 'waiting_rpc'
        ? 'Paused — waiting for RPC'
        : meta.schedulerState === 'error'
          ? 'Error'
          : 'Stopped';
  const schedulerTone =
    meta.schedulerState === 'running' && meta.autoRunning
      ? 'positive'
      : meta.schedulerState === 'waiting_rpc'
        ? 'warning'
        : meta.schedulerState === 'error'
          ? 'negative'
          : 'neutral';
  const scannerLabel =
    scannerState === 'connected'
      ? 'Connected'
      : scannerState === 'reconnecting'
        ? 'Reconnecting'
        : 'Disconnected';
  const scannerTone =
    scannerState === 'connected'
      ? 'positive'
      : scannerState === 'reconnecting'
        ? 'warning'
        : 'negative';
  void isRunning;

  return (
    <div className="space-y-6">
      <PageHeader
        title="Shadow Execution"
        subtitle="Full atomic flash-loan simulations run safely off-chain. Shadow simulations never send real transactions or spend real funds."
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <StatusBadge
              label={`AUTO SHADOW: ${schedulerLabel.toUpperCase()}`}
              tone={schedulerTone}
            />
            {!config.autoEnabled ? (
              <button
                type="button"
                disabled={!botConnected || busyAction !== null}
                onClick={() => void handleAction('start-auto', onStartAuto)}
                className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold text-white bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 rounded-lg transition-colors whitespace-nowrap"
              >
                <Play className="w-3.5 h-3.5" aria-hidden="true" />
                {busyAction === 'start-auto' ? 'Starting…' : 'Start'}
              </button>
            ) : (
              <button
                type="button"
                disabled={!botConnected || busyAction !== null}
                onClick={() => void handleAction('stop-auto', onStopAuto)}
                className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold text-slate-100 bg-[#141f35] border border-slate-700 hover:bg-[#1a2844] disabled:opacity-50 rounded-lg transition-colors whitespace-nowrap"
              >
                <Square className="w-3.5 h-3.5" aria-hidden="true" />
                {busyAction === 'stop-auto' ? 'Stopping…' : 'Stop'}
              </button>
            )}
          </div>
        }
      />

      {/* Distinct 3-part runtime status bar */}
      <Panel className="px-5 py-3.5 flex flex-wrap items-center gap-x-6 gap-y-2 text-xs">
        <div className="flex items-center gap-2">
          <span className="text-slate-500 uppercase tracking-wide text-[10px] font-semibold">
            Scanner
          </span>
          <StatusBadge label={scannerLabel.toUpperCase()} tone={scannerTone} />
        </div>
        <span className="hidden sm:inline text-slate-700">|</span>
        <div className="flex items-center gap-2">
          <span className="text-slate-500 uppercase tracking-wide text-[10px] font-semibold">
            Auto Shadow
          </span>
          <span className="font-medium text-slate-200">{schedulerLabel}</span>
          <span className="font-mono tabular-nums text-slate-500">
            ({meta.schedulerCycles} cycles)
          </span>
        </div>
        <span className="hidden sm:inline text-slate-700">|</span>
        <div className="flex items-center gap-2">
          <span className="text-slate-500 uppercase tracking-wide text-[10px] font-semibold">
            Last Scan
          </span>
          <span className="font-mono tabular-nums text-slate-200">
            {fmtRelativeTime(lastSuccessAt)}
          </span>
          {lastBlock && (
            <span className="font-mono tabular-nums text-slate-400">
              #{lastBlock.toLocaleString('en-US')}
            </span>
          )}
        </div>
        <span className="hidden sm:inline text-slate-700">|</span>
        <div className="flex items-center gap-2">
          <span className="text-slate-500">Last tick</span>
          <span className="font-mono tabular-nums text-slate-200">
            {fmtRelativeTime(meta.lastSchedulerTickAt)}
          </span>
        </div>
        <span className="hidden sm:inline text-slate-700">|</span>
        <div className="flex items-center gap-2">
          <span className="text-slate-500">Last sim</span>
          <span className="font-mono tabular-nums text-slate-200">
            {fmtRelativeTime(stats.lastSimAt)}
          </span>
        </div>
      </Panel>

      {meta.lastAutoSkipReason && (
        <div className="bg-[#0e172a] border border-slate-800/80 rounded-xl px-4 py-2.5 text-xs text-slate-300 flex flex-wrap items-center justify-between gap-2">
          <span>
            <span className="text-slate-500 font-semibold uppercase tracking-wide text-[10px] mr-2">
              Last Cycle
            </span>
            {meta.lastAutoSkipReason}
          </span>
          {meta.lastAutoDiagnostics && (
            <span className="font-mono tabular-nums text-[11px] text-slate-400 whitespace-nowrap">
              {meta.lastAutoDiagnostics.eligibleRoutes} eligible /{' '}
              {meta.lastAutoDiagnostics.profitableRoutes} profitable /{' '}
              {meta.lastAutoDiagnostics.evaluatedRoutes} routes
            </span>
          )}
        </div>
      )}

      {errorMessage && (
        <div className="bg-rose-500/10 border border-rose-500/25 rounded-xl px-4 py-3 text-xs text-rose-200">
          {errorMessage}
        </div>
      )}

      {/* 6 clean KPI cards */}
      <div className="grid grid-cols-2 lg:grid-cols-3 xl:grid-cols-6 gap-4">
        <KpiCard label="Total Simulations" value={String(stats.total)} />
        <KpiCard
          label="Complete Simulations"
          value={String(stats.succeeded)}
          meta="Repaid in full"
          tone={stats.succeeded > 0 ? 'positive' : 'neutral'}
          tooltip="Complete simulation successful: the entire flash-loan sequence executed and repaid cleanly."
        />
        <KpiCard
          label="Reverted / Failed"
          value={String(stats.reverted)}
          tone={stats.reverted > 0 ? 'negative' : 'neutral'}
        />
        <KpiCard
          label="Profitable"
          value={String(stats.profitable)}
          tone={stats.profitable > 0 ? 'positive' : 'neutral'}
        />
        <KpiCard
          label="Unprofitable"
          value={String(stats.unprofitable)}
          tone={stats.unprofitable > 0 ? 'warning' : 'neutral'}
        />
        <KpiCard
          label="Avg Net Simulated P&L"
          value={fmtUsdSigned(stats.avgNetUsdc, 4)}
          tone={
            stats.avgNetUsdc === null
              ? 'neutral'
              : stats.avgNetUsdc > 0
                ? 'positive'
                : 'negative'
          }
        />
      </div>

      {/* Historical Simulations Table */}
      <Panel className="overflow-hidden">
        <div className="px-5 py-4 border-b border-slate-800/80 flex items-center justify-between gap-2">
          <div>
            <h2 className="text-sm font-semibold text-slate-100">Simulation History</h2>
            <p className="text-xs text-slate-400 mt-0.5">
              Click any row to inspect balances, transaction fees, and plain-English diagnostics.
            </p>
          </div>
          <span className="text-xs font-mono tabular-nums text-slate-500">
            {simulations.length} saved
          </span>
        </div>

        {simulations.length === 0 ? (
          <div className="p-10 text-center text-xs text-slate-400">
            No shadow simulations recorded yet. Click Start above or run a manual simulation inside
            Advanced Details.
          </div>
        ) : (
          <div className="overflow-x-auto thin-scrollbar">
            <table className="w-full text-xs">
              <thead>
                <tr className="border-b border-slate-800/80 text-slate-400 text-[11px] bg-[#0b1222]">
                  <th className="py-3 px-3 w-8" aria-label="Expand" />
                  <th className="py-3 px-3 text-left font-medium whitespace-nowrap">Time</th>
                  <th className="py-3 px-3 text-left font-medium whitespace-nowrap">Route</th>
                  <th className="py-3 px-3 text-right font-medium whitespace-nowrap">Amount</th>
                  <th className="py-3 px-3 text-right font-medium whitespace-nowrap">Net Result</th>
                  <th className="py-3 px-4 text-left font-medium whitespace-nowrap">Outcome</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/60">
                {simulations.map((sim) => {
                  const isOpen = expandedId === sim.id;
                  const measuredGas = sim.measuredGasUsed ?? sim.forkGasUsed;
                  return (
                    <Fragment key={sim.id}>
                      <tr
                        onClick={() => setExpandedId(isOpen ? null : sim.id)}
                        className="hover:bg-[#141f35]/70 cursor-pointer transition-colors"
                      >
                        <td className="py-3 px-3 text-slate-500">
                          {isOpen ? (
                            <ChevronDown className="w-3.5 h-3.5" aria-hidden="true" />
                          ) : (
                            <ChevronRight className="w-3.5 h-3.5" aria-hidden="true" />
                          )}
                        </td>
                        <td className="py-3 px-3 font-mono tabular-nums text-slate-300 whitespace-nowrap">
                          {fmtTime(sim.timestamp)}
                          {sim.isDeliberateTest && (
                            <span className="ml-2 text-[10px] font-sans uppercase text-rose-400">
                              Test
                            </span>
                          )}
                        </td>
                        <td className="py-3 px-3 text-slate-200 whitespace-nowrap font-medium">
                          {sim.sellPoolLabel || sim.sellDex} → {sim.buyPoolLabel || sim.buyDex}
                        </td>
                        <td className="py-3 px-3 text-right font-mono tabular-nums text-slate-300 whitespace-nowrap">
                          {sim.borrowedWeth} WETH
                        </td>
                        <td
                          className={`py-3 px-3 text-right font-mono tabular-nums font-semibold whitespace-nowrap ${
                            sim.forkNetUsdc === null
                              ? 'text-slate-500'
                              : sim.forkNetUsdc > 0
                                ? 'text-emerald-400'
                                : 'text-rose-400'
                          }`}
                        >
                          {fmtUsdSigned(sim.forkNetUsdc, 4)}
                        </td>
                        <td className="py-3 px-4 whitespace-nowrap">{simBadge(sim)}</td>
                      </tr>

                      {isOpen && (
                        <tr className="bg-[#0b1222]">
                          <td colSpan={6} className="p-5">
                            <div className="grid grid-cols-1 lg:grid-cols-3 gap-6 text-xs">
                              <div className="space-y-1.5">
                                <p className="font-semibold text-slate-200 mb-2">Balances</p>
                                <DetailRow label="Borrowed" value={`${sim.borrowedWeth.toFixed(6)} WETH`} />
                                <DetailRow
                                  label="Swap 1 output"
                                  value={
                                    sim.leg1UsdcOut !== null
                                      ? `$${sim.leg1UsdcOut.toFixed(4)} USDC`
                                      : '—'
                                  }
                                />
                                <DetailRow
                                  label="Swap 2 output"
                                  value={
                                    sim.leg2WethOut !== null
                                      ? `${sim.leg2WethOut.toFixed(6)} WETH`
                                      : '—'
                                  }
                                />
                                <DetailRow
                                  label="Returned after repay"
                                  value={`${fmtWeth(sim.remainingWeth, 6)} WETH`}
                                />
                                <DetailRow
                                  label="Scanner estimate"
                                  value={fmtUsdSigned(sim.scannerEstimatedNetUsdc, 4)}
                                />
                              </div>

                              <div className="space-y-1.5">
                                <p className="font-semibold text-slate-200 mb-2">
                                  Transaction Costs
                                </p>
                                <DetailRow
                                  label="Measured gas"
                                  value={measuredGas !== null ? measuredGas.toLocaleString() : '—'}
                                />
                                <DetailRow
                                  label={`With ${sim.gasSafetyMarginPct ?? 0}% safety margin`}
                                  value={
                                    sim.estimatedGasWithMargin !== null
                                      ? sim.estimatedGasWithMargin.toLocaleString()
                                      : '—'
                                  }
                                />
                                <DetailRow
                                  label="L2 execution gas"
                                  value={
                                    sim.l2ExecutionGas !== null
                                      ? sim.l2ExecutionGas.toLocaleString()
                                      : '—'
                                  }
                                />
                                <DetailRow
                                  label="L1 data gas"
                                  value={
                                    sim.l1GasComponent !== null
                                      ? sim.l1GasComponent.toLocaleString()
                                      : '—'
                                  }
                                />
                                <DetailRow
                                  label="Estimated gas cost"
                                  value={
                                    (sim.bufferedGasCostUsdc ?? sim.forkGasCostUsdc) !== null
                                      ? `$${(sim.bufferedGasCostUsdc ?? sim.forkGasCostUsdc)!.toFixed(4)}`
                                      : '—'
                                  }
                                />
                              </div>

                              <div className="space-y-1.5">
                                <p className="font-semibold text-slate-200 mb-2">Diagnostics</p>
                                <DetailRow
                                  label="Execution result"
                                  value={
                                    sim.strictTxSucceeded
                                      ? 'Complete simulation successful'
                                      : 'Did not repay atomically'
                                  }
                                />
                                <DetailRow
                                  label="Block reference"
                                  value={
                                    sim.l2BlockNumber > 0
                                      ? `#${sim.l2BlockNumber.toLocaleString()}`
                                      : '—'
                                  }
                                />
                                <DetailRow
                                  label="Retries / Response time"
                                  value={`${sim.retryCount ?? 0} retries · ${sim.txLatencyMs} ms`}
                                />
                                <DetailRow
                                  label="Issue"
                                  value={plainFailureLabel(sim.failureCategory)}
                                />
                                {sim.revertReason && (
                                  <p className="text-[11px] text-rose-300 bg-rose-500/10 border border-rose-500/20 rounded-md px-2.5 py-2 mt-2 break-words">
                                    {sim.revertReason}
                                  </p>
                                )}
                              </div>
                            </div>
                          </td>
                        </tr>
                      )}
                    </Fragment>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </Panel>

      {/* Collapsible Advanced Details */}
      <Collapsible
        title="Advanced Details"
        subtitle="Manual runs, failure tests, cooldowns, RPC rate limits, retries, and gas safety margin."
      >
        <div className="p-5 space-y-5">
          {/* Manual & Test Controls */}
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={!botConnected || latestRows.length === 0 || busyAction !== null}
              onClick={() => void handleAction('best', onSimulateBest)}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-white bg-blue-600 hover:bg-blue-500 disabled:opacity-50 rounded-lg transition-colors"
            >
              <Play className="w-3.5 h-3.5" aria-hidden="true" />
              {busyAction === 'best' ? 'Simulating…' : 'Simulate Best Route'}
            </button>
            <button
              type="button"
              disabled={!botConnected || latestRows.length === 0 || busyAction !== null}
              onClick={() => void handleAction('slippage', () => onRunDeliberateTest('slippage'))}
              className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-rose-300 bg-rose-500/10 hover:bg-rose-500/20 border border-rose-500/25 disabled:opacity-50 rounded-lg transition-colors"
            >
              <ShieldAlert className="w-3.5 h-3.5" aria-hidden="true" />
              Test Slippage Failure
            </button>
            <button
              type="button"
              disabled={!botConnected || latestRows.length === 0 || busyAction !== null}
              onClick={() => void handleAction('flashloan', () => onRunDeliberateTest('flashloan'))}
              className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-rose-300 bg-rose-500/10 hover:bg-rose-500/20 border border-rose-500/25 disabled:opacity-50 rounded-lg transition-colors"
            >
              <AlertTriangle className="w-3.5 h-3.5" aria-hidden="true" />
              Test Flash-Loan Failure
            </button>
            <button
              type="button"
              disabled={!botConnected || latestRows.length === 0 || busyAction !== null}
              onClick={() =>
                void handleAction('rpc-fail', () => onRunDeliberateTest('rpc-failure'))
              }
              className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-300 bg-[#141f35] hover:bg-[#1a2844] border border-slate-700 disabled:opacity-50 rounded-lg transition-colors"
            >
              <WifiOff className="w-3.5 h-3.5" aria-hidden="true" />
              Test Network Failure
            </button>
            <button
              type="button"
              disabled={!botConnected || simulations.length === 0 || busyAction !== null}
              onClick={() => void handleAction('clear', onClearHistory)}
              className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-400 hover:text-slate-100 hover:bg-[#141f35] border border-slate-800 disabled:opacity-50 rounded-lg transition-colors ml-auto"
            >
              <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
              Clear History
            </button>
          </div>

          {/* Runtime scheduler counters */}
          <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-4 pt-4 border-t border-slate-800/80 text-xs">
            <MetaStat label="Active Checks" value={`${meta.activeSimulations} / ${config.maxConcurrentSimulations}`} />
            <MetaStat label="Requests (1m)" value={`${meta.rpcRequestsLastMinute} / ${config.maxRpcRequestsPerMinute}`} />
            <MetaStat label="Runs (1h)" value={`${meta.simulationsLastHour} / ${config.maxSimulationsPerHour}`} />
            <MetaStat label="Already checked at block" value={String(meta.suppressedDuplicates)} />
            <MetaStat label="Cooldown skipped" value={String(meta.suppressedCooldowns)} />
            <MetaStat label="Gas safety margin" value={`${config.gasSafetyMarginPct}%`} />
          </div>

          {meta.lastAutoSkipReason && (
            <p className="text-[11px] text-slate-500">
              Latest scheduler note: <span className="font-mono text-slate-400">{meta.lastAutoSkipReason}</span>
            </p>
          )}

          {meta.lastAutoDiagnostics?.routeRejections && meta.lastAutoDiagnostics.routeRejections.length > 0 && (
            <div className="pt-4 border-t border-slate-800/80">
              <p className="text-[11px] font-semibold uppercase tracking-wide text-slate-400 mb-2">
                Top Candidate Route Diagnostics
              </p>
              <div className="overflow-x-auto thin-scrollbar rounded-lg border border-slate-800/80">
                <table className="w-full text-[11px]">
                  <thead>
                    <tr className="border-b border-slate-800/80 bg-[#0b1222] text-slate-400">
                      <th className="py-2 px-3 text-left font-medium">Route</th>
                      <th className="py-2 px-3 text-right font-medium">Size</th>
                      <th className="py-2 px-3 text-right font-medium">Net</th>
                      <th className="py-2 px-3 text-left font-medium">Rejection / Gate Reason</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-800/60">
                    {meta.lastAutoDiagnostics.routeRejections.map((item, idx) => (
                      <tr key={`${item.routeLabel}-${item.sizeWeth}-${idx}`}>
                        <td className="py-2 px-3 text-slate-200 whitespace-nowrap">{item.routeLabel}</td>
                        <td className="py-2 px-3 text-right font-mono tabular-nums text-slate-300 whitespace-nowrap">
                          {item.sizeWeth} WETH
                        </td>
                        <td
                          className={`py-2 px-3 text-right font-mono tabular-nums whitespace-nowrap ${
                            item.netUsdc === null
                              ? 'text-slate-500'
                              : item.netUsdc > 0
                                ? 'text-emerald-400'
                                : 'text-rose-400'
                          }`}
                        >
                          {fmtUsdSigned(item.netUsdc, 4)}
                        </td>
                        <td className="py-2 px-3 text-slate-400">{item.reasonDetail}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </div>
      </Collapsible>
    </div>
  );
}

function MetaStat({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <p className="text-[11px] text-slate-500">{label}</p>
      <p className="font-mono tabular-nums font-semibold text-slate-200 mt-1">{value}</p>
    </div>
  );
}

function DetailRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-center justify-between gap-3">
      <span className="text-slate-500">{label}</span>
      <span className="font-mono tabular-nums text-slate-200 text-right">{value}</span>
    </div>
  );
}
