import { useState } from 'react';
import {
  CheckCircle2,
  Download,
  ExternalLink,
  Loader2,
  Lock,
  Pause,
  Play,
  ShieldAlert,
  Square,
  Wifi,
  XCircle,
} from 'lucide-react';
import {
  ADDRESS_LIST,
  ARBITRUM_CHAIN_ID,
  EXECUTION_ROUTERS,
  RISK_ITEMS,
} from '../constants';
import { MIN_LIQUIDITY_USDC, MIN_LIQUIDITY_WETH } from '../services/multiDexScanner';
import type {
  ArbSettings,
  BlockConsistencyInfo,
  BotRpcMode,
  ConnectionMode,
  LiveGateThresholds,
  LiveHardLimits,
  LocalBotMeta,
  RpcHealthStatus,
  RpcTestResult,
  ShadowConfig,
  ShadowRuntimeMeta,
} from '../types';
import { formatTime, shortenAddress } from '../utils/format';
import { ContractTab } from './ContractTab';
import { LiveTab } from './LiveTab';
import type { PaperStats } from './PaperTab';
import { RisksTab } from './RisksTab';
import { Collapsible, InfoTip, PageHeader, Panel, StatusBadge, fmtRelativeTime } from './ui';

interface SettingsTabProps {
  settings: ArbSettings;
  onChangeSettings: (next: ArbSettings) => void;
  shadowConfig: ShadowConfig;
  shadowMeta: ShadowRuntimeMeta;
  onChangeShadowConfig: (patch: Partial<ShadowConfig>) => void;
  onStartAutoShadow: () => Promise<void>;
  onStopAutoShadow: () => Promise<void>;
  botMeta: LocalBotMeta;
  hasServerRpc: boolean;
  connectionMode: ConnectionMode;
  verifiedChainId: number | null;
  lastBlock: number | null;
  lastSuccessAt: number | null;
  lastError: string | null;
  blockConsistency: BlockConsistencyInfo | null;
  isTestingRpc: boolean;
  rpcTestResult: RpcTestResult | null;
  onTestRpc: () => void;
  onChangeBotConfig: (patch: { intervalMs?: number; rpcMode?: BotRpcMode }) => void;
  isScannerRunning: boolean;
  onStartValidation: () => void;
  onStopValidation: () => void;
  // Advanced developer settings
  paperStats: PaperStats;
  riskChecks: Record<string, boolean>;
  onToggleRisk: (id: string) => void;
  onResetRisks: () => void;
  thresholds: LiveGateThresholds;
  hardLimits: LiveHardLimits;
  killSwitchTriggered: boolean;
  onChangeThresholds: (next: LiveGateThresholds) => void;
  onChangeHardLimits: (next: LiveHardLimits) => void;
  onKillSwitch: () => void;
  onResetKillSwitch: () => void;
}

function healthStatusLabel(status?: RpcHealthStatus): string {
  switch (status) {
    case 'healthy':
      return 'Healthy';
    case 'auth_error':
      return 'Authentication error (401/403)';
    case 'rate_limited':
      return 'Rate limited (429)';
    case 'network_error':
      return 'Network timeout or unreachable';
    case 'invalid_response':
      return 'Invalid response';
    case 'config_error':
      return 'Configuration error';
    case 'chain_mismatch':
      return 'Wrong network';
    default:
      return 'Unknown';
  }
}

const inputCls =
  'w-full px-3 py-2 text-xs font-mono tabular-nums bg-[#090e1a] border border-slate-700/80 rounded-lg text-slate-100 placeholder:text-slate-600 focus:outline-none focus:border-blue-500 focus:ring-1 focus:ring-blue-500';
const labelCls = 'block text-xs font-medium text-slate-300 mb-1.5';

