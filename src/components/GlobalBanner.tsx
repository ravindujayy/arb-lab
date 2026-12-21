import { Lock } from 'lucide-react';

export function GlobalBanner() {
  return (
    <div
      role="status"
      className="bg-[#0b1222] border-b border-slate-800/80 text-slate-400"
    >
      <div className="max-w-[1440px] mx-auto px-4 sm:px-6 lg:px-8 py-1.5 flex items-center justify-between gap-3 text-[11px]">
        <span className="inline-flex items-center gap-1.5 truncate">
          <Lock className="w-3 h-3 text-[#afddff] shrink-0" aria-hidden="true" />
          <span>
            Paper &amp; Shadow simulation mode only · Live trading permanently locked · Not financial advice
          </span>
        </span>
        <span className="hidden sm:inline text-slate-500 whitespace-nowrap">
          Arbitrum One · WETH / USDC
        </span>
      </div>
    </div>
  );
}
