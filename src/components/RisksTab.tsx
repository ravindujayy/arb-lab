import { CheckSquare, Square } from 'lucide-react';
import { RISK_ITEMS } from '../constants';

interface RisksTabProps {
  checks: Record<string, boolean>;
  onToggle: (id: string) => void;
  onReset: () => void;
}

export function RisksTab({ checks, onToggle, onReset }: RisksTabProps) {
  const checkedCount = RISK_ITEMS.filter((item) => Boolean(checks[item.id])).length;
  const allChecked = checkedCount === RISK_ITEMS.length;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-xs text-slate-400">
          Review each risk item below. Live trading stays locked regardless of checklist status.
        </p>
        <div className="flex items-center gap-3 shrink-0">
          <span className="text-xs font-mono tabular-nums font-semibold text-slate-200">
            {checkedCount} / {RISK_ITEMS.length} acknowledged
          </span>
          {checkedCount > 0 && (
            <button
              type="button"
              onClick={onReset}
              className="px-2.5 py-1.5 text-[11px] font-medium text-slate-300 bg-[#141f35] border border-slate-700 hover:bg-[#1a2844] rounded-md transition-colors"
            >
              Clear
            </button>
          )}
        </div>
      </div>

      <div className="bg-[#0b1222] border border-slate-800/80 rounded-xl divide-y divide-slate-800/70">
        {RISK_ITEMS.map((item, idx) => {
          const checked = Boolean(checks[item.id]);
          return (
            <label
              key={item.id}
              className="flex items-start gap-3.5 p-4 cursor-pointer hover:bg-[#141f35]/60 transition-colors"
            >
              <input
                type="checkbox"
                checked={checked}
                onChange={() => onToggle(item.id)}
                className="sr-only"
              />
              <span className="mt-0.5 shrink-0">
                {checked ? (
                  <CheckSquare className="w-4 h-4 text-[#afddff]" aria-hidden="true" />
                ) : (
                  <Square className="w-4 h-4 text-slate-600" aria-hidden="true" />
                )}
              </span>
              <div className="min-w-0">
                <p className="text-xs font-semibold text-slate-100">
                  {idx + 1}. {item.title}
                </p>
                <p className="text-[11px] text-slate-400 leading-relaxed mt-1">{item.detail}</p>
              </div>
            </label>
          );
        })}
      </div>

      <div
        className={`rounded-lg border px-4 py-2.5 text-xs ${
          allChecked
            ? 'bg-emerald-500/10 border-emerald-500/25 text-emerald-200'
            : 'bg-[#0b1222] border-slate-800/80 text-slate-400'
        }`}
      >
        {allChecked
          ? 'All risk items acknowledged. Live mode remains permanently locked in this build.'
          : `${RISK_ITEMS.length - checkedCount} remaining item${RISK_ITEMS.length - checkedCount === 1 ? '' : 's'} unchecked.`}
      </div>
    </div>
  );
}
