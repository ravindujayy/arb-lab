import { useMemo, useState } from 'react';
import { CheckCircle2, ExternalLink, Info, ShieldAlert } from 'lucide-react';
import { MIN_LIQUIDITY_USDC, MIN_LIQUIDITY_WETH } from '../services/multiDexScanner';
import type { BlockConsistencyInfo, VerifiedDexPool } from '../types';
import {
  formatCompactLiquidity,
  formatTime,
  formatUsdc,
  shortenAddress,
} from '../utils/format';

interface MarketDiscoveryPanelProps {
  discoveredPools: VerifiedDexPool[];
  blockConsistency: BlockConsistencyInfo | null;
}

type PoolFilter = 'all' | 'included' | 'excluded';

function quoteStatusLabel(pool: VerifiedDexPool): string {
  switch (pool.quoteStatus) {
    case 'verified':
      return '2-way OK';
    case 'partial':
      return '1-way only';
    case 'no-quoter':
      return 'No quoter';
    default:
      return 'Failed';
  }
}

function quoteStatusClass(status: VerifiedDexPool['quoteStatus']): string {
  switch (status) {
    case 'verified':
      return 'text-emerald-400 font-semibold';
    case 'partial':
      return 'text-amber-300 font-medium';
    case 'no-quoter':
      return 'text-slate-500';
    default:
      return 'text-rose-400 font-medium';
  }
}

