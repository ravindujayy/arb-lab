import { ReactNode, useState } from 'react';
import { ChevronDown, ChevronRight, HelpCircle } from 'lucide-react';

export function Panel({
  children,
  className = '',
}: {
  children: ReactNode;
  className?: string;
}) {
  return (
    <div
      className={`bg-[#0f1729] border border-slate-800/80 rounded-xl ${className}`}
    >
      {children}
    </div>
  );
}

export function KpiCard({
  label,
  value,
  meta,
  tone = 'neutral',
  tooltip,
}: {
  label: string;
  value: string;
  meta?: string;
  tone?: 'neutral' | 'positive' | 'negative' | 'warning' | 'info';
  tooltip?: string;
}) {
  const toneClass =
    tone === 'positive'
      ? 'text-emerald-400'
      : tone === 'negative'
        ? 'text-rose-400'
        : tone === 'warning'
          ? 'text-amber-300'
          : tone === 'info'
            ? 'text-blue-300'
            : 'text-slate-100';

  return (
    <div className="bg-[#0f1729] border border-slate-800/80 rounded-xl p-5 flex flex-col justify-between min-h-[108px]">
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-medium text-slate-400">{label}</span>
        {tooltip && <InfoTip text={tooltip} />}
      </div>
      <div className="mt-2.5">
        <p className={`text-2xl font-semibold font-mono tabular-nums tracking-tight ${toneClass}`}>
          {value}
        </p>
        {meta && <p className="text-[11px] text-slate-500 mt-1">{meta}</p>}
      </div>
    </div>
  );
}

export function StatusBadge({
  label,
  tone = 'neutral',
}: {
  label: string;
  tone?: 'positive' | 'negative' | 'warning' | 'info' | 'neutral';
}) {
  const cls =
    tone === 'positive'
      ? 'bg-emerald-500/12 text-emerald-300 border-emerald-500/25'
      : tone === 'negative'
        ? 'bg-rose-500/12 text-rose-300 border-rose-500/25'
        : tone === 'warning'
          ? 'bg-amber-500/12 text-amber-300 border-amber-500/25'
          : tone === 'info'
            ? 'bg-blue-500/12 text-blue-300 border-blue-500/25'
            : 'bg-slate-800/70 text-slate-300 border-slate-700/80';

  return (
    <span
      className={`inline-flex items-center px-2 py-0.5 rounded border text-[11px] font-semibold tracking-wide whitespace-nowrap shrink-0 ${cls}`}
    >
      {label}
    </span>
  );
}

export function InfoTip({ text }: { text: string }) {
  return (
    <span className="relative group inline-flex items-center cursor-help shrink-0" tabIndex={0}>
      <HelpCircle className="w-3.5 h-3.5 text-slate-500 group-hover:text-blue-300 transition-colors" aria-hidden="true" />
      <span
        role="tooltip"
        className="pointer-events-none opacity-0 group-hover:opacity-100 group-focus:opacity-100 transition-opacity duration-150 absolute right-0 bottom-full mb-2 w-60 z-40 rounded-lg bg-[#18233c] border border-slate-700 p-2.5 text-[11px] leading-relaxed text-slate-200 shadow-xl"
      >
        {text}
      </span>
    </span>
  );
}

export function Collapsible({
  title,
  subtitle,
  defaultOpen = false,
  badge,
  children,
}: {
  title: string;
  subtitle?: string;
  defaultOpen?: boolean;
  badge?: ReactNode;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <Panel className="overflow-hidden">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        className="w-full px-5 py-4 flex items-center justify-between gap-4 text-left hover:bg-[#141f35] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-blue-500"
        aria-expanded={open}
      >
        <div className="min-w-0">
          <div className="flex items-center gap-2.5 flex-wrap">
            <h3 className="text-sm font-semibold text-slate-100">{title}</h3>
            {badge}
          </div>
          {subtitle && <p className="text-xs text-slate-400 mt-0.5">{subtitle}</p>}
        </div>
        <span className="text-slate-400 shrink-0">
          {open ? (
            <ChevronDown className="w-4 h-4" aria-hidden="true" />
          ) : (
            <ChevronRight className="w-4 h-4" aria-hidden="true" />
          )}
        </span>
      </button>
      {open && <div className="border-t border-slate-800/80">{children}</div>}
    </Panel>
  );
}

export function PageHeader({
  title,
  subtitle,
  actions,
}: {
  title: string;
  subtitle: string;
  actions?: ReactNode;
}) {
  return (
    <div className="flex flex-col md:flex-row md:items-end md:justify-between gap-4">
      <div className="space-y-1">
        <h1 className="text-xl font-semibold tracking-tight text-slate-100">{title}</h1>
        <p className="text-sm text-slate-400 max-w-2xl">{subtitle}</p>
      </div>
      {actions && <div className="flex flex-wrap items-center gap-2 shrink-0">{actions}</div>}
    </div>
  );
}

export function plainFailureLabel(category: string): string {
  switch (category) {
    case 'NONE':
      return 'None';
    case 'FLASH_LOAN_FAILURE':
      return 'Flash loan unavailable';
    case 'SWAP_FAILURE':
      return 'Swap failed on exchange';
    case 'INSUFFICIENT_LIQUIDITY':
      return 'Not enough pool liquidity';
    case 'SLIPPAGE_FAILURE':
      return 'Price moved beyond slippage limit';
    case 'INSUFFICIENT_REPAYMENT':
      return 'Returned less than borrowed amount';
    case 'BELOW_MIN_PROFIT':
      return 'Below minimum profit target';
    case 'STALE_BLOCK':
      return 'Market data block was too old';
    case 'RPC_TIMEOUT':
      return 'Network connection timed out';
    case 'GAS_ESTIMATION_FAILURE':
      return 'Could not estimate transaction fee';
    case 'UNSUPPORTED_DEX':
      return 'Exchange not supported for simulation';
    case 'TRANSACTION_REVERT':
      return 'Simulation reverted safely';
    default:
      return category;
  }
}

export function fmtUsdSigned(val: number | null | undefined, digits = 4): string {
  if (val === null || val === undefined || !Number.isFinite(val)) return '—';
  const sign = val > 0 ? '+' : val < 0 ? '−' : '';
  return `${sign}$${Math.abs(val).toFixed(digits)}`;
}

export function fmtUsdPlain(val: number | null | undefined, digits = 2): string {
  if (val === null || val === undefined || !Number.isFinite(val)) return '—';
  return `$${val.toFixed(digits)}`;
}

export function fmtRelativeTime(ts: number | null | undefined): string {
  if (!ts) return 'Never';
  const diffSec = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (diffSec < 5) return 'Just now';
  if (diffSec < 60) return `${diffSec}s ago`;
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  return new Date(ts).toLocaleDateString();
}
