import { useEffect, useState } from 'react';
import type { ScalpCostAttributionReport, ScalpInterval } from '../scalpTypes';
import { fetchScalpCostAttribution } from '../services/adaptiveClient';
import { Panel } from './ui';

interface Props {
  interval: ScalpInterval;
}

function pct(value: number): string {
  return `${value.toFixed(4)}%`;
}

export function ScalpCostAttributionPanel({ interval }: Props) {
  const [side, setSide] = useState<'LONG' | 'SHORT'>('LONG');
  const [report, setReport] = useState<ScalpCostAttributionReport | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError(null);
    fetchScalpCostAttribution({ interval, side, winProb: 0.5 })
      .then((result) => {
        if (active) setReport(result.report);
      })
      .catch((err) => {
        if (active) setError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [interval, side]);

  const baseline = report?.scenarios.find((scenario) => scenario.multiplier === 1);

  return (
    <Panel className="p-5 space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h4 className="text-sm font-semibold text-slate-100">Configured Execution Cost Estimate</h4>
          <p className="text-[11px] text-slate-400">
            Read-only estimate from configured fees and execution assumptions; not a replay of actual maker fills.
          </p>
        </div>
        <div className="flex items-center gap-2 text-xs">
          <label htmlFor="scalp-cost-side" className="text-slate-400">Side</label>
          <select
            id="scalp-cost-side"
            value={side}
            onChange={(event) => setSide(event.target.value as 'LONG' | 'SHORT')}
            className="bg-[#0a1020] border border-slate-700/80 rounded-lg px-2.5 py-1.5 text-slate-200"
          >
            <option value="LONG">LONG</option>
            <option value="SHORT">SHORT</option>
          </select>
        </div>
      </div>

      {loading ? (
        <p className="text-xs text-slate-400">Calculating configured execution costs…</p>
      ) : error ? (
        <p className="text-xs text-rose-300">{error}</p>
      ) : report ? (
        <>
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
            <div className="rounded-lg bg-[#0a1020] border border-slate-800 p-3">
              <span className="block text-[10px] text-slate-500">1× Expected Round Trip</span>
              <strong className="font-mono text-lg text-amber-300">{pct(baseline?.totalExpectedCostPct ?? 0)}</strong>
            </div>
            <div className="rounded-lg bg-[#0a1020] border border-slate-800 p-3">
              <span className="block text-[10px] text-slate-500">Maker TP Exit Cost</span>
              <strong className="font-mono text-lg text-slate-200">{pct(baseline?.makerTpCostPct ?? 0)}</strong>
            </div>
            <div className="rounded-lg bg-[#0a1020] border border-slate-800 p-3">
              <span className="block text-[10px] text-slate-500">Emergency Taker Exit</span>
              <strong className="font-mono text-lg text-slate-200">{pct(baseline?.emergencyTakerCostPct ?? 0)}</strong>
            </div>
            <div className="rounded-lg bg-[#0a1020] border border-slate-800 p-3">
              <span className="block text-[10px] text-slate-500">Win Probability Assumption</span>
              <strong className="font-mono text-lg text-slate-200">{(report.winProbabilityUsed * 100).toFixed(0)}%</strong>
            </div>
          </div>

          <div className="overflow-x-auto rounded-lg border border-slate-800">
            <table className="w-full min-w-[620px] text-[11px]">
              <thead className="bg-[#0a1020] text-slate-400">
                <tr>
                  <th className="px-3 py-2 text-left font-medium">Cost component (% notional)</th>
                  {report.scenarios.map((scenario) => (
                    <th key={scenario.multiplier} className="px-3 py-2 text-right font-medium">{scenario.multiplier}×</th>
                  ))}
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/70">
                {report.scenarios[0]?.components.map((component, index) => (
                  <tr key={component.key}>
                    <td className="px-3 py-2 text-slate-300">{component.label}</td>
                    {report.scenarios.map((scenario) => (
                      <td key={scenario.multiplier} className="px-3 py-2 text-right font-mono text-slate-200">
                        {pct(scenario.components[index]?.pctOfNotional ?? 0)}
                      </td>
                    ))}
                  </tr>
                ))}
                <tr className="bg-[#0a1020] font-semibold">
                  <td className="px-3 py-2 text-slate-100">Expected total</td>
                  {report.scenarios.map((scenario) => (
                    <td key={scenario.multiplier} className="px-3 py-2 text-right font-mono text-amber-300">
                      {pct(scenario.totalExpectedCostPct)}
                    </td>
                  ))}
                </tr>
              </tbody>
            </table>
          </div>

          <div className="space-y-1">
            <p className="text-[10px] text-slate-400">
              Funding method: {report.fundingMethod === 'none_spot' ? 'Excluded (spot)' : 'Configured 8-hour rate estimate'}.
              The 50% win probability is a transparent baseline, not a measured win rate.
            </p>
            {report.assumptions.map((assumption) => (
              <p key={assumption} className="text-[10px] leading-relaxed text-slate-500">• {assumption}</p>
            ))}
          </div>
        </>
      ) : null}
    </Panel>
  );
}
