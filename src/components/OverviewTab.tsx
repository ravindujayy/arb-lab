import { useEffect, useMemo, useState } from 'react';
import {
  Activity,
  ArrowRight,
  CheckCircle2,
  FlaskConical,
  Lock,
  Radio,
  ShieldAlert,
  TrendingUp,
} from 'lucide-react';
import {
  FRESH_QUOTE_THRESHOLD_MS,
  STALE_QUOTE_THRESHOLD_MS,
} from '../services/arbitrumScanner';
import type {
  ConnectionMode,
  QuoteRow,
  ScannerConnectionState,
  ShadowConfig,
  ShadowRuntimeMeta,
  ShadowSimulationResult,
  TabId,
  VerifiedDexPool,
} from '../types';
import {
  KpiCard,
  PageHeader,
  Panel,
  StatusBadge,
  fmtRelativeTime,
  fmtUsdSigned,
  plainFailureLabel,
} from './ui';
import type { PaperStats } from './PaperTab';

interface OverviewTabProps {
  connectionMode: ConnectionMode;
  scannerState: ScannerConnectionState;
  isRunning: boolean;
  lastError: string | null;
  lastBlock: number | null;
  lastSuccessAt: number | null;
  refEthPriceUsdc: number | null;
  latestRows: QuoteRow[];
  discoveredPools: VerifiedDexPool[];
  shadowConfig: ShadowConfig;
  shadowMeta: ShadowRuntimeMeta;
  shadowSimulations: ShadowSimulationResult[];
  paperStats: PaperStats;
  onNavigate: (tab: TabId) => void;
}

function isValidShadowSim(s: ShadowSimulationResult): boolean {
  return (
    !s.isDeliberateTest &&
    (s.simulationStatus === 'SIMULATED_PROFITABLE' ||
      s.simulationStatus === 'SIMULATED_UNPROFITABLE') &&
    s.forkNetUsdc !== null &&
    Number.isFinite(s.forkNetUsdc)
  );
}