export function MarketDiscoveryPanel({
  discoveredPools,
  blockConsistency,
}: MarketDiscoveryPanelProps) {
  const [filter, setFilter] = useState<PoolFilter>('all');

  const summary = useMemo(() => {
    const included = discoveredPools.filter((p) => p.included);
    const excluded = discoveredPools.length - included.length;
    const uniqueDexes = new Set(included.map((p) => p.dex)).size;
    const crossDexPairs =
      included.length >= 2
        ? included.reduce(
            (acc, a) =>
              acc +
              included.filter((b) => a.poolAddress !== b.poolAddress && a.dex !== b.dex).length,
            0
          )
        : 0;
    return {
      total: discoveredPools.length,
      includedCount: included.length,
      excludedCount: excluded,
      uniqueDexes,
      crossDexPairs,
    };
  }, [discoveredPools]);

  const visiblePools = useMemo(() => {
    if (filter === 'included') return discoveredPools.filter((p) => p.included);
    if (filter === 'excluded') return discoveredPools.filter((p) => !p.included);
    return discoveredPools;
  }, [discoveredPools, filter]);

  const lastChecked = discoveredPools[0]?.checkedAt ?? null;

  return (
    <div className="bg-[#0f1729] text-slate-200">
      <div className="px-5 py-3.5 border-b border-slate-800/80 flex flex-col lg:flex-row lg:items-center lg:justify-between gap-3">
        <div className="text-xs text-slate-400">
          <span className="font-mono tabular-nums text-slate-200">
            {summary.includedCount} included / {summary.total} verified
          </span>{' '}
          across {summary.uniqueDexes} active exchange{summary.uniqueDexes === 1 ? '' : 's'} · Min{' '}
          {MIN_LIQUIDITY_WETH} WETH / ${MIN_LIQUIDITY_USDC.toLocaleString('en-US')} USDC
          {lastChecked ? ` · Checked ${formatTime(lastChecked)}` : ''}
        </div>

        <div className="inline-flex items-center gap-1 p-1 bg-[#090e1a] border border-slate-800/80 rounded-lg self-start lg:self-auto shrink-0">
          {(
            [
              ['all', `All (${summary.total})`],
              ['included', `Included (${summary.includedCount})`],
              ['excluded', `Excluded (${summary.excludedCount})`],
            ] as [PoolFilter, string][]
          ).map(([key, label]) => (
            <button
              key={key}
              type="button"
              onClick={() => setFilter(key)}
              className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
                filter === key
                  ? 'bg-[#1a2844] text-[#afddff]'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      {blockConsistency && (
        <div
          className={`px-5 py-2.5 border-b text-xs flex flex-wrap items-center gap-x-3 gap-y-1 ${
            blockConsistency.consistent
              ? 'bg-emerald-500/8 border-slate-800/80 text-emerald-200'
              : 'bg-amber-500/8 border-slate-800/80 text-amber-200'
          }`}
        >
          <span className="inline-flex items-center gap-1.5 font-semibold">
            {blockConsistency.consistent ? (
              <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400 shrink-0" aria-hidden="true" />
            ) : (
              <ShieldAlert className="w-3.5 h-3.5 text-amber-400 shrink-0" aria-hidden="true" />
            )}
            Block Check:
          </span>
          <span className="font-mono tabular-nums text-slate-300">
            L2 #{blockConsistency.l2BlockNumber.toLocaleString('en-US')}
          </span>
          {blockConsistency.l2BlockLeg2 != null && (
            <span className="font-mono tabular-nums text-slate-400">
              · Difference: {blockConsistency.blockDiff ?? 0} blocks
            </span>
          )}
          <span className="inline-flex items-center gap-1 text-[11px] text-slate-400 ml-auto">
            <Info className="w-3 h-3 shrink-0" aria-hidden="true" />
            {blockConsistency.note}
          </span>
        </div>
      )}

      <div className="overflow-x-auto thin-scrollbar">
        <table className="w-full text-xs border-collapse">
          <thead>
            <tr className="bg-[#0b1222] border-b border-slate-800/80 text-slate-400 text-[11px]">
              <th className="py-2.5 px-4 text-left font-medium whitespace-nowrap">Exchange / Pool</th>
              <th className="py-2.5 px-3 text-left font-medium whitespace-nowrap">Address</th>
              <th className="py-2.5 px-3 text-left font-medium whitespace-nowrap">Fee Tier</th>
              <th className="py-2.5 px-3 text-right font-medium whitespace-nowrap">Spot (USDC)</th>
              <th className="py-2.5 px-3 text-right font-medium whitespace-nowrap">WETH Bal</th>
              <th className="py-2.5 px-3 text-right font-medium whitespace-nowrap">USDC Bal</th>
              <th className="py-2.5 px-3 text-right font-medium whitespace-nowrap">Liquidity</th>
              <th className="py-2.5 px-3 text-left font-medium whitespace-nowrap">Quotes</th>
              <th className="py-2.5 px-4 text-left font-medium whitespace-nowrap">Status</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-800/60">
            {visiblePools.length === 0 ? (
              <tr>
                <td colSpan={9} className="py-8 px-4 text-center text-slate-500">
                  {discoveredPools.length === 0
                    ? 'Waiting for first multi-DEX discovery check…'
                    : 'No pools match this filter.'}
                </td>
              </tr>
            ) : (
              visiblePools.map((pool) => (
                <tr
                  key={`${pool.dex}-${pool.poolAddress}`}
                  className="hover:bg-[#141f35]/70 transition-colors"
                >
                  <td className="py-2.5 px-4 whitespace-nowrap">
                    <div className="font-medium text-slate-200">{pool.poolLabel}</div>
                    <div className="text-[11px] text-slate-500">
                      {pool.dex} · {pool.protocolType}
                    </div>
                  </td>
                  <td className="py-2.5 px-3 font-mono whitespace-nowrap">
                    <a
                      href={`https://arbiscan.io/address/${pool.poolAddress}`}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1 text-[#afddff] hover:text-blue-200"
                    >
                      {shortenAddress(pool.poolAddress)}
                      <ExternalLink className="w-3 h-3" aria-hidden="true" />
                    </a>
                  </td>
                  <td className="py-2.5 px-3 font-mono tabular-nums text-slate-300 whitespace-nowrap">
                    {pool.feeLabel}
                  </td>
                  <td className="py-2.5 px-3 font-mono tabular-nums text-right text-slate-200 whitespace-nowrap">
                    {pool.spotPriceUsdc !== null ? `$${formatUsdc(pool.spotPriceUsdc)}` : '—'}
                  </td>
                  <td className="py-2.5 px-3 font-mono tabular-nums text-right text-slate-300 whitespace-nowrap">
                    {pool.wethBalance !== null ? pool.wethBalance.toFixed(2) : '—'}
                  </td>
                  <td className="py-2.5 px-3 font-mono tabular-nums text-right text-slate-300 whitespace-nowrap">
                    {pool.usdcBalance !== null ? `$${formatUsdc(pool.usdcBalance)}` : '—'}
                  </td>
                  <td className="py-2.5 px-3 font-mono tabular-nums text-right text-slate-400 whitespace-nowrap">
                    {formatCompactLiquidity(pool.liquidity)}
                  </td>
                  <td
                    className={`py-2.5 px-3 whitespace-nowrap ${quoteStatusClass(pool.quoteStatus)}`}
                    title={pool.quoteError ?? 'Bidirectional quotes verified on-chain'}
                  >
                    {quoteStatusLabel(pool)}
                  </td>
                  <td className="py-2.5 px-4 text-[11px] max-w-[260px]">
                    {pool.included ? (
                      <span className="font-semibold text-emerald-400">Included</span>
                    ) : (
                      <span className="text-slate-400">
                        <strong className="text-amber-300">Excluded</strong>
                        {pool.exclusionReason ? ` — ${pool.exclusionReason}` : ''}
                      </span>
                    )}
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}
