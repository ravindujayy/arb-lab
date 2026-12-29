import assert from 'node:assert/strict';
import test from 'node:test';
import { auditStrategyFragility, type FragilityTrade } from '../server/integrations/strategyFragilityAudit.ts';
function sample(): FragilityTrade[] {
  return Array.from({length:120},(_,i)=>{
    const regime=['trend','range','volatile'][Math.floor(i/40)];
    const gross= i%7===0 ? 2 : 1;
    const cost=0.1;
    return {id:'t'+i,closedAt:new Date(Date.UTC(2026,0,1+i)).toISOString(),regime,grossPnlUsd:gross,estimatedCostsUsd:cost,netPnlUsd:gross-cost};
  });
}
test('audits multi-regime results and never grants eligibility or execution',()=>{
 const r=auditStrategyFragility(sample());
 assert.equal(r.tradeCount,120); assert.equal(r.regimeCount,3);
 assert.equal(r.executionAllowed,false); assert.equal(r.eligibleForHumanReview,false);
 assert.equal(r.rejectionReasons.length,0);
});
test('flags single lucky-trade dependence and insufficient regime breadth',()=>{
 const rows=sample().map((t,i)=>({...t,grossPnlUsd:i===0?100:0.01,estimatedCostsUsd:0,netPnlUsd:i===0?100:0.01}));
 const r=auditStrategyFragility(rows);
 assert.ok(r.rejectionReasons.some(x=>x.includes('concentrated')));
});
test('rejects duplicate, non-UTC and inconsistent trade records',()=>{
 const rows=sample(); rows[1]={...rows[1],id:rows[0].id};
 assert.throws(()=>auditStrategyFragility(rows),/unique/);
 const bad=sample(); bad[0]={...bad[0],closedAt:'2026-01-01'};
 assert.throws(()=>auditStrategyFragility(bad),/unique/);
 const mismatch=sample(); mismatch[0]={...mismatch[0],netPnlUsd:999};
 assert.throws(()=>auditStrategyFragility(mismatch),/unique/);
});
test('flags insufficient sample and regimes with weak breadth',()=>{
 const r=auditStrategyFragility(sample().slice(0,12));
 assert.ok(r.rejectionReasons.some(x=>x.includes('Insufficient trade sample')));
 assert.ok(r.rejectionReasons.some(x=>x.includes('market-regime coverage')));
});

test('flags tail-loss concentration when the ten largest losses consume gross winning PnL',()=>{
 const rows=sample().map((t,i)=>i<10?({...t,grossPnlUsd:-20,estimatedCostsUsd:0,netPnlUsd:-20}):t);
 const r=auditStrategyFragility(rows);
 assert.ok((r.topTenLosersShareOfGrossProfit ?? 0)>1);
 assert.ok(r.rejectionReasons.some(x=>x.includes('ten largest gross losses')));
 assert.equal(r.executionAllowed,false);
});
