import { useState } from 'react';
import { Check, ChevronDown, ChevronUp, Copy, ExternalLink } from 'lucide-react';
import { ADDRESS_LIST } from '../constants';
import { shortenAddress } from '../utils/format';

export function AddressesBar() {
  const [expanded, setExpanded] = useState(false);
  const [copiedAddr, setCopiedAddr] = useState<string | null>(null);

  const handleCopy = async (address: string) => {
    try {
      await navigator.clipboard.writeText(address);
      setCopiedAddr(address);
      window.setTimeout(() => setCopiedAddr((cur) => (cur === address ? null : cur)), 1500);
    } catch {
      // Clipboard may be restricted in some sandboxed frames
    }
  };

  return (
    <section
      aria-label="Arbitrum One verified reference addresses"
      className="bg-white border-b border-slate-200"
    >
      <div className="max-w-[1440px] mx-auto px-4 sm:px-6 lg:px-8 py-2.5">
        <div className="flex items-center justify-between gap-4">
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-slate-600 min-w-0">
            <span className="font-semibold text-slate-900 whitespace-nowrap">
              Arbitrum One Contracts
            </span>
            <span aria-hidden="true" className="hidden sm:inline text-slate-300">
              ·
            </span>
            <span className="hidden lg:inline font-mono tabular-nums text-slate-500 truncate">
              WETH {shortenAddress(ADDRESS_LIST[0].address)} · USDC {shortenAddress(ADDRESS_LIST[1].address)} · QuoterV2 {shortenAddress(ADDRESS_LIST[2].address)} · SwapRouter02 {shortenAddress(ADDRESS_LIST[3].address)} · Vault {shortenAddress(ADDRESS_LIST[4].address)} · Multicall3 {shortenAddress(ADDRESS_LIST[5].address)}
            </span>
            <span className="lg:hidden text-slate-500">
              6 reference addresses · Verify in official docs
            </span>
          </div>

          <button
            type="button"
            onClick={() => setExpanded((prev) => !prev)}
            className="inline-flex items-center gap-1.5 text-xs font-medium text-blue-700 hover:text-blue-900 transition-colors whitespace-nowrap shrink-0 py-1 px-2 rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600"
          >
            <span>{expanded ? 'Hide addresses' : 'Verify addresses'}</span>
            {expanded ? (
              <ChevronUp className="w-3.5 h-3.5" aria-hidden="true" />
            ) : (
              <ChevronDown className="w-3.5 h-3.5" aria-hidden="true" />
            )}
          </button>
        </div>

        {expanded && (
          <div className="mt-3 pt-3 border-t border-slate-100 grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-x-6 gap-y-2.5">
            {ADDRESS_LIST.map((item) => {
              const isCopied = copiedAddr === item.address;
              return (
                <div
                  key={item.address}
                  className="flex items-center justify-between gap-3 py-1.5 border-b border-slate-100 last:border-b-0 md:border-b"
                >
                  <div className="min-w-0">
                    <div className="flex items-center gap-2 text-xs">
                      <span className="font-semibold text-slate-900">{item.label}</span>
                      <span aria-hidden="true" className="text-slate-300">·</span>
                      <span className="text-slate-500">{item.note}</span>
                    </div>
                    <p className="font-mono tabular-nums text-[11px] text-slate-700 truncate mt-0.5 select-all">
                      {item.address}
                    </p>
                  </div>
                  <div className="flex items-center gap-1 shrink-0">
                    <button
                      type="button"
                      onClick={() => handleCopy(item.address)}
                      className="p-2 rounded text-slate-500 hover:text-slate-900 hover:bg-slate-100 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600"
                      title={`Copy ${item.label} address`}
                      aria-label={`Copy ${item.label} address`}
                    >
                      {isCopied ? (
                        <Check className="w-3.5 h-3.5 text-emerald-700" />
                      ) : (
                        <Copy className="w-3.5 h-3.5" />
                      )}
                    </button>
                    <a
                      href={`https://arbiscan.io/address/${item.address}`}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="p-2 rounded text-slate-500 hover:text-blue-700 hover:bg-slate-100 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600"
                      title={`Open ${item.label} on Arbiscan`}
                      aria-label={`Open ${item.label} on Arbiscan`}
                    >
                      <ExternalLink className="w-3.5 h-3.5" />
                    </a>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </section>
  );
}
