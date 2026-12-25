import assert from 'node:assert/strict';
import test from 'node:test';
import { createDefaultScalpConfig } from '../server/ai/adaptive/scalpEngine.ts';
import { createDefaultMakerSimConfig } from '../server/ai/adaptive/makerExecutionSim.ts';
import { buildScalpCostAttribution } from '../server/ai/adaptive/costAttribution.ts';

test('cost attribution reconciles all blended components to the engine total at 1x, 1.5x and 2x', () => {
  const report = buildScalpCostAttribution({
    cfg: createDefaultScalpConfig(),
    makerCfg: createDefaultMakerSimConfig(),
    interval: '5m',
    side: 'LONG',
    winProb: 0.5428,
    marketType: 'usd_m_perpetual',
  });

  assert.deepEqual(report.scenarios.map((scenario) => scenario.multiplier), [1, 1.5, 2]);
  for (const scenario of report.scenarios) {
    const sum = scenario.components.reduce((total, component) => total + component.pctOfNotional, 0);
    assert.ok(Math.abs(sum - scenario.totalExpectedCostPct) < 1e-10);
    assert.equal(scenario.components.length, 6);
    assert.ok(scenario.emergencyTakerCostPct >= scenario.makerTpCostPct);
  }
  assert.equal(report.fundingMethod, 'configured_rate_estimate');
  assert.ok(report.assumptions.some((item) => item.includes('historical settlements are not replayed')));
  assert.ok(report.assumptions.some((item) => item.includes('fixed 35% spike-intensity proxy')));
  assert.ok(report.assumptions.some((item) => item.includes('candle-dependent intensity')));
  assert.match(report.scenarios[0].components.find((item) => item.key === 'adverseSelection')?.label ?? '', /assumption/);
});

test('spot attribution excludes funding and remains reconciled', () => {
  const report = buildScalpCostAttribution({
    cfg: createDefaultScalpConfig(),
    makerCfg: createDefaultMakerSimConfig(),
    interval: '5m',
    side: 'SHORT',
    winProb: 0.5,
    marketType: 'spot',
  });
  assert.equal(report.fundingMethod, 'none_spot');
  for (const scenario of report.scenarios) {
    assert.equal(scenario.model.blendedRoundTrip.fundingPct, 0);
    assert.ok(Math.abs(
      scenario.components.reduce((sum, item) => sum + item.pctOfNotional, 0) - scenario.totalExpectedCostPct
    ) < 1e-10);
  }
});

test('win probability is clamped for reporting and does not mutate supplied configuration', () => {
  const cfg = createDefaultScalpConfig();
  const before = structuredClone(cfg);
  const report = buildScalpCostAttribution({
    cfg,
    makerCfg: createDefaultMakerSimConfig(),
    interval: '5m',
    side: 'LONG',
    winProb: 1.4,
  });
  assert.equal(report.winProbabilityUsed, 1);
  assert.deepEqual(cfg, before);
});
