import assert from 'node:assert/strict';
import test from 'node:test';
import { verifyIndependentResearchArtifacts } from '../server/integrations/independentResearchArtifacts.ts';
import { stressExecutionCosts } from '../server/integrations/executionCostStress.ts';
import { validateWalkForward } from '../server/integrations/walkForwardValidation.ts';
import { collectFrameworkPaperEvidence } from '../server/integrations/paperValidationEvidence.ts';

const assumptions = { spreadBps: 2, slippageBpsPerSide: 1, marketImpactBpsPerSide: 1, fundingBpsPer8h: 0, borrowBpsPerDay: 0, stressMultiplier: 2 };
const identity = { candidateId: 'alpha', strategyVersion: '1.0' };
function fixtures() {
  const folds = [0,1,2].map(i => ({
    id: 'f'+i, trainStart: `2026-01-0${1+i*3}T00:00:00Z`,
    trainEnd: `2026-01-0${2+i*3}T00:00:00Z`,
    testStart: `2026-01-0${2+i*3}T00:00:00Z`,
    testEnd: `2026-01-0${3+i*3}T00:00:00Z`,
  }));
  const trades = folds.flatMap((f,i) => Array.from({length:10},(_,j)=>({
    id: `t${i}-${j}`, exitTime: f.testStart,
    realizedPnlUsd: 2, entryNotionalUsd: 100, exitNotionalUsd: 102,
    holdingHours: 1, exposure: 'LONG' as const, marketType: 'SPOT' as const,
  })));
  const wfInput = { folds, trades, assumptions, startingCapitalUsd: 1000, policy: { minFolds:3, minTradesPerFold:10, maxDrawdownFraction:0.1 } };
  const walkForwardReport = validateWalkForward(folds,trades,assumptions,1000,identity,wfInput.policy);
  const costTrades = trades.map(({exitTime,...t})=>t);
  const costStressInput = { trades:costTrades, assumptions, startingCapitalUsd:1000 };
  const costStressReport = stressExecutionCosts(costTrades,assumptions,1000);
  const paperLedgerSnapshot = {
    startingCashUsd:1000,cashUsd:1000,equityUsd:1000,realizedPnlUsd:0,unrealizedPnlUsd:0,halted:false,
    openPositions:[], updatedAt:'2026-01-10T00:00:00Z',execution:'PAPER',
    trades:[
      {id:'buy1',source:'alpha',symbol:'ETHUSDT',side:'BUY' as const,quantity:1,price:100,notionalUsd:100,feeUsd:0.1,realizedPnlUsd:0,reason:'test',timestamp:'2026-01-01T00:00:00Z',strategyId:'alpha',strategyVersion:'1.0',timeframe:'1h'},
      {id:'sell1',source:'alpha',symbol:'ETHUSDT',side:'SELL' as const,quantity:1,price:102,notionalUsd:102,feeUsd:0.1,realizedPnlUsd:1.8,reason:'test',timestamp:'2026-01-02T00:00:00Z',strategyId:'alpha',strategyVersion:'1.0',timeframe:'1h'},
    ],
    dailyEquitySnapshots:[],
  };
  const paperValidationReport = collectFrameworkPaperEvidence(paperLedgerSnapshot,'2026-01-10T00:00:00Z');
  return { walkForwardInput:wfInput,walkForwardReport,costStressInput,costStressReport,paperLedgerSnapshot,paperValidationReport };
}
test('recomputes walk-forward, cost stress and paper ledger from underlying inputs',()=>{
  const result=verifyIndependentResearchArtifacts(fixtures(),identity);
  assert.equal(result.independentlyRecomputed,true);
  assert.equal(result.walkForwardPassed,true);
  assert.equal(result.costStressRecomputed,true);
  assert.equal(result.paperLedgerRecomputed,true);
  assert.equal(result.candidatePaperAttributionVerified,true);
});
test('rejects a tampered walk-forward summary',()=>{
  const f=fixtures();
  f.walkForwardReport.totalTestTrades=999;
  assert.throws(()=>verifyIndependentResearchArtifacts(f,identity),/does not match independently recomputed/);
});
test('rejects a tampered paper ledger summary',()=>{
  const f=fixtures();
  f.paperValidationReport.sources[0].closedTrades=999;
  assert.throws(()=>verifyIndependentResearchArtifacts(f,identity),/does not match independently recomputed/);
});
test('rejects independent artifacts bound to a different candidate version',()=>{
  assert.throws(
    () => verifyIndependentResearchArtifacts(fixtures(),{candidateId:'alpha',strategyVersion:'2.0'}),
    /Walk-forward report does not match independently recomputed results/,
  );
});

test('rejects paper evidence snapshots that are not explicitly PAPER mode',()=>{
  const f=fixtures();
  f.paperLedgerSnapshot.execution='LIVE';
  assert.throws(()=>verifyIndependentResearchArtifacts(f,identity),/PAPER-mode/);
});
test('does not verify paper attribution when the ledger history is capped',()=>{
  const f=fixtures();
  f.paperLedgerSnapshot.trades=Array.from({length:2000},(_,i)=>({
    id:'row'+i,source:'alpha',symbol:'ETHUSDT',side:'BUY' as const,quantity:1,price:100,
    notionalUsd:100,feeUsd:0.1,realizedPnlUsd:0,reason:'test',
    timestamp:'2026-01-01T00:00:00Z',strategyId:'alpha',strategyVersion:'1.0',timeframe:'1h',
  }));
  f.paperValidationReport=collectFrameworkPaperEvidence(f.paperLedgerSnapshot,'2026-01-10T00:00:00Z');
  const result=verifyIndependentResearchArtifacts(f,identity);
  assert.equal(result.candidatePaperAttributionVerified,false);
});
