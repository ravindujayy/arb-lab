import { useState } from 'react';
import {
  CheckCircle2,
  Circle,
  Lock,
  OctagonX,
  Search,
  ShieldAlert,
  Wallet,
} from 'lucide-react';
import { ARBITRUM_CHAIN_ID, CONFIRMATION_PHRASE, RISK_ITEMS } from '../constants';
import { inspectContractReadOnly } from '../services/arbitrumScanner';
import type {
  ArbSettings,
  ContractInspectionResult,
  LiveGateThresholds,
  LiveHardLimits,
} from '../types';
import { formatWeth } from '../utils/format';
import type { PaperStats } from './PaperTab';

interface LiveTabProps {
  settings: ArbSettings;
  paperStats: PaperStats;
  riskChecks: Record<string, boolean>;
  thresholds: LiveGateThresholds;
  hardLimits: LiveHardLimits;
  killSwitchTriggered: boolean;
  onChangeThresholds: (next: LiveGateThresholds) => void;
  onChangeHardLimits: (next: LiveHardLimits) => void;
  onKillSwitch: () => void;
  onResetKillSwitch: () => void;
  onGoToRisks: () => void;
}

const inputCls =
  'w-full px-3 py-2 text-xs font-mono tabular-nums bg-[#090e1a] border border-slate-700/80 rounded-lg text-slate-100 focus:outline-none focus:border-blue-500';

