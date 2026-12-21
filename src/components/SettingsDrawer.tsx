import { CheckCircle2, Loader2, RotateCcw, Wifi, X, XCircle } from 'lucide-react';
import { DEFAULT_SETTINGS } from '../constants';
import { ArbSettings, RpcEndpointCheck, RpcTestResult } from '../types';

interface SettingsDrawerProps {
  open: boolean;
  settings: ArbSettings;
  hasServerRpc: boolean;
  isTestingRpc: boolean;
  rpcTestResult: RpcTestResult | null;
  onTestRpc: () => void;
  onChange: (next: ArbSettings) => void;
  onClose: () => void;
}

function sourceLabel(source: RpcEndpointCheck['source']): string {
  switch (source) {
    case 'server-secret':
      return 'Server secret (ARBITRUM_RPC_URL)';
    case 'custom-https':
      return 'HTTPS via server proxy';
    case 'public-default':
      return 'Public fallback via server proxy';
    case 'direct-https':
      return 'Direct browser HTTPS';
    case 'websocket':
      return 'Browser WebSocket';
  }
}

function healthLabel(status?: RpcEndpointCheck['healthStatus']): string {
  switch (status) {
    case 'healthy':
      return 'Healthy';
    case 'auth_error':
      return 'Auth Error (401/403)';
    case 'rate_limited':
      return 'Rate Limited (429)';
    case 'network_error':
      return 'Network / Timeout Error';
    case 'invalid_response':
      return 'Invalid Response';
    case 'config_error':
      return 'Config Error';
    case 'chain_mismatch':
      return 'Chain Mismatch';
    default:
      return 'Failed';
  }
}