export function OverviewTab({
  connectionMode,
  scannerState,
  isRunning,
  lastError,
  lastBlock,
  lastSuccessAt,
  refEthPriceUsdc,
  latestRows,
  discoveredPools,
  shadowConfig,
  shadowMeta,
  shadowSimulations,
  paperStats,
  onNavigate,
}: OverviewTabProps) {
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    const id = window.setInterval(() => setNowMs(Date.now()), 5000);
    return () => window.clearInterval(id);
  }, []);

  const shadowSummary = useMemo(() => {
    const nonTest = shadowSimulations.filter((s) => !s.isDeliberateTest);
    const valid = nonTest.filter(isValidShadowSim);
    const totalNet =
      valid.length > 0 ? valid.reduce((sum, s) => sum + (s.forkNetUsdc ?? 0), 0) : null;
    const profitable = valid.filter(
      (s) => s.simulationStatus === 'SIMULATED_PROFITABLE'
    ).length;
    const latestSim = shadowSimulations[0] ?? null;
    const latestFailure =
      shadowSimulations.find(
        (s) =>
          !s.isDeliberateTest &&
          (s.simulationStatus === 'REVERTED' || s.simulationStatus === 'FAILED')
      ) ?? null;
    return {
      totalCount: nonTest.length,
      validCount: valid.length,
      totalNet,
      profitable,
      latestSim,
      latestFailure,
    };
  }, [shadowSimulations]);

  const marketSummary = useMemo(() => {
    const includedPools = discoveredPools.filter((p) => p.included);
    const sorted = [...latestRows]
      .filter((r) => r.netUsdc !== null && Number.isFinite(r.netUsdc))
      .sort((a, b) => (b.netUsdc ?? -Infinity) - (a.netUsdc ?? -Infinity));
    const bestRoute = sorted[0] ?? null;
    const profitableRoutes = latestRows.filter((r) => {
      const stale =
        nowMs - r.timestamp > STALE_QUOTE_THRESHOLD_MS ||
        r.quoteAgeMs > STALE_QUOTE_THRESHOLD_MS;
      return !stale && r.status === 'PROFITABLE (ESTIMATED)';
    });
    return {
      discoveredCount: discoveredPools.length,
      qualifiedCount: includedPools.length,
      routesEvaluated: latestRows.length,
      bestRoute,
      profitableCount: profitableRoutes.length,
      latestProfitable: profitableRoutes[0] ?? null,
    };
  }, [discoveredPools, latestRows, nowMs]);

  const dataAgeMs = lastSuccessAt ? Math.max(0, nowMs - lastSuccessAt) : null;
  const effectiveScannerState: ScannerConnectionState =
    scannerState === 'connected' && (!isRunning || connectionMode === 'error' || Boolean(lastError))
      ? lastError || connectionMode === 'error'
        ? 'reconnecting'
        : 'disconnected'
      : scannerState;
  const scannerBadgeLabel =
    effectiveScannerState === 'connected'
      ? 'CONNECTED'
      : effectiveScannerState === 'reconnecting'
        ? 'RECONNECTING'
        : 'DISCONNECTED';
  const scannerBadgeTone =
    effectiveScannerState === 'connected'
      ? 'positive'
      : effectiveScannerState === 'reconnecting'
        ? 'warning'
        : 'negative';

  const shadowBadgeLabel =
    shadowMeta.schedulerState === 'running' && shadowMeta.autoRunning
      ? 'RUNNING'
      : shadowMeta.schedulerState === 'waiting_rpc'
        ? 'PAUSED — WAITING FOR RPC'
        : shadowMeta.schedulerState === 'error'
          ? 'ERROR'
          : 'STOPPED';
  const shadowBadgeTone =
    shadowMeta.schedulerState === 'running' && shadowMeta.autoRunning
      ? 'positive'
      : shadowMeta.schedulerState === 'waiting_rpc'
        ? 'warning'
        : shadowMeta.schedulerState === 'error'
          ? 'negative'
          : 'neutral';
  void shadowConfig;
  const freshnessText =
    dataAgeMs === null
      ? 'Waiting for data'
      : dataAgeMs <= FRESH_QUOTE_THRESHOLD_MS
        ? 'Fresh'
        : dataAgeMs <= STALE_QUOTE_THRESHOLD_MS
          ? 'Aging'
          : 'Stale';
  const freshnessTone =
    dataAgeMs === null
      ? 'neutral'
      : dataAgeMs <= FRESH_QUOTE_THRESHOLD_MS
        ? 'positive'
        : dataAgeMs <= STALE_QUOTE_THRESHOLD_MS
          ? 'warning'
          : 'negative';

  const bestNetTone =
    !marketSummary.bestRoute || marketSummary.bestRoute.netUsdc === null
      ? 'neutral'
      : marketSummary.bestRoute.netUsdc > 0
        ? 'positive'
        : 'negative';

  const shadowPnlTone =
    shadowSummary.totalNet === null
      ? 'neutral'
      : shadowSummary.totalNet > 0
        ? 'positive'
        : 'negative';

  const latestSimBadge = (sim: ShadowSimulationResult) => {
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
  };

  return (
    <div className="space-y-6">
      <PageHeader
        title="Overview"
        subtitle="Real-time Arbitrum One WETH/USDC arbitrage monitoring across simulated execution and live market estimates. No real funds are used."
        actions={
          <>
            <StatusBadge label="PAPER MODE ACTIVE" tone="info" />
            <StatusBadge label="LIVE MODE LOCKED" tone="neutral" />
          </>
        }
      />

      {/* Top system status strip */}
      <Panel className="px-5 py-3.5">
        <div className="flex flex-wrap items-center gap-x-6 gap-y-2.5 text-xs">
          <div className="flex items-center gap-2">
            <span className="text-slate-500">Network</span>
            <span className="font-medium text-slate-200">Arbitrum One</span>
          </div>
          <span className="hidden sm:inline text-slate-700">|</span>
          <div className="flex items-center gap-2">
            <span className="text-slate-500">Pair</span>
            <span className="font-medium text-slate-200">WETH / USDC</span>
            {refEthPriceUsdc !== null && (
              <span className="font-mono tabular-nums text-slate-400">
                (${refEthPriceUsdc.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })})
              </span>
            )}
          </div>
          <span className="hidden sm:inline text-slate-700">|</span>
          <div className="flex items-center gap-2">
            <Radio className="w-3.5 h-3.5 text-slate-500" aria-hidden="true" />
            <span className="text-slate-500 uppercase tracking-wide text-[10px] font-semibold">
              Scanner
            </span>
            <StatusBadge label={scannerBadgeLabel} tone={scannerBadgeTone} />
          </div>
          <span className="hidden sm:inline text-slate-700">|</span>
          <div className="flex items-center gap-2">
            <FlaskConical className="w-3.5 h-3.5 text-slate-500" aria-hidden="true" />
            <span className="text-slate-500 uppercase tracking-wide text-[10px] font-semibold">
              Auto Shadow
            </span>
            <StatusBadge label={shadowBadgeLabel} tone={shadowBadgeTone} />
            {shadowMeta.schedulerCycles > 0 && (
              <span className="font-mono tabular-nums text-slate-500 hidden xl:inline">
                {shadowMeta.schedulerCycles} cycles
              </span>
            )}
          </div>
          <span className="hidden sm:inline text-slate-700">|</span>
          <div className="flex items-center gap-2 ml-auto">
            <span className="text-slate-500 uppercase tracking-wide text-[10px] font-semibold">
              Last Scan
            </span>
            <span className="font-mono tabular-nums text-slate-200">
              {fmtRelativeTime(lastSuccessAt)}
            </span>
            {lastBlock && (
              <span className="font-mono tabular-nums text-slate-400 hidden md:inline">
                #{lastBlock.toLocaleString('en-US')}
              </span>
            )}
            <StatusBadge label={freshnessText.toUpperCase()} tone={freshnessTone} />
          </div>
        </div>
      </Panel>

      {/* Primary 4 KPI cards — strictly labeled by owning system */}
      <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
        <KpiCard
          label="Total Simulated Net P&L (Shadow)"
          value={fmtUsdSigned(shadowSummary.totalNet, 4)}
          meta={`${shadowSummary.validCount} completed simulations · No real funds`}
          tone={shadowPnlTone}
          tooltip="Combined simulated profit and loss from full atomic Shadow Execution simulations. Kept strictly separate from Paper Trading and Scanner estimates."
        />
        <KpiCard
          label="Total Shadow Simulations"
          value={shadowSummary.totalCount.toLocaleString('en-US')}
          meta={`${shadowSummary.validCount} completed · ${shadowSummary.totalCount - shadowSummary.validCount} reverted or failed`}
          tone="neutral"
          tooltip="Total non-test flash-loan simulations recorded on Arbitrum One market snapshots."
        />
        <KpiCard
          label="Profitable Simulations (Shadow)"
          value={shadowSummary.profitable.toLocaleString('en-US')}
          meta={
            shadowSummary.validCount > 0
              ? `${((shadowSummary.profitable / shadowSummary.validCount) * 100).toFixed(1)}% of completed simulations`
              : 'No completed simulations yet'
          }
          tone={shadowSummary.profitable > 0 ? 'positive' : 'neutral'}
          tooltip="Simulations where returned WETH exceeded repayment plus all estimated transaction costs."
        />
        <KpiCard
          label="Best Current Opportunity (Scanner)"
          value={fmtUsdSigned(marketSummary.bestRoute?.netUsdc ?? null, 4)}
          meta={
            marketSummary.bestRoute
              ? `${marketSummary.bestRoute.sizeWeth} WETH · ${marketSummary.profitableCount > 0 ? 'Estimated profit' : 'Below break-even'}`
              : 'Waiting for latest scan'
          }
          tone={bestNetTone}
          tooltip="Live quote estimate across all qualified DEX pairs after estimated transaction costs. Not a simulated or executed trade."
        />
      </div>

      {/* Market summary + plain-English explanation */}
      <Panel className="p-5">
        <div className="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-4 pb-4 border-b border-slate-800/80">
          <div>
            <h2 className="text-sm font-semibold text-slate-100">Current Market Summary</h2>
            <p className="text-xs text-slate-400 mt-0.5">
              Live pool coverage on Arbitrum One WETH/USDC updated automatically.
            </p>
          </div>
          <button
            type="button"
            onClick={() => onNavigate('arbitrage')}
            className="inline-flex items-center gap-1.5 text-xs font-medium text-[#afddff] hover:text-blue-200 transition-colors self-start lg:self-auto whitespace-nowrap"
          >
            Open Live Scanner
            <ArrowRight className="w-3.5 h-3.5" aria-hidden="true" />
          </button>
        </div>

        <div className="grid grid-cols-2 lg:grid-cols-4 gap-6 pt-4">
          <div>
            <p className="text-xs text-slate-400">Discovered Pools</p>
            <p className="text-xl font-semibold font-mono tabular-nums text-slate-100 mt-1">
              {marketSummary.discoveredCount}
            </p>
            <p className="text-[11px] text-slate-500 mt-0.5">Uniswap, PancakeSwap, Camelot, SushiSwap, Ramses</p>
          </div>
          <div>
            <p className="text-xs text-slate-400">Qualified Routing Pools</p>
            <p className="text-xl font-semibold font-mono tabular-nums text-slate-100 mt-1">
              {marketSummary.qualifiedCount}
            </p>
            <p className="text-[11px] text-slate-500 mt-0.5">Passed liquidity &amp; quote checks</p>
          </div>
          <div>
            <p className="text-xs text-slate-400">Routes Evaluated</p>
            <p className="text-xl font-semibold font-mono tabular-nums text-slate-100 mt-1">
              {marketSummary.routesEvaluated}
            </p>
            <p className="text-[11px] text-slate-500 mt-0.5">Both directions across trade sizes</p>
          </div>
          <div>
            <p className="text-xs text-slate-400">Current Best Route</p>
            <p className="text-sm font-semibold text-slate-100 mt-1.5 truncate">
              {marketSummary.bestRoute
                ? `${marketSummary.bestRoute.sellPoolLabel ?? marketSummary.bestRoute.sellDex ?? 'DEX'} → ${marketSummary.bestRoute.buyPoolLabel ?? marketSummary.bestRoute.buyDex ?? 'DEX'}`
                : 'Waiting for scan'}
            </p>
            <p className="text-[11px] font-mono tabular-nums text-slate-500 mt-0.5">
              {marketSummary.bestRoute
                ? `${marketSummary.bestRoute.sizeWeth} WETH · Est. ${fmtUsdSigned(marketSummary.bestRoute.netUsdc, 4)}`
                : '—'}
            </p>
          </div>
        </div>

        {/* Plain-English explanation banner */}
        <div
          className={`mt-5 pt-4 border-t border-slate-800/80 flex items-start gap-3 text-xs leading-relaxed ${
            marketSummary.profitableCount > 0 ? 'text-emerald-300' : 'text-slate-300'
          }`}
        >
          {marketSummary.profitableCount > 0 ? (
            <>
              <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0 mt-0.5" aria-hidden="true" />
              <p>
                <strong>
                  {marketSummary.profitableCount} estimated profitable{' '}
                  {marketSummary.profitableCount === 1 ? 'route is' : 'routes are'} currently visible.
                </strong>{' '}
                Review the full cost breakdown in Live Scanner or inspect atomic fork behavior in
                Shadow Execution.
              </p>
            </>
          ) : lastError ? (
            <>
              <ShieldAlert className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" aria-hidden="true" />
              <p className="text-rose-200">
                <strong>Unable to refresh market prices right now.</strong> The network connection
                returned an error, so no routes are marked profitable. Check network status in
                Settings.
              </p>
            </>
          ) : (
            <>
              <Activity className="w-4 h-4 text-[#afddff] shrink-0 mt-0.5" aria-hidden="true" />
              <p>
                <strong>No profitable arbitrage opportunities right now.</strong> On Arbitrum One
                WETH/USDC, price differences between exchanges are usually smaller than swap fees
                plus estimated transaction costs. The system keeps monitoring automatically and only
                flags a route when every cost is verified and net profit is positive.
              </p>
            </>
          )}
        </div>
      </Panel>

      {/* Latest Activity + Quick Separation Card */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
        <Panel className="p-5 flex flex-col justify-between gap-4">
          <div className="space-y-3">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-sm font-semibold text-slate-100">Latest Simulation</h3>
              <span className="text-[11px] font-medium text-slate-500">Shadow Execution</span>
            </div>
            {shadowSummary.latestSim ? (
              <div className="space-y-2 text-xs">
                <div className="flex items-center justify-between gap-2">
                  {latestSimBadge(shadowSummary.latestSim)}
                  <span className="text-slate-500 font-mono tabular-nums">
                    {fmtRelativeTime(shadowSummary.latestSim.timestamp)}
                  </span>
                </div>
                <p className="text-slate-200 font-medium">
                  {shadowSummary.latestSim.sellPoolLabel || shadowSummary.latestSim.sellDex} →{' '}
                  {shadowSummary.latestSim.buyPoolLabel || shadowSummary.latestSim.buyDex}
                </p>
                <p className="text-slate-400 font-mono tabular-nums">
                  {shadowSummary.latestSim.borrowedWeth} WETH · Net{' '}
                  <span
                    className={
                      (shadowSummary.latestSim.forkNetUsdc ?? 0) > 0
                        ? 'text-emerald-400'
                        : 'text-rose-400'
                    }
                  >
                    {fmtUsdSigned(shadowSummary.latestSim.forkNetUsdc, 4)}
                  </span>
                </p>
              </div>
            ) : (
              <p className="text-xs text-slate-400 leading-relaxed">
                No simulations recorded yet. Enable Auto Shadow or run a manual check from Shadow
                Execution.
              </p>
            )}
          </div>
          <button
            type="button"
            onClick={() => onNavigate('arbitrage')}
            className="inline-flex items-center gap-1.5 text-xs font-medium text-[#afddff] hover:text-blue-200 transition-colors self-start"
          >
            View Shadow Execution
            <ArrowRight className="w-3.5 h-3.5" aria-hidden="true" />
          </button>
        </Panel>

        <Panel className="p-5 flex flex-col justify-between gap-4">
          <div className="space-y-3">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-sm font-semibold text-slate-100">Latest Opportunity</h3>
              <span className="text-[11px] font-medium text-slate-500">Scanner Estimate</span>
            </div>
            {marketSummary.latestProfitable ? (
              <div className="space-y-2 text-xs">
                <div className="flex items-center justify-between gap-2">
                  <StatusBadge label="EST. PROFITABLE" tone="positive" />
                  <span className="text-slate-500 font-mono tabular-nums">
                    {fmtRelativeTime(marketSummary.latestProfitable.timestamp)}
                  </span>
                </div>
                <p className="text-slate-200 font-medium">
                  {marketSummary.latestProfitable.directionLabel}
                </p>
                <p className="text-slate-400 font-mono tabular-nums">
                  {marketSummary.latestProfitable.sizeWeth} WETH · Est.{' '}
                  <span className="text-emerald-400">
                    {fmtUsdSigned(marketSummary.latestProfitable.netUsdc, 4)}
                  </span>
                </p>
              </div>
            ) : (
              <div className="space-y-1.5 text-xs">
                <StatusBadge label="NONE CURRENTLY" tone="neutral" />
                <p className="text-slate-400 leading-relaxed pt-1">
                  {marketSummary.bestRoute
                    ? `Closest route is ${fmtUsdSigned(marketSummary.bestRoute.netUsdc, 4)} after estimated transaction costs.`
                    : 'Waiting for first live quote scan.'}
                </p>
              </div>
            )}
          </div>
          <button
            type="button"
            onClick={() => onNavigate('arbitrage')}
            className="inline-flex items-center gap-1.5 text-xs font-medium text-[#afddff] hover:text-blue-200 transition-colors self-start"
          >
            View Live Scanner
            <ArrowRight className="w-3.5 h-3.5" aria-hidden="true" />
          </button>
        </Panel>

        <Panel className="p-5 flex flex-col justify-between gap-4">
          <div className="space-y-3">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-sm font-semibold text-slate-100">
                {shadowSummary.latestFailure ? 'Latest Failure' : 'Paper Trading Account'}
              </h3>
              <span className="text-[11px] font-medium text-slate-500">
                {shadowSummary.latestFailure ? 'Shadow Execution' : 'Separate Ledger'}
              </span>
            </div>
            {shadowSummary.latestFailure ? (
              <div className="space-y-2 text-xs">
                <div className="flex items-center justify-between gap-2">
                  <StatusBadge label={shadowSummary.latestFailure.simulationStatus} tone="negative" />
                  <span className="text-slate-500 font-mono tabular-nums">
                    {fmtRelativeTime(shadowSummary.latestFailure.timestamp)}
                  </span>
                </div>
                <p className="text-slate-200 font-medium">
                  {plainFailureLabel(shadowSummary.latestFailure.failureCategory)}
                </p>
                <p className="text-slate-400">
                  {shadowSummary.latestFailure.sellPoolLabel || shadowSummary.latestFailure.sellDex} →{' '}
                  {shadowSummary.latestFailure.buyPoolLabel || shadowSummary.latestFailure.buyDex}
                </p>
              </div>
            ) : (
              <div className="space-y-2 text-xs">
                <div className="flex items-center gap-2 text-slate-300">
                  <TrendingUp className="w-3.5 h-3.5 text-[#afddff]" aria-hidden="true" />
                  <span className="font-mono tabular-nums">
                    {paperStats.totalTrades} paper trade{paperStats.totalTrades === 1 ? '' : 's'}
                  </span>
                </div>
                <p className="text-slate-400 leading-relaxed">
                  {paperStats.totalTrades === 0
                    ? 'No paper trades recorded yet. Shadow Execution simulations are stored separately.'
                    : `Paper P&L: ${fmtUsdSigned(paperStats.realisedTotalUsdc, 2)} (${paperStats.wins} winning, ${paperStats.losses} losing).`}
                </p>
              </div>
            )}
          </div>
          <button
            type="button"
            onClick={() => onNavigate('paper-trading')}
            className="inline-flex items-center gap-1.5 text-xs font-medium text-[#afddff] hover:text-blue-200 transition-colors self-start"
          >
            View Paper Trading
            <ArrowRight className="w-3.5 h-3.5" aria-hidden="true" />
          </button>
        </Panel>
      </div>

      {/* Subtle safety notice */}
      <div className="flex items-center gap-2 text-xs text-slate-500 px-1">
        <Lock className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
        <p>
          Scanner estimates, Shadow Execution results, and Paper Trading records are tracked
          separately. Live trading remains permanently locked in this build.
        </p>
      </div>
    </div>
  );
}