export function LiveTab({
  settings,
  paperStats,
  riskChecks,
  thresholds,
  hardLimits,
  killSwitchTriggered,
  onChangeThresholds,
  onChangeHardLimits,
  onKillSwitch,
  onResetKillSwitch,
  onGoToRisks,
}: LiveTabProps) {
  const [confirmText, setConfirmText] = useState('');
  const [contractInput, setContractInput] = useState('');
  const [inspecting, setInspecting] = useState(false);
  const [inspection, setInspection] = useState<ContractInspectionResult | null>(null);

  const tickedRiskCount = RISK_ITEMS.filter((item) => Boolean(riskChecks[item.id])).length;
  const allRisksTicked = tickedRiskCount === RISK_ITEMS.length;

  const gates = [
    {
      id: 'days_trades',
      label: 'Paper history & trade count',
      currentText: `${paperStats.paperDaysElapsed.toFixed(1)} days · ${paperStats.totalTrades} trades`,
      targetText: `≥ ${thresholds.minPaperDays} days & ≥ ${thresholds.minTrades} trades`,
      passed:
        paperStats.paperDaysElapsed >= thresholds.minPaperDays &&
        paperStats.totalTrades >= thresholds.minTrades,
    },
    {
      id: 'net_positive',
      label: 'Total realised paper net > 0',
      currentText: `${formatWeth(paperStats.realisedTotalWeth, 6)} WETH`,
      targetText: '> 0 WETH',
      passed: paperStats.realisedTotalWeth > 0,
    },
    {
      id: 'win_rate',
      label: 'Win rate threshold',
      currentText:
        paperStats.winRatePct !== null ? `${paperStats.winRatePct.toFixed(1)}%` : 'No trades yet',
      targetText: `≥ ${thresholds.minWinRatePct}%`,
      passed:
        paperStats.winRatePct !== null && paperStats.winRatePct >= thresholds.minWinRatePct,
    },
    {
      id: 'drawdown',
      label: 'Simulated max drawdown cap',
      currentText:
        paperStats.totalTrades > 0 ? `${paperStats.maxDrawdownPct.toFixed(1)}%` : 'No trades yet',
      targetText: `≤ ${thresholds.maxDrawdownPct}%`,
      passed:
        paperStats.totalTrades > 0 && paperStats.maxDrawdownPct <= thresholds.maxDrawdownPct,
    },
    {
      id: 'risks',
      label: 'All risk acknowledgments checked',
      currentText: `${tickedRiskCount} / ${RISK_ITEMS.length}`,
      targetText: `${RISK_ITEMS.length} / ${RISK_ITEMS.length}`,
      passed: allRisksTicked,
    },
    {
      id: 'phrase',
      label: 'Typed confirmation phrase',
      currentText: confirmText.trim() === CONFIRMATION_PHRASE ? 'Matched' : 'Waiting',
      targetText: `"${CONFIRMATION_PHRASE}"`,
      passed: confirmText.trim() === CONFIRMATION_PHRASE,
    },
  ];

  const handleInspectContract = async () => {
    setInspecting(true);
    const result = await inspectContractReadOnly(
      settings.rpcUrl,
      contractInput,
      settings.useServerProxy
    );
    setInspection(result);
    setInspecting(false);
  };

  return (
    <div className="space-y-5">
      {/* Safety lock + kill switch */}
      <div className="bg-amber-500/10 border border-amber-500/25 rounded-xl p-4 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div className="flex items-start gap-3 text-xs text-amber-100">
          <ShieldAlert className="w-5 h-5 text-amber-400 shrink-0 mt-0.5" aria-hidden="true" />
          <div className="space-y-0.5">
            <p className="font-semibold">Live Mode Permanently Locked</p>
            <p className="text-amber-200/80">
              {killSwitchTriggered
                ? 'Emergency kill switch is active — all scanning and simulation are halted.'
                : 'Transaction signing and broadcasting are disabled in this build.'}
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          {killSwitchTriggered && (
            <button
              type="button"
              onClick={onResetKillSwitch}
              className="px-3.5 py-2 text-xs font-semibold text-slate-200 bg-[#141f35] border border-slate-700 hover:bg-[#1a2844] rounded-lg whitespace-nowrap"
            >
              Reset Switch
            </button>
          )}
          <button
            type="button"
            onClick={onKillSwitch}
            className="inline-flex items-center gap-2 px-4 py-2 text-xs font-semibold text-white bg-rose-600 hover:bg-rose-500 rounded-lg transition-colors whitespace-nowrap"
          >
            <OctagonX className="w-4 h-4" aria-hidden="true" />
            Emergency Stop All
          </button>
        </div>
      </div>

      {/* Checklist + Thresholds */}
      <div className="grid grid-cols-1 xl:grid-cols-3 gap-4">
        <div className="xl:col-span-2 bg-[#0b1222] border border-slate-800/80 rounded-xl p-4 space-y-3">
          <div className="flex items-center justify-between gap-2">
            <h4 className="text-xs font-semibold text-slate-100">Safety Gate Checklist</h4>
            <button
              type="button"
              onClick={onGoToRisks}
              className="text-[11px] font-medium text-[#afddff] hover:text-blue-200"
            >
              Open Risks ({tickedRiskCount}/{RISK_ITEMS.length})
            </button>
          </div>

          <div className="divide-y divide-slate-800/70">
            {gates.map((g) => (
              <div key={g.id} className="py-2.5 flex items-center justify-between gap-3 text-xs">
                <div className="flex items-center gap-2.5 min-w-0">
                  {g.passed ? (
                    <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" aria-hidden="true" />
                  ) : (
                    <Circle className="w-4 h-4 text-slate-600 shrink-0" aria-hidden="true" />
                  )}
                  <div className="min-w-0">
                    <p className="font-medium text-slate-200">{g.label}</p>
                    <p className="text-[11px] font-mono tabular-nums text-slate-500 truncate">
                      {g.currentText} · Target {g.targetText}
                    </p>
                  </div>
                </div>
                <span className={g.passed ? 'text-emerald-400 font-semibold' : 'text-slate-500'}>
                  {g.passed ? 'Pass' : 'Pending'}
                </span>
              </div>
            ))}
          </div>

          <div className="pt-2 border-t border-slate-800/80">
            <label htmlFor="live-confirm-dark" className="block text-[11px] text-slate-400 mb-1.5">
              Type <span className="font-mono text-slate-200">{CONFIRMATION_PHRASE}</span> to
              verify risk acknowledgment
            </label>
            <input
              id="live-confirm-dark"
              type="text"
              value={confirmText}
              onChange={(e) => setConfirmText(e.target.value)}
              placeholder={CONFIRMATION_PHRASE}
              className={inputCls}
            />
          </div>
        </div>

        <div className="bg-[#0b1222] border border-slate-800/80 rounded-xl p-4 space-y-3">
          <h4 className="text-xs font-semibold text-slate-100">Hard Limits (Pre-configured)</h4>
          <div className="space-y-2.5 text-xs">
            <label className="block">
              <span className="text-slate-400 text-[11px]">Min Paper Days</span>
              <input
                type="number"
                min={0}
                value={thresholds.minPaperDays}
                onChange={(e) =>
                  onChangeThresholds({
                    ...thresholds,
                    minPaperDays: Math.max(0, Number(e.target.value) || 0),
                  })
                }
                className={`${inputCls} mt-1`}
              />
            </label>
            <label className="block">
              <span className="text-slate-400 text-[11px]">Max Flash Loan (WETH)</span>
              <input
                type="number"
                min={0.1}
                step={0.5}
                value={hardLimits.maxFlashLoanWeth}
                onChange={(e) =>
                  onChangeHardLimits({
                    ...hardLimits,
                    maxFlashLoanWeth: Math.max(0.1, Number(e.target.value) || 0.1),
                  })
                }
                className={`${inputCls} mt-1`}
              />
            </label>
            <label className="block">
              <span className="text-slate-400 text-[11px]">Max Gas per Tx (WETH)</span>
              <input
                type="number"
                min={0.0001}
                step={0.0005}
                value={hardLimits.maxGasCostPerTxWeth}
                onChange={(e) =>
                  onChangeHardLimits({
                    ...hardLimits,
                    maxGasCostPerTxWeth: Math.max(0.0001, Number(e.target.value) || 0.0001),
                  })
                }
                className={`${inputCls} mt-1`}
              />
            </label>
            <label className="block">
              <span className="text-slate-400 text-[11px]">Max Consecutive Reverts</span>
              <input
                type="number"
                min={1}
                step={1}
                value={hardLimits.maxConsecutiveReverts}
                onChange={(e) =>
                  onChangeHardLimits({
                    ...hardLimits,
                    maxConsecutiveReverts: Math.max(1, Math.round(Number(e.target.value) || 1)),
                  })
                }
                className={`${inputCls} mt-1`}
              />
            </label>
          </div>
        </div>
      </div>

      {/* Wallet locked + Read-only Contract Check */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <div className="bg-[#0b1222] border border-slate-800/80 rounded-xl p-4 space-y-2.5 text-xs">
          <div className="flex items-center gap-2 text-slate-200 font-semibold">
            <Wallet className="w-4 h-4 text-slate-500" aria-hidden="true" />
            Wallet Connection
          </div>
          <p className="text-slate-400 leading-relaxed">
            Browser wallet signing is permanently disabled in this build. Never paste a private key
            or seed phrase into any web app.
          </p>
          <button
            type="button"
            disabled
            className="w-full py-2 px-3 rounded-lg bg-[#141f35] border border-slate-800 text-slate-500 cursor-not-allowed inline-flex items-center justify-center gap-1.5"
          >
            <Lock className="w-3.5 h-3.5" aria-hidden="true" />
            Locked
          </button>
        </div>

        <div className="bg-[#0b1222] border border-slate-800/80 rounded-xl p-4 space-y-2.5 text-xs">
          <div className="flex items-center gap-2 text-slate-200 font-semibold">
            <Search className="w-4 h-4 text-slate-500" aria-hidden="true" />
            Read-Only Contract Check
          </div>
          <div className="flex gap-2">
            <input
              type="text"
              value={contractInput}
              onChange={(e) => setContractInput(e.target.value)}
              placeholder="0x... address on Arbitrum One"
              className={`${inputCls} flex-1`}
            />
            <button
              type="button"
              onClick={handleInspectContract}
              disabled={inspecting || !contractInput.trim()}
              className="px-3.5 py-2 text-xs font-medium text-slate-200 bg-[#141f35] border border-slate-700 hover:bg-[#1a2844] disabled:opacity-50 rounded-lg whitespace-nowrap"
            >
              {inspecting ? 'Checking…' : 'Verify'}
            </button>
          </div>
          {inspection && (
            <div className="text-[11px] font-mono text-slate-300 bg-[#090e1a] border border-slate-800 rounded-lg p-2.5">
              {inspection.error ? (
                <p className="text-rose-400">{inspection.error}</p>
              ) : (
                <>
                  <p>
                    Chain: {inspection.chainId}{' '}
                    {inspection.chainId === ARBITRUM_CHAIN_ID ? '(Arbitrum One)' : '(Mismatch)'}
                  </p>
                  <p className="break-all mt-0.5">owner(): {inspection.ownerAddress}</p>
                </>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
