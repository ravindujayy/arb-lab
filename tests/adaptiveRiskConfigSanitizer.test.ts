import assert from 'node:assert/strict';
import test from 'node:test';
import { createDefaultAdaptiveConfig, sanitizeAdaptiveRiskConfig } from '../server/ai/adaptive/defaults.ts';

test('adaptive risk sanitizer clamps values to established hard ceilings', () => {
  const defaults = createDefaultAdaptiveConfig().risk;
  const sanitized = sanitizeAdaptiveRiskConfig({
    ...defaults,
    riskPerTradePct: 99,
    maxTotalExposurePct: 99,
    maxPositionPct: 99,
    maxConcurrentPositions: 99,
    dailyLossLimitPct: 99,
    maxDrawdownPct: 99,
    maxCorrelationExposure: 99,
    volatilityThrottleHighPct: 99,
    volatilityFreezePct: 99,
  }, defaults);
  assert.equal(sanitized.riskPerTradePct, 0.9);
  assert.equal(sanitized.maxTotalExposurePct, 60);
  assert.equal(sanitized.maxPositionPct, 22);
  assert.equal(sanitized.maxConcurrentPositions, 3);
  assert.equal(sanitized.dailyLossLimitPct, 3);
  assert.equal(sanitized.maxDrawdownPct, 12);
  assert.equal(sanitized.maxCorrelationExposure, 2);
  assert.equal(sanitized.volatilityThrottleHighPct, 80);
  assert.equal(sanitized.volatilityFreezePct, 7.5);
});

test('invalid, negative, and non-finite risk values fail closed to bounded minima or defaults', () => {
  const defaults = createDefaultAdaptiveConfig().risk;
  const sanitized = sanitizeAdaptiveRiskConfig({
    ...defaults,
    riskPerTradePct: -2,
    maxTotalExposurePct: Number.NaN,
    maxPositionPct: Number.POSITIVE_INFINITY,
    maxConcurrentPositions: -1,
    dailyLossLimitPct: -3,
    maxDrawdownPct: 'bad' as unknown as number,
    maxCorrelationExposure: 0,
    volatilityThrottleHighPct: Number.NEGATIVE_INFINITY,
    volatilityFreezePct: -5,
    trailingStopEnabled: 'yes' as unknown as boolean,
  }, defaults);
  assert.equal(sanitized.riskPerTradePct, 0);
  assert.equal(sanitized.maxTotalExposurePct, defaults.maxTotalExposurePct);
  assert.equal(sanitized.maxPositionPct, defaults.maxPositionPct);
  assert.equal(sanitized.maxConcurrentPositions, 0);
  assert.equal(sanitized.dailyLossLimitPct, 0);
  assert.equal(sanitized.maxDrawdownPct, defaults.maxDrawdownPct);
  assert.equal(sanitized.maxCorrelationExposure, 0);
  assert.equal(sanitized.volatilityThrottleHighPct, defaults.volatilityThrottleHighPct);
  assert.equal(sanitized.volatilityFreezePct, 0);
  assert.equal(sanitized.trailingStopEnabled, defaults.trailingStopEnabled);
});

test('valid tighter limits, including zero, are preserved and discrete limits are integer normalized', () => {
  const defaults = createDefaultAdaptiveConfig().risk;
  const sanitized = sanitizeAdaptiveRiskConfig({
    ...defaults,
    riskPerTradePct: 0.25,
    maxTotalExposurePct: 30,
    maxPositionPct: 10,
    maxConcurrentPositions: 2.8,
    dailyLossLimitPct: 1,
    maxDrawdownPct: 5,
    maxCorrelationExposure: 1.7,
    trailingStopEnabled: false,
  }, defaults);
  assert.equal(sanitized.riskPerTradePct, 0.25);
  assert.equal(sanitized.maxTotalExposurePct, 30);
  assert.equal(sanitized.maxPositionPct, 10);
  assert.equal(sanitized.maxConcurrentPositions, 2);
  assert.equal(sanitized.dailyLossLimitPct, 1);
  assert.equal(sanitized.maxDrawdownPct, 5);
  assert.equal(sanitized.maxCorrelationExposure, 1);
  assert.equal(sanitized.trailingStopEnabled, false);
  const zeroTight = sanitizeAdaptiveRiskConfig({ ...defaults, riskPerTradePct: 0, dailyLossLimitPct: 0, maxDrawdownPct: 0, maxConcurrentPositions: 0, maxCorrelationExposure: 0 }, defaults);
  assert.equal(zeroTight.riskPerTradePct, 0);
  assert.equal(zeroTight.dailyLossLimitPct, 0);
  assert.equal(zeroTight.maxDrawdownPct, 0);
  assert.equal(zeroTight.maxConcurrentPositions, 0);
  assert.equal(zeroTight.maxCorrelationExposure, 0);
});
