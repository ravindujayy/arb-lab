import { useState, type ReactNode } from 'react';
import { BarChart3, FlaskConical, Radar } from 'lucide-react';

type ArbSubTab = 'scanner' | 'shadow' | 'analytics';

interface ArbitrageTabProps {
  scannerView: ReactNode;
  shadowView: ReactNode;
  analyticsView: ReactNode;
  initialSubTab?: ArbSubTab;
}

export function ArbitrageTab({
  scannerView,
  shadowView,
  analyticsView,
  initialSubTab = 'scanner',
}: ArbitrageTabProps) {
  const [subTab, setSubTab] = useState<ArbSubTab>(initialSubTab);

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-800/80 pb-3">
        <div className="flex items-center gap-1 bg-[#0f1729] border border-slate-800/80 rounded-xl p-1">
          {[
            { id: 'scanner' as ArbSubTab, label: 'Live Scanner & Pools', icon: Radar },
            { id: 'shadow' as ArbSubTab, label: 'Shadow Execution', icon: FlaskConical },
            { id: 'analytics' as ArbSubTab, label: 'Arbitrage Analytics', icon: BarChart3 },
          ].map((item) => {
            const Icon = item.icon;
            const active = subTab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => setSubTab(item.id)}
                className={`inline-flex items-center gap-1.5 px-3 py-2 rounded-lg text-xs font-medium transition-colors ${
                  active
                    ? 'bg-[#182540] text-[#afddff]'
                    : 'text-slate-400 hover:text-slate-100 hover:bg-[#141f35]/60'
                }`}
              >
                <Icon className="w-3.5 h-3.5" />
                {item.label}
              </button>
            );
          })}
        </div>
        <p className="text-xs text-slate-500">
          Engine B · Arbitrum One (42161) · Independent Flash-Loan & Multi-DEX Engine
        </p>
      </div>

      {subTab === 'scanner' && scannerView}
      {subTab === 'shadow' && shadowView}
      {subTab === 'analytics' && analyticsView}
    </div>
  );
}