export function SettingsDrawer({
  open,
  settings,
  hasServerRpc,
  isTestingRpc,
  rpcTestResult,
  onTestRpc,
  onChange,
  onClose,
}: SettingsDrawerProps) {
  if (!open) return null;

  const update = <K extends keyof ArbSettings>(key: K, value: ArbSettings[K]) => {
    onChange({ ...settings, [key]: value });
  };

  return (
    <div
      className="fixed inset-0 z-50 flex justify-end"
      role="dialog"
      aria-modal="true"
      aria-label="Scanner and cost settings"
    >
      <div
        className="fixed inset-0 bg-slate-900/35 backdrop-blur-[1px]"
        onClick={onClose}
        aria-hidden="true"
      />
      <div className="relative z-10 w-full max-w-md bg-white h-full border-l border-slate-200 flex flex-col shadow-xl">
        <div className="px-6 py-4 border-b border-slate-200 flex items-center justify-between gap-4">
          <div>
            <h2 className="text-base font-semibold text-slate-900">Scanner Settings</h2>
            <p className="text-xs text-slate-500 mt-0.5">
              Stored in browser memory only · Cleared on refresh
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-2 rounded text-slate-500 hover:text-slate-900 hover:bg-slate-100 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600"
            aria-label="Close settings"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto px-6 py-5 space-y-5 thin-scrollbar">
          <div className="space-y-4">
            <h3 className="text-xs font-semibold text-slate-700 tracking-normal">
              Arbitrum One Endpoints
            </h3>

            <label className="flex items-start gap-2.5 p-3 bg-slate-50 border border-slate-200 rounded-md cursor-pointer">
              <input
                type="checkbox"
                checked={settings.useServerProxy}
                onChange={(e) => update('useServerProxy', e.target.checked)}
                className="mt-0.5 h-4 w-4 rounded border-slate-300 text-blue-700 focus:ring-blue-600"
              />
              <div className="text-xs leading-relaxed">
                <span className="font-semibold text-slate-900 block">
                  Use secure server-side RPC proxy
                </span>
                <span className="text-slate-600">
                  Prevents browser CORS errors on Alchemy/Infura HTTPS URLs and keeps{' '}
                  <span className="font-mono">ARBITRUM_RPC_URL</span> secrets off the client.
                </span>
              </div>
            </label>

            <div>
              <label htmlFor="setting-rpc" className="block text-xs font-medium text-slate-700 mb-1.5">
                RPC URL (HTTPS{settings.useServerProxy ? ', optional if secret set' : ''})
              </label>
              <input
                id="setting-rpc"
                type="url"
                value={settings.rpcUrl}
                onChange={(e) => update('rpcUrl', e.target.value)}
                placeholder={
                  hasServerRpc && settings.useServerProxy
                    ? 'Leave blank to use server secret ARBITRUM_RPC_URL'
                    : 'https://arb1.arbitrum.io/rpc'
                }
                className="w-full px-3 py-2 text-xs font-mono bg-slate-50 border border-slate-200 rounded-md text-slate-900 focus:bg-white focus:outline-none focus:ring-2 focus:ring-blue-600"
              />
              <p className="text-[11px] text-slate-500 mt-1">
                {hasServerRpc
                  ? 'Server secret ARBITRUM_RPC_URL is configured (key stays on server). Leave this blank to use it, or override with an HTTPS URL.'
                  : 'For private Alchemy keys without exposing them in browser memory, set ARBITRUM_RPC_URL in AI Studio Secrets and clear this field.'}
              </p>
            </div>

            <div>
              <label htmlFor="setting-ws" className="block text-xs font-medium text-slate-700 mb-1.5">
                WebSocket URL (WSS, optional)
              </label>
              <input
                id="setting-ws"
                type="url"
                value={settings.wsUrl}
                onChange={(e) => update('wsUrl', e.target.value)}
                placeholder="wss://arb-mainnet.g.alchemy.com/v2/..."
                className="w-full px-3 py-2 text-xs font-mono bg-slate-50 border border-slate-200 rounded-md text-slate-900 focus:bg-white focus:outline-none focus:ring-2 focus:ring-blue-600"
              />
              <p className="text-[11px] text-slate-500 mt-1">
                When connected and verified on chain 42161, scans run over WebSocket on new blocks and
                Swap events. Otherwise falls back to 5-second HTTPS polling.
              </p>
            </div>

            <div className="space-y-2.5">
              <button
                type="button"
                onClick={onTestRpc}
                disabled={isTestingRpc}
                className="w-full inline-flex items-center justify-center gap-2 px-3.5 py-2.5 text-xs font-semibold text-slate-900 bg-white border border-slate-300 hover:bg-slate-50 disabled:opacity-50 rounded-md transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600"
              >
                {isTestingRpc ? (
                  <>
                    <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
                    Testing eth_chainId &amp; block…
                  </>
                ) : (
                  <>
                    <Wifi className="w-3.5 h-3.5" aria-hidden="true" />
                    Test RPC Connection
                  </>
                )}
              </button>

              {rpcTestResult && (
                <div className="border border-slate-200 rounded-md p-3 space-y-2 text-xs bg-slate-50">
                  <div className="flex items-start gap-2">
                    {rpcTestResult.http.ok ? (
                      <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0 mt-0.5" aria-hidden="true" />
                    ) : (
                      <XCircle className="w-4 h-4 text-red-600 shrink-0 mt-0.5" aria-hidden="true" />
                    )}
                    <div className="min-w-0 space-y-1">
                      <p className="font-semibold text-slate-900">
                        HTTPS ({sourceLabel(rpcTestResult.http.source)}):{' '}
                        {healthLabel(rpcTestResult.http.healthStatus)}
                      </p>
                      <p className="font-mono tabular-nums text-slate-700">
                        eth_chainId: {rpcTestResult.http.chainId ?? 'failed'} · eth_blockNumber:{' '}
                        {rpcTestResult.http.blockNumber !== null
                          ? `#${rpcTestResult.http.blockNumber.toLocaleString('en-US')}`
                          : '—'}{' '}
                        · {rpcTestResult.http.latencyMs} ms
                      </p>
                      <p className="font-mono tabular-nums text-slate-700">
                        Uniswap 0.05% pool:{' '}
                        {rpcTestResult.http.poolCheck?.ok
                          ? `Verified ($${rpcTestResult.http.poolCheck.spotPriceUsdc?.toFixed(2) ?? '—'})`
                          : rpcTestResult.http.poolCheck?.error ?? 'unavailable'}
                      </p>
                      {!rpcTestResult.http.ok && (
                        <p className="text-red-700">{rpcTestResult.http.error}</p>
                      )}
                      {rpcTestResult.http.secretDiagnostics && (
                        <div className="pt-1.5 mt-1 border-t border-slate-200 text-[11px] text-slate-600 space-y-0.5">
                          <p>
                            Secret host:{' '}
                            <span className="font-mono text-slate-800">
                              {rpcTestResult.http.secretDiagnostics.hostname ?? 'invalid'}
                            </span>{' '}
                            · path /v2:{' '}
                            {rpcTestResult.http.secretDiagnostics.hasV2Path ? 'yes' : 'no'}
                          </p>
                          {rpcTestResult.http.secretDiagnostics.keyFormatIssue && (
                            <p className="text-amber-800 font-medium">
                              {rpcTestResult.http.secretDiagnostics.keyFormatIssue}
                            </p>
                          )}
                          {rpcTestResult.http.secretDiagnostics.hadSurroundingQuotes && (
                            <p className="text-amber-800">Quotes detected around secret value.</p>
                          )}
                          {rpcTestResult.http.secretDiagnostics.hasLeadingOrTrailingSpace && (
                            <p className="text-amber-800">Leading/trailing whitespace detected.</p>
                          )}
                        </div>
                      )}
                    </div>
                  </div>

                  {rpcTestResult.ws && (
                    <div className="flex items-start gap-2 pt-2 border-t border-slate-200">
                      {rpcTestResult.ws.ok ? (
                        <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0 mt-0.5" aria-hidden="true" />
                      ) : (
                        <XCircle className="w-4 h-4 text-red-600 shrink-0 mt-0.5" aria-hidden="true" />
                      )}
                      <div className="min-w-0">
                        <p className="font-semibold text-slate-900">
                          WebSocket: {healthLabel(rpcTestResult.ws.healthStatus)}
                        </p>
                        {rpcTestResult.ws.ok ? (
                          <p className="font-mono tabular-nums text-slate-700 mt-0.5">
                            Chain {rpcTestResult.ws.chainId} · Block #
                            {rpcTestResult.ws.blockNumber?.toLocaleString('en-US')} ·{' '}
                            {rpcTestResult.ws.latencyMs} ms
                          </p>
                        ) : (
                          <p className="text-red-700 mt-0.5">{rpcTestResult.ws.error}</p>
                        )}
                      </div>
                    </div>
                  )}
                </div>
              )}
            </div>
          </div>

          <hr className="border-slate-100" />

          <div className="space-y-4">
            <h3 className="text-xs font-semibold text-slate-700">Routes</h3>

            <div>
              <label htmlFor="setting-sizes" className="block text-xs font-medium text-slate-700 mb-1.5">
                Trade Sizes (WETH, comma-separated)
              </label>
              <input
                id="setting-sizes"
                type="text"
                value={settings.tradeSizesText}
                onChange={(e) => update('tradeSizesText', e.target.value)}
                placeholder="0.5, 1, 2, 5"
                className="w-full px-3 py-2 text-xs font-mono tabular-nums bg-slate-50 border border-slate-200 rounded-md text-slate-900 focus:bg-white focus:outline-none focus:ring-2 focus:ring-blue-600"
              />
            </div>

            <div>
              <label htmlFor="setting-fees" className="block text-xs font-medium text-slate-700 mb-1.5">
                Uniswap V3 Fee Tiers (bps x 100, comma-separated)
              </label>
              <input
                id="setting-fees"
                type="text"
                value={settings.feeTiersText}
                onChange={(e) => update('feeTiersText', e.target.value)}
                placeholder="500, 3000"
                className="w-full px-3 py-2 text-xs font-mono tabular-nums bg-slate-50 border border-slate-200 rounded-md text-slate-900 focus:bg-white focus:outline-none focus:ring-2 focus:ring-blue-600"
              />
              <p className="text-[11px] text-slate-500 mt-1">
                Common tiers: 100 (0.01%), 500 (0.05%), 3000 (0.30%), 10000 (1.00%).
              </p>
            </div>
          </div>

          <hr className="border-slate-100" />

          <div className="space-y-4">
            <h3 className="text-xs font-semibold text-slate-700">Cost and Profit Buffers</h3>

            <div className="grid grid-cols-2 gap-3">
              <div>
                <label htmlFor="setting-gas" className="block text-xs font-medium text-slate-700 mb-1.5">
                  Gas Units
                </label>
                <input
                  id="setting-gas"
                  type="number"
                  min={100000}
                  step={50000}
                  value={settings.gasUnits}
                  onChange={(e) => update('gasUnits', Math.max(0, Number(e.target.value) || 0))}
                  className="w-full px-3 py-2 text-xs font-mono tabular-nums bg-slate-50 border border-slate-200 rounded-md text-slate-900 focus:bg-white focus:outline-none focus:ring-2 focus:ring-blue-600"
                />
              </div>
              <div>
                <label htmlFor="setting-flash-fee" className="block text-xs font-medium text-slate-700 mb-1.5">
                  Flash-loan Fee (%)
                </label>
                <input
                  id="setting-flash-fee"
                  type="number"
                  min={0}
                  step={0.01}
                  value={settings.flashLoanFeePct}
                  onChange={(e) =>
                    update('flashLoanFeePct', Math.max(0, Number(e.target.value) || 0))
                  }
                  className="w-full px-3 py-2 text-xs font-mono tabular-nums bg-slate-50 border border-slate-200 rounded-md text-slate-900 focus:bg-white focus:outline-none focus:ring-2 focus:ring-blue-600"
                />
              </div>
              <div>
                <label htmlFor="setting-slippage" className="block text-xs font-medium text-slate-700 mb-1.5">
                  Slippage Buffer (%)
                </label>
                <input
                  id="setting-slippage"
                  type="number"
                  min={0}
                  step={0.01}
                  value={settings.slippageBufferPct}
                  onChange={(e) =>
                    update('slippageBufferPct', Math.max(0, Number(e.target.value) || 0))
                  }
                  className="w-full px-3 py-2 text-xs font-mono tabular-nums bg-slate-50 border border-slate-200 rounded-md text-slate-900 focus:bg-white focus:outline-none focus:ring-2 focus:ring-blue-600"
                />
              </div>
              <div>
                <label htmlFor="setting-uncertainty" className="block text-xs font-medium text-slate-700 mb-1.5">
                  Uncertainty Buffer (WETH)
                </label>
                <input
                  id="setting-uncertainty"
                  type="number"
                  min={0}
                  step={0.0005}
                  value={settings.uncertaintyBufferWeth}
                  onChange={(e) =>
                    update('uncertaintyBufferWeth', Math.max(0, Number(e.target.value) || 0))
                  }
                  className="w-full px-3 py-2 text-xs font-mono tabular-nums bg-slate-50 border border-slate-200 rounded-md text-slate-900 focus:bg-white focus:outline-none focus:ring-2 focus:ring-blue-600"
                />
              </div>
            </div>

            <div>
              <label htmlFor="setting-min-net" className="block text-xs font-medium text-slate-700 mb-1.5">
                Minimum Net Profit (WETH)
              </label>
              <input
                id="setting-min-net"
                type="number"
                min={0}
                step={0.0005}
                value={settings.minNetProfitWeth}
                onChange={(e) =>
                  update('minNetProfitWeth', Math.max(0, Number(e.target.value) || 0))
                }
                className="w-full px-3 py-2 text-xs font-mono tabular-nums bg-slate-50 border border-slate-200 rounded-md text-slate-900 focus:bg-white focus:outline-none focus:ring-2 focus:ring-blue-600"
              />
              <p className="text-[11px] text-slate-500 mt-1">
                Route marks OPPORTUNITY only if Net &gt;{' '}
                <span className="font-mono tabular-nums text-slate-700">
                  {(settings.minNetProfitWeth + settings.uncertaintyBufferWeth).toFixed(4)} WETH
                </span>{' '}
                (minimum + uncertainty buffer).
              </p>
            </div>
          </div>

          <div className="bg-slate-50 border border-slate-200 rounded-md p-3 text-xs text-slate-600">
            This app never asks for, accepts, or stores private keys or seed phrases. Settings apply
            strictly to read-only RPC quotes and in-memory paper simulation.
          </div>
        </div>

        <div className="px-6 py-4 border-t border-slate-200 flex items-center justify-between gap-3">
          <button
            type="button"
            onClick={() => onChange(DEFAULT_SETTINGS)}
            className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-700 hover:text-slate-900 hover:bg-slate-100 rounded-md transition-colors whitespace-nowrap"
          >
            <RotateCcw className="w-3.5 h-3.5" aria-hidden="true" />
            Reset defaults
          </button>
          <button
            type="button"
            onClick={onClose}
            className="px-4 py-2 text-xs font-medium text-white bg-slate-900 hover:bg-slate-800 rounded-md transition-colors whitespace-nowrap"
          >
            Done
          </button>
        </div>
      </div>
    </div>
  );
}
