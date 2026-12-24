import { useCallback, useEffect, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import { Panel, StatusBadge, fmtRelativeTime, fmtUsdSigned } from './ui';

interface MultiPairQuoteRow {
  pair: string;
  quoteSymbol: string;
  sizeWeth: number;
  sellPoolLabel: string;
  buyPoolLabel: string;
  sellFeePct: number;
  buyFeePct: number;
  roundTripFeePct: number;
  grossWeth: number;
  grossPct: number;
  grossUsd: number | null;
  gasCostUsd: number | null;
  flashFeeUsd: number | null;
  netBeforeBufferUsd: number | null;
  netAfterBufferUsd: number | null;
  shadowEligible: boolean;
  blockNumber: number;
  status: 'PROFITABLE (ESTIMATED)' | 'NOT PROFITABLE';
}

interface MultiPairPairSummary {
  pair: string;
  quoteSymbol: string;
  liquidPoolsCount: number;
  routesEvaluated: number;
  bestRoute: MultiPairQuoteRow | null;
  shadowEligible: boolean;
}

interface MultiPairScanResponse {
  ok: boolean;
  checkedAt: number;
  blockNumber: number;
  scanLatencyMs: number;
  gasPriceGwei: number | null;
  slippageBufferPct: number;
  pairs: MultiPairPairSummary[];
  topRoutes: MultiPairQuoteRow[];
  error?: string;
}

export function MultiPairScannerPanel() {
  const [data, setData] = useState<MultiPairScanResponse | null>(null);
  const [loading, setLoading] = useState(false);

  const load = useCallback(async (force = false) => {
    setLoading(true);
    try {
      const url = force ? '/api/scanner/multi-pair?force=1' : '/api/scanner/multi-pair';
      const res = await fetch(url);
      if (!res.ok) return;
      const json = (await res.json()) as MultiPairScanResponse;
      setData(json);
    } catch {
      // keep previous snapshot
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load(false);
    const id = window.setInterval(() => {
      void load(false);
    }, 10_000);
    return () => window.clearInterval(id);
  }, [load]);

  return (
    <Panel className="overflow-hidden">
      <div className="px-5 py-4 border-b border-slate-800/80 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-sm font-semibold text-slate-100">
            Multi-Pair Arbitrage Comparison
          </h2>
          <p className="text-xs text-slate-400 mt-0.5">
            Live Arbitrum One quotes across lower-fee pairs (WETH/wstETH, WETH/WBTC, WETH/USDT,
            WETH/USDC) on Uniswap V3, PancakeSwap V3, SushiSwap V3, and Camelot V3.
          </p>
        </div>
        <div className="flex items-center gap-2.5 text-xs">
          {data?.checkedAt ? (
            <span className="font-mono tabular-nums text-slate-500">
              {fmtRelativeTime(data.checkedAt)}
              {data.blockNumber > 0 ? ` · #${data.blockNumber.toLocaleString('en-US')}` : ''}
            </span>
          ) : null}
          <button
            type="button"
            disabled={loading}
            onClick={() => void load(true)}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-200 bg-[#141f35] border border-slate-700 hover:bg-[#1a2844] disabled:opacity-50 rounded-lg transition-colors"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} aria-hidden="true" />
            Refresh
          </button>
        </div>
      </div>

      {data?.error && (
        <div className="px-5 py-3 bg-rose-500/10 border-b border-rose-500/20 text-xs text-rose-200">
          {data.error}
        </div>
      )}

      {!data || data.pairs.length === 0 ? (
        <div className="p-8 text-center text-xs text-slate-400">
          {loading ? 'Scanning Arbitrum One multi-pair pools…' : 'No multi-pair quote snapshot yet.'}
        </div>
      ) : (
        <div className="overflow-x-auto thin-scrollbar">
          <table className="w-full text-xs">
            <thead>
              <tr className="border-b border-slate-800/80 text-slate-400 text-[11px] bg-[#0b1222]">
                <th className="py-3 px-4 text-left font-medium whitespace-nowrap">Pair</th>
                <th className="py-3 px-3 text-left font-medium whitespace-nowrap">Best Route</th>
                <th className="py-3 px-3 text-right font-medium whitespace-nowrap">Pools</th>
                <th className="py-3 px-3 text-right font-medium whitespace-nowrap">Swap Fees</th>
                <th className="py-3 px-3 text-right font-medium whitespace-nowrap">Gross</th>
                <th className="py-3 px-3 text-right font-medium whitespace-nowrap">Net (Gas Only)</th>
                <th className="py-3 px-3 text-right font-medium whitespace-nowrap">
                  Net ({data.slippageBufferPct}% Buffer)
                </th>
                <th className="py-3 px-4 text-left font-medium whitespace-nowrap">Status</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/60">
              {data.pairs.map((p) => {
                const r = p.bestRoute;
                return (
                  <tr key={p.pair} className="hover:bg-[#141f35]/70 transition-colors">
                    <td className="py-3 px-4 whitespace-nowrap font-semibold text-slate-100">
                      {p.pair}
                      {!p.shadowEligible && (
                        <span className="ml-2 text-[10px] font-normal text-slate-500">
                          Quote only
                        </span>
                      )}
                    </td>
                    <td className="py-3 px-3 whitespace-nowrap text-slate-300">
                      {r ? `Buy ${r.buyPoolLabel} → Sell ${r.sellPoolLabel} (${r.sizeWeth} WETH)` : '—'}
                    </td>
                    <td className="py-3 px-3 text-right font-mono tabular-nums text-slate-400 whitespace-nowrap">
                      {p.liquidPoolsCount}
                    </td>
                    <td className="py-3 px-3 text-right font-mono tabular-nums text-slate-300 whitespace-nowrap">
                      {r ? `${r.roundTripFeePct.toFixed(3)}%` : '—'}
                    </td>
                    <td
                      className={`py-3 px-3 text-right font-mono tabular-nums whitespace-nowrap ${
                        !r
                          ? 'text-slate-500'
                          : r.grossPct > 0
                            ? 'text-emerald-400'
                            : 'text-rose-400'
                      }`}
                    >
                      {r ? `${r.grossPct > 0 ? '+' : ''}${r.grossPct.toFixed(4)}%` : '—'}
                    </td>
                    <td
                      className={`py-3 px-3 text-right font-mono tabular-nums font-semibold whitespace-nowrap ${
                        !r || r.netBeforeBufferUsd === null
                          ? 'text-slate-500'
                          : r.netBeforeBufferUsd > 0
                            ? 'text-emerald-400'
                            : 'text-rose-400'
                      }`}
                    >
                      {r ? fmtUsdSigned(r.netBeforeBufferUsd, 4) : '—'}
                    </td>
                    <td
                      className={`py-3 px-3 text-right font-mono tabular-nums whitespace-nowrap ${
                        !r || r.netAfterBufferUsd === null
                          ? 'text-slate-500'
                          : r.netAfterBufferUsd > 0
                            ? 'text-emerald-400'
                            : 'text-slate-400'
                      }`}
                    >
                      {r ? fmtUsdSigned(r.netAfterBufferUsd, 4) : '—'}
                    </td>
                    <td className="py-3 px-4 whitespace-nowrap">
                      <StatusBadge
                        label={
                          r?.status === 'PROFITABLE (ESTIMATED)'
                            ? 'EST. PROFITABLE'
                            : r && (r.netBeforeBufferUsd ?? -1) > 0
                              ? 'POSITIVE BEFORE BUFFER'
                              : 'NOT PROFITABLE'
                        }
                        tone={
                          r?.status === 'PROFITABLE (ESTIMATED)'
                            ? 'positive'
                            : r && (r.netBeforeBufferUsd ?? -1) > 0
                              ? 'warning'
                              : 'neutral'
                        }
                      />
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </Panel>
  );
}