export function SettingsTab({
  settings,
  onChangeSettings,
  shadowConfig,
  shadowMeta,
  onChangeShadowConfig,
  onStartAutoShadow,
  onStopAutoShadow,
  botMeta,
  hasServerRpc,
  connectionMode,
  verifiedChainId,
  lastBlock,
  lastSuccessAt,
  lastError,
  blockConsistency,
  isTestingRpc,
  rpcTestResult,
  onTestRpc,
  onChangeBotConfig,
  isScannerRunning,
  onStartValidation,
  onStopValidation,
  paperStats,
  riskChecks,
  onToggleRisk,
  onResetRisks,
  thresholds,
  hardLimits,
  killSwitchTriggered,
  onChangeThresholds,
  onChangeHardLimits,
  onKillSwitch,
  onResetKillSwitch,
}: SettingsTabProps) {
  const [devSection, setDevSection] = useState<'diagnostics' | 'live' | 'risks' | 'contract'>(
    'diagnostics'
  );
  const [shadowBusy, setShadowBusy] = useState(false);

  const updateSetting = <K extends keyof ArbSettings>(key: K, value: ArbSettings[K]) => {
    onChangeSettings({ ...settings, [key]: value });
  };

  const tickedRisksCount = RISK_ITEMS.filter((r) => Boolean(riskChecks[r.id])).length;

  const handleToggleAutoShadow = async () => {
    setShadowBusy(true);
    try {
      if (shadowConfig.autoEnabled) await onStopAutoShadow();
      else await onStartAutoShadow();
    } finally {
      setShadowBusy(false);
    }
  };

  return (
    <div className="space-y-6">
      <PageHeader
        title="Settings"
        subtitle="Configure trading thresholds, automation limits, and network connections. Developer diagnostics and safety tools are tucked away below."
        actions={<StatusBadge label="LIVE MODE LOCKED" tone="neutral" />}
      />

      {/* A. Trading Configuration */}
      <Panel className="p-5 space-y-5">
        <div className="flex flex-wrap items-start justify-between gap-3 pb-4 border-b border-slate-800/80">
          <div>
            <h2 className="text-sm font-semibold text-slate-100">A. Trading Configuration</h2>
            <p className="text-xs text-slate-400 mt-0.5">
              Controls which trade sizes, fee tiers, and safety buffers are evaluated by the
              scanner.
            </p>
          </div>
          <span className="text-[11px] text-slate-400 font-mono tabular-nums">
            Min pool liquidity: {MIN_LIQUIDITY_WETH} WETH / ${MIN_LIQUIDITY_USDC.toLocaleString()} USDC
          </span>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
          <div>
            <label htmlFor="set-sizes" className={labelCls}>
              Trade Sizes (WETH)
            </label>
            <input
              id="set-sizes"
              type="text"
              value={settings.tradeSizesText}
              onChange={(e) => updateSetting('tradeSizesText', e.target.value)}
              className={inputCls}
            />
            <p className="text-[11px] text-slate-500 mt-1">Comma-separated loan sizes.</p>
          </div>

          <div>
            <label htmlFor="set-tiers" className={labelCls}>
              Fee Tiers (bps)
            </label>
            <input
              id="set-tiers"
              type="text"
              value={settings.feeTiersText}
              onChange={(e) => updateSetting('feeTiersText', e.target.value)}
              className={inputCls}
            />
            <p className="text-[11px] text-slate-500 mt-1">e.g. 500 (0.05%), 3000 (0.30%).</p>
          </div>

          <div>
            <label htmlFor="set-min-profit" className={labelCls}>
              Minimum Profit Threshold (WETH)
            </label>
            <input
              id="set-min-profit"
              type="number"
              min={0}
              step={0.0005}
              value={settings.minNetProfitWeth}
              onChange={(e) =>
                updateSetting('minNetProfitWeth', Math.max(0, Number(e.target.value) || 0))
              }
              className={inputCls}
            />
            <p className="text-[11px] text-slate-500 mt-1">Required net profit to flag a route.</p>
          </div>

          <div>
            <label htmlFor="set-slippage" className={labelCls}>
              Slippage Buffer (%)
            </label>
            <input
              id="set-slippage"
              type="number"
              min={0}
              max={5}
              step={0.01}
              value={settings.slippageBufferPct}
              onChange={(e) =>
                updateSetting('slippageBufferPct', Math.max(0, Number(e.target.value) || 0))
              }
              className={inputCls}
            />
            <p className="text-[11px] text-slate-500 mt-1">Reserved for price movement.</p>
          </div>

          <div>
            <label htmlFor="set-uncertainty" className={labelCls}>
              Extra Safety Cushion (WETH)
            </label>
            <input
              id="set-uncertainty"
              type="number"
              min={0}
              step={0.0005}
              value={settings.uncertaintyBufferWeth}
              onChange={(e) =>
                updateSetting('uncertaintyBufferWeth', Math.max(0, Number(e.target.value) || 0))
              }
              className={inputCls}
            />
          </div>

          <div>
            <label htmlFor="set-flash-fee" className={labelCls}>
              Flash-Loan Fee Override (%)
            </label>
            <input
              id="set-flash-fee"
              type="number"
              min={0}
              max={2}
              step={0.01}
              value={settings.flashLoanFeePct}
              onChange={(e) =>
                updateSetting('flashLoanFeePct', Math.max(0, Number(e.target.value) || 0))
              }
              className={inputCls}
            />
          </div>

          <div>
            <label htmlFor="set-gas-units" className={labelCls}>
              Scanner Fallback Gas Units
            </label>
            <input
              id="set-gas-units"
              type="number"
              min={100000}
              step={10000}
              value={settings.gasUnits}
              onChange={(e) =>
                updateSetting('gasUnits', Math.max(100000, Math.round(Number(e.target.value) || 600000)))
              }
              className={inputCls}
            />
          </div>

          <div className="flex flex-col justify-center text-[11px] text-slate-400 bg-[#090e1a] border border-slate-800/80 rounded-lg px-3 py-2.5">
            <span className="font-medium text-slate-300">Pool Qualification</span>
            <span className="mt-0.5">
              Pools below {MIN_LIQUIDITY_WETH} WETH or ${MIN_LIQUIDITY_USDC.toLocaleString()} USDC
              are automatically excluded from routing.
            </span>
          </div>
        </div>
      </Panel>

      {/* B. Automation */}
      <Panel className="p-5 space-y-5">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 pb-4 border-b border-slate-800/80">
          <div>
            <h2 className="text-sm font-semibold text-slate-100">B. Automation</h2>
            <p className="text-xs text-slate-400 mt-0.5">
              Schedule, rate limits, and safety margins for automated Shadow Execution checks.
            </p>
          </div>
          <button
            type="button"
            disabled={!botMeta.connected || shadowBusy}
            onClick={() => void handleToggleAutoShadow()}
            className={`inline-flex items-center gap-2 px-4 py-2 text-xs font-semibold rounded-lg transition-colors whitespace-nowrap shrink-0 disabled:opacity-50 ${
              shadowConfig.autoEnabled
                ? 'bg-slate-800 text-slate-100 hover:bg-slate-700 border border-slate-700'
                : 'bg-blue-600 text-white hover:bg-blue-500'
            }`}
          >
            {shadowConfig.autoEnabled ? (
              <>
                <Square className="w-3.5 h-3.5" aria-hidden="true" />
                {shadowBusy ? 'Stopping…' : 'Stop Auto Shadow'}
              </>
            ) : (
              <>
                <Play className="w-3.5 h-3.5" aria-hidden="true" />
                {shadowBusy ? 'Starting…' : 'Start Auto Shadow'}
              </>
            )}
          </button>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
          <div>
            <label htmlFor="auto-interval" className={labelCls}>
              Check Frequency (seconds)
            </label>
            <input
              id="auto-interval"
              type="number"
              min={5}
              max={600}
              value={Math.round(shadowConfig.minIntervalMs / 1000)}
              onChange={(e) => {
                const s = Math.max(5, Math.min(600, Number(e.target.value) || 30));
                onChangeShadowConfig({ minIntervalMs: s * 1000 });
              }}
              className={inputCls}
            />
          </div>

          <div>
            <label htmlFor="auto-cooldown" className={labelCls}>
              Per-Route Cooldown (seconds)
            </label>
            <input
              id="auto-cooldown"
              type="number"
              min={5}
              max={600}
              value={Math.round(shadowConfig.routeCooldownMs / 1000)}
              onChange={(e) => {
                const s = Math.max(5, Math.min(600, Number(e.target.value) || 60));
                onChangeShadowConfig({ routeCooldownMs: s * 1000 });
              }}
              className={inputCls}
            />
          </div>

          <div>
            <label htmlFor="auto-concurrent" className={labelCls}>
              Max Concurrent Checks
            </label>
            <input
              id="auto-concurrent"
              type="number"
              min={1}
              max={3}
              value={shadowConfig.maxConcurrentSimulations}
              onChange={(e) =>
                onChangeShadowConfig({
                  maxConcurrentSimulations: Math.max(1, Math.min(3, Math.round(Number(e.target.value) || 1))),
                })
              }
              className={inputCls}
            />
          </div>

          <div>
            <label htmlFor="auto-rpc-limit" className={labelCls}>
              Max Network Requests / Min
            </label>
            <input
              id="auto-rpc-limit"
              type="number"
              min={4}
              max={240}
              value={shadowConfig.maxRpcRequestsPerMinute}
              onChange={(e) =>
                onChangeShadowConfig({
                  maxRpcRequestsPerMinute: Math.max(4, Math.min(240, Math.round(Number(e.target.value) || 40))),
                })
              }
              className={inputCls}
            />
          </div>

          <div>
            <label htmlFor="auto-hourly" className={labelCls}>
              Max Simulations / Hour
            </label>
            <input
              id="auto-hourly"
              type="number"
              min={1}
              max={500}
              value={shadowConfig.maxSimulationsPerHour}
              onChange={(e) =>
                onChangeShadowConfig({
                  maxSimulationsPerHour: Math.max(1, Math.min(500, Math.round(Number(e.target.value) || 60))),
                })
              }
              className={inputCls}
            />
          </div>

          <div>
            <label htmlFor="auto-gas-margin" className={labelCls}>
              <span className="inline-flex items-center gap-1.5">
                Gas Safety Margin (%)
                <InfoTip text="Extra buffer added on top of measured network gas before deciding if a simulation is profitable." />
              </span>
            </label>
            <input
              id="auto-gas-margin"
              type="number"
              min={0}
              max={100}
              value={shadowConfig.gasSafetyMarginPct}
              onChange={(e) =>
                onChangeShadowConfig({
                  gasSafetyMarginPct: Math.max(0, Math.min(100, Number(e.target.value) || 0)),
                })
              }
              className={inputCls}
            />
          </div>

          <div>
            <label htmlFor="auto-retries" className={labelCls}>
              Transient Retries
            </label>
            <input
              id="auto-retries"
              type="number"
              min={0}
              max={5}
              value={shadowConfig.maxRetries}
              onChange={(e) =>
                onChangeShadowConfig({
                  maxRetries: Math.max(0, Math.min(5, Math.round(Number(e.target.value) || 0))),
                })
              }
              className={inputCls}
            />
          </div>

          <div>
            <label htmlFor="auto-max-loan" className={labelCls}>
              Max Flash Loan (WETH)
            </label>
            <input
              id="auto-max-loan"
              type="number"
              min={0.01}
              max={100}
              step={0.1}
              value={shadowConfig.maxLoanWeth}
              onChange={(e) =>
                onChangeShadowConfig({
                  maxLoanWeth: Math.max(0.01, Math.min(100, Number(e.target.value) || 5)),
                })
              }
              className={inputCls}
            />
          </div>
        </div>

        <label className="flex items-center justify-between gap-4 pt-3 border-t border-slate-800/80 cursor-pointer">
          <div>
            <p className="text-xs font-medium text-slate-200">
              Simulate top route when no route is profitable
            </p>
            <p className="text-[11px] text-slate-500 mt-0.5">
              Keeps gas estimates and slippage accuracy calibrated even during quiet markets.
            </p>
          </div>
          <input
            type="checkbox"
            checked={shadowConfig.simulateTopWhenNoneProfitable}
            onChange={(e) =>
              onChangeShadowConfig({ simulateTopWhenNoneProfitable: e.target.checked })
            }
            className="h-4 w-4 rounded border-slate-600 bg-[#090e1a] text-blue-500 focus:ring-blue-500 shrink-0"
          />
        </label>
      </Panel>

      {/* C. Network */}
      <Panel className="p-5 space-y-5">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 pb-4 border-b border-slate-800/80">
          <div>
            <h2 className="text-sm font-semibold text-slate-100">C. Network</h2>
            <p className="text-xs text-slate-400 mt-0.5">
              Arbitrum One connection status, 24/7 scanner runner, and local backup. Custom URLs stay
              in memory only and are never saved.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={isScannerRunning ? onStopValidation : onStartValidation}
              className={`inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold rounded-lg transition-colors whitespace-nowrap ${
                isScannerRunning
                  ? 'bg-slate-800 text-slate-100 hover:bg-slate-700 border border-slate-700'
                  : 'bg-emerald-600 text-white hover:bg-emerald-500'
              }`}
            >
              {isScannerRunning ? (
                <>
                  <Pause className="w-3.5 h-3.5" aria-hidden="true" />
                  Stop Scanner Bot
                </>
              ) : (
                <>
                  <Play className="w-3.5 h-3.5" aria-hidden="true" />
                  Start Scanner Bot
                </>
              )}
            </button>
            <button
              type="button"
              onClick={onTestRpc}
              disabled={isTestingRpc}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-slate-200 bg-[#141f35] border border-slate-700 hover:bg-[#1a2844] disabled:opacity-50 rounded-lg transition-colors whitespace-nowrap"
            >
              {isTestingRpc ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
              ) : (
                <Wifi className="w-3.5 h-3.5" aria-hidden="true" />
              )}
              Test Connection
            </button>
            <a
              href="/api/bot/export"
              download
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-slate-200 bg-[#141f35] border border-slate-700 hover:bg-[#1a2844] rounded-lg transition-colors whitespace-nowrap"
            >
              <Download className="w-3.5 h-3.5" aria-hidden="true" />
              Export Backup
            </a>
          </div>
        </div>

        <div className="grid grid-cols-2 lg:grid-cols-4 gap-4 text-xs">
          <div>
            <p className="text-slate-500">Network / Chain ID</p>
            <p className="font-mono tabular-nums font-medium text-slate-100 mt-1">
              Arbitrum One ({verifiedChainId ?? ARBITRUM_CHAIN_ID})
            </p>
          </div>
          <div>
            <p className="text-slate-500">Connection Status</p>
            <div className="mt-1">
              <StatusBadge
                label={
                  lastError
                    ? 'ERROR'
                    : connectionMode === 'ws'
                      ? 'WEBSOCKET LIVE'
                      : botMeta.botRunning || isScannerRunning
                        ? 'CONNECTED'
                        : 'STOPPED'
                }
                tone={lastError ? 'negative' : botMeta.botRunning || isScannerRunning ? 'positive' : 'neutral'}
              />
            </div>
          </div>
          <div>
            <p className="text-slate-500">Latest Block</p>
            <p className="font-mono tabular-nums font-medium text-slate-100 mt-1">
              {lastBlock ? `#${lastBlock.toLocaleString('en-US')}` : 'Waiting…'}
            </p>
          </div>
          <div>
            <p className="text-slate-500">Last Updated</p>
            <p className="font-mono tabular-nums font-medium text-slate-100 mt-1">
              {fmtRelativeTime(lastSuccessAt)}
            </p>
          </div>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-4 pt-3 border-t border-slate-800/80">
          <div>
            <label htmlFor="bot-rpc-source" className={labelCls}>
              24/7 Server Scanner Network Source
            </label>
            <select
              id="bot-rpc-source"
              value={botMeta.rpcMode}
              onChange={(e) => onChangeBotConfig({ rpcMode: e.target.value as BotRpcMode })}
              className={inputCls}
            >
              <option value="server-secret" disabled={!hasServerRpc}>
                Configured Server Secret{hasServerRpc ? ' (Active option)' : ' — Not set'}
              </option>
              <option value="public-default">Public Arbitrum One Node</option>
            </select>
          </div>

          <div>
            <label htmlFor="bot-scan-interval" className={labelCls}>
              Server Scan Interval
            </label>
            <select
              id="bot-scan-interval"
              value={botMeta.intervalMs}
              onChange={(e) => onChangeBotConfig({ intervalMs: Number(e.target.value) })}
              className={inputCls}
            >
              <option value={3000}>Every 3 seconds</option>
              <option value={5000}>Every 5 seconds (default)</option>
              <option value={10000}>Every 10 seconds</option>
              <option value={15000}>Every 15 seconds</option>
              <option value={30000}>Every 30 seconds</option>
            </select>
          </div>

          <div>
            <label htmlFor="custom-rpc-https" className={labelCls}>
              Custom HTTPS RPC URL (optional, memory only)
            </label>
            <input
              id="custom-rpc-https"
              type="password"
              autoComplete="off"
              value={settings.rpcUrl}
              onChange={(e) => updateSetting('rpcUrl', e.target.value)}
              placeholder="https://arb1.arbitrum.io/rpc"
              className={inputCls}
            />
          </div>

          <div>
            <label htmlFor="custom-rpc-ws" className={labelCls}>
              Custom WebSocket URL (optional, memory only)
            </label>
            <input
              id="custom-rpc-ws"
              type="password"
              autoComplete="off"
              value={settings.wsUrl}
              onChange={(e) => updateSetting('wsUrl', e.target.value)}
              placeholder="wss://..."
              className={inputCls}
            />
          </div>
        </div>

        <label className="flex items-center justify-between gap-4 pt-2 cursor-pointer">
          <div>
            <p className="text-xs font-medium text-slate-200">
              Use secure server proxy when available
            </p>
            <p className="text-[11px] text-slate-500 mt-0.5">
              Routes requests through the backend so private credentials never reach the browser.
            </p>
          </div>
          <input
            type="checkbox"
            checked={settings.useServerProxy}
            onChange={(e) => updateSetting('useServerProxy', e.target.checked)}
            className="h-4 w-4 rounded border-slate-600 bg-[#090e1a] text-blue-500 focus:ring-blue-500 shrink-0"
          />
        </label>
      </Panel>

      {/* D. Advanced Developer Settings (collapsible) */}
      <Collapsible
        title="D. Advanced Developer Settings"
        subtitle="Detailed network diagnostics, contract & router addresses, live-mode safety locks, risk checklist, and reference contract source."
        badge={<StatusBadge label="DEVELOPER TOOLS" tone="neutral" />}
      >
        <div className="p-5 space-y-5">
          {/* Sub-navigation pills */}
          <div className="inline-flex flex-wrap items-center gap-1 p-1 bg-[#090e1a] border border-slate-800/80 rounded-lg">
            {(
              [
                ['diagnostics', 'Diagnostics & Contracts'],
                ['live', 'Live Safety Lock'],
                ['risks', `Risks Checklist (${tickedRisksCount}/${RISK_ITEMS.length})`],
                ['contract', 'Reference Code'],
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                onClick={() => setDevSection(key)}
                className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
                  devSection === key
                    ? 'bg-[#1a2844] text-[#afddff]'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                {label}
              </button>
            ))}
          </div>

          {devSection === 'diagnostics' && (
            <div className="space-y-5">
              {/* Detailed RPC Diagnostics */}
              <div className="space-y-3">
                <div className="flex items-center justify-between gap-2">
                  <h3 className="text-sm font-semibold text-slate-100">Detailed RPC Diagnostics</h3>
                  <span className="text-[11px] font-mono text-slate-500">
                    Active source: {botMeta.activeRpcSource}
                  </span>
                </div>

                {rpcTestResult ? (
                  <div
                    className={`p-4 rounded-lg border text-xs space-y-2 ${
                      rpcTestResult.http.ok
                        ? 'bg-emerald-500/8 border-emerald-500/25 text-emerald-100'
                        : 'bg-rose-500/8 border-rose-500/25 text-rose-100'
                    }`}
                  >
                    <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
                      <span className="inline-flex items-center gap-1.5 font-semibold">
                        {rpcTestResult.http.ok ? (
                          <CheckCircle2 className="w-4 h-4 text-emerald-400" aria-hidden="true" />
                        ) : (
                          <XCircle className="w-4 h-4 text-rose-400" aria-hidden="true" />
                        )}
                        {healthStatusLabel(rpcTestResult.http.healthStatus)}
                      </span>
                      <span className="font-mono tabular-nums text-slate-300">
                        Chain: {rpcTestResult.http.chainId ?? 'failed'}
                      </span>
                      <span className="font-mono tabular-nums text-slate-300">
                        Block: {rpcTestResult.http.blockNumber?.toLocaleString() ?? '—'}
                      </span>
                      <span className="font-mono tabular-nums text-slate-300">
                        Latency: {rpcTestResult.http.latencyMs} ms
                      </span>
                    </div>
                    {rpcTestResult.http.error && (
                      <p className="text-rose-300">{rpcTestResult.http.error}</p>
                    )}
                    {rpcTestResult.http.secretDiagnostics?.keyFormatIssue && (
                      <p className="text-amber-300">
                        Credential format note: {rpcTestResult.http.secretDiagnostics.keyFormatIssue}
                      </p>
                    )}
                  </div>
                ) : (
                  <p className="text-xs text-slate-400">
                    Click <strong className="text-slate-200">Test Connection</strong> above to run
                    live chain ID, block height, and pool checks.
                  </p>
                )}

                {blockConsistency && (
                  <div className="text-xs text-slate-400 font-mono tabular-nums bg-[#090e1a] border border-slate-800/80 rounded-lg px-4 py-3 space-y-1">
                    <p>
                      ArbSys L2 Block: #{blockConsistency.l2BlockNumber.toLocaleString()} ·
                      Difference between market data blocks:{' '}
                      {blockConsistency.blockDiff ?? 0} · Consistent:{' '}
                      {blockConsistency.consistent ? 'Yes' : 'No'}
                    </p>
                    <p className="font-sans text-[11px] text-slate-500">{blockConsistency.note}</p>
                  </div>
                )}
              </div>

              {/* Verified Contract & Router Addresses */}
              <div className="space-y-3 pt-4 border-t border-slate-800/80">
                <h3 className="text-sm font-semibold text-slate-100">
                  Verified Arbitrum One Contracts &amp; Routers
                </h3>
                <div className="overflow-x-auto">
                  <table className="w-full text-xs">
                    <thead>
                      <tr className="border-b border-slate-800/80 text-slate-400 text-[11px]">
                        <th className="py-2 pr-4 text-left font-medium">Component</th>
                        <th className="py-2 px-3 text-left font-medium">Purpose</th>
                        <th className="py-2 pl-3 text-right font-medium">Address</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-800/60">
                      {ADDRESS_LIST.map((item) => (
                        <tr key={item.address}>
                          <td className="py-2.5 pr-4 text-slate-200 font-medium whitespace-nowrap">
                            {item.label}
                          </td>
                          <td className="py-2.5 px-3 text-slate-400 whitespace-nowrap">
                            {item.note}
                          </td>
                          <td className="py-2.5 pl-3 text-right font-mono tabular-nums whitespace-nowrap">
                            <a
                              href={`https://arbiscan.io/address/${item.address}`}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="inline-flex items-center gap-1 text-[#afddff] hover:text-blue-200"
                            >
                              {shortenAddress(item.address)}
                              <ExternalLink className="w-3 h-3" aria-hidden="true" />
                            </a>
                          </td>
                        </tr>
                      ))}
                      <tr>
                        <td className="py-2.5 pr-4 text-slate-200 font-medium whitespace-nowrap">
                          SushiSwap V3 SwapRouter
                        </td>
                        <td className="py-2.5 px-3 text-slate-400 whitespace-nowrap">
                          Shadow simulation router
                        </td>
                        <td className="py-2.5 pl-3 text-right font-mono tabular-nums whitespace-nowrap">
                          <a
                            href={`https://arbiscan.io/address/${EXECUTION_ROUTERS.SUSHIV3_SWAP_ROUTER}`}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="inline-flex items-center gap-1 text-[#afddff] hover:text-blue-200"
                          >
                            {shortenAddress(EXECUTION_ROUTERS.SUSHIV3_SWAP_ROUTER)}
                            <ExternalLink className="w-3 h-3" aria-hidden="true" />
                          </a>
                        </td>
                      </tr>
                      <tr>
                        <td className="py-2.5 pr-4 text-slate-200 font-medium whitespace-nowrap">
                          Camelot V3 SwapRouter
                        </td>
                        <td className="py-2.5 px-3 text-slate-400 whitespace-nowrap">
                          Shadow simulation router
                        </td>
                        <td className="py-2.5 pl-3 text-right font-mono tabular-nums whitespace-nowrap">
                          <a
                            href={`https://arbiscan.io/address/${EXECUTION_ROUTERS.CAMELOT_V3_SWAP_ROUTER}`}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="inline-flex items-center gap-1 text-[#afddff] hover:text-blue-200"
                          >
                            {shortenAddress(EXECUTION_ROUTERS.CAMELOT_V3_SWAP_ROUTER)}
                            <ExternalLink className="w-3 h-3" aria-hidden="true" />
                          </a>
                        </td>
                      </tr>
                    </tbody>
                  </table>
                </div>
              </div>

              {/* Raw Technical Runtime Log */}
              <div className="space-y-2 pt-4 border-t border-slate-800/80">
                <h3 className="text-sm font-semibold text-slate-100">Technical Runtime Log</h3>
                <div className="bg-[#090e1a] border border-slate-800/80 rounded-lg p-3.5 text-[11px] font-mono text-slate-400 space-y-1">
                  <p>storage_file: {botMeta.storageFile}</p>
                  <p>last_saved_at: {botMeta.savedAt ? formatTime(botMeta.savedAt) : 'never'}</p>
                  <p>shadow_active_sims: {shadowMeta.activeSimulations}</p>
                  <p>shadow_rpc_reqs_1m: {shadowMeta.rpcRequestsLastMinute} / {shadowConfig.maxRpcRequestsPerMinute}</p>
                  <p>shadow_suppressed_duplicates: {shadowMeta.suppressedDuplicates}</p>
                  <p>shadow_last_skip_reason: {shadowMeta.lastAutoSkipReason ?? 'none'}</p>
                  <p className={lastError ? 'text-rose-400' : 'text-emerald-400'}>
                    last_error: {lastError ?? 'none'}
                  </p>
                </div>
              </div>
            </div>
          )}

          {devSection === 'live' && (
            <div className="space-y-4">
              <div className="flex items-center gap-2 text-xs text-slate-400">
                <Lock className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                <span>Live signing and broadcasting remain permanently disabled in this build.</span>
              </div>
              <LiveTab
                settings={settings}
                paperStats={paperStats}
                riskChecks={riskChecks}
                thresholds={thresholds}
                hardLimits={hardLimits}
                killSwitchTriggered={killSwitchTriggered}
                onChangeThresholds={onChangeThresholds}
                onChangeHardLimits={onChangeHardLimits}
                onKillSwitch={onKillSwitch}
                onResetKillSwitch={onResetKillSwitch}
                onGoToRisks={() => setDevSection('risks')}
              />
            </div>
          )}

          {devSection === 'risks' && (
            <RisksTab
              checks={riskChecks}
              onToggle={onToggleRisk}
              onReset={onResetRisks}
            />
          )}

          {devSection === 'contract' && <ContractTab />}
        </div>
      </Collapsible>

      <div className="flex items-center gap-2 text-xs text-slate-500 px-1">
        <ShieldAlert className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
        <p>
          Private API keys and credentials are never stored in the browser or written to disk backups.
        </p>
      </div>
    </div>
  );
}
