import test from 'node:test';
import assert from 'node:assert/strict';
import { reconcileExecutionState, type ExecutionReconciliationInput } from '../server/integrations/executionReconciliation.ts';

const observedAt = '2026-12-28T09:00:00.000Z';
const base: ExecutionReconciliationInput = {
  observedAt,
  orders: [{
    orderId: 'ex-001', clientOrderId: 'arb-001', symbol: 'BTCUSDT', side: 'BUY',
    status: 'FILLED', requestedQuantity: 0.1, filledQuantity: 0.1,
    createdAt: '2026-12-28T08:59:00.000Z', updatedAt: '2026-12-28T08:59:02.000Z',
  }],
  exchangePositions: [{ symbol: 'BTCUSDT', side: 'LONG', quantity: 0.1 }],
  ledgerPositions: [{ symbol: 'BTCUSDT', side: 'LONG', quantity: 0.1 }],
};

test('accepts matching exchange and ledger state', () => {
  const report = reconcileExecutionState(base);
  assert.equal(report.reconciled, true);
  assert.equal(report.requiresRiskReview, false);
  assert.equal(report.executionAllowed, false);
});

test('detects duplicate order and client-order identifiers', () => {
  const order = base.orders[0];
  const report = reconcileExecutionState({ ...base, orders: [order, { ...order, orderId: 'ex-002' }] });
  assert.ok(report.findings.some((f) => f.code === 'DUPLICATE_CLIENT_ORDER_ID'));
  assert.equal(report.requiresRiskReview, true);
});

test('detects overfills and filled-status quantity mismatch', () => {
  const order = { ...base.orders[0], filledQuantity: 0.12 };
  const report = reconcileExecutionState({ ...base, orders: [order] });
  assert.ok(report.findings.some((f) => f.code === 'FILL_EXCEEDS_REQUEST'));
  assert.ok(report.findings.some((f) => f.code === 'STATUS_QUANTITY_MISMATCH'));
});

test('detects stale open orders and counts partial fills', () => {
  const order = { ...base.orders[0], status: 'PARTIALLY_FILLED' as const, filledQuantity: 0.04, createdAt: '2026-12-28T07:59:00.000Z', updatedAt: '2026-12-28T08:00:00.000Z' };
  const report = reconcileExecutionState({ ...base, orders: [order] });
  assert.equal(report.openOrderCount, 1);
  assert.equal(report.partiallyFilledOrderCount, 1);
  assert.ok(report.findings.some((f) => f.code === 'STALE_OPEN_ORDER'));
});

test('detects exchange versus ledger position drift', () => {
  const report = reconcileExecutionState({ ...base, ledgerPositions: [{ symbol: 'BTCUSDT', side: 'LONG', quantity: 0.08 }] });
  assert.ok(report.findings.some((f) => f.code === 'POSITION_QUANTITY_MISMATCH'));
});

test('preserves partial fills on canceled orders as a warning', () => {
  const order = { ...base.orders[0], status: 'CANCELED' as const, filledQuantity: 0.04 };
  const report = reconcileExecutionState({ ...base, orders: [order] });
  assert.ok(report.findings.some((f) => f.code === 'STATUS_QUANTITY_MISMATCH' && f.severity === 'WARNING'));
});

test('rejects invalid snapshots and timestamps', () => {
  assert.throws(() => reconcileExecutionState({ ...base, observedAt: 'not-a-date' }));
  const order = { ...base.orders[0], requestedQuantity: Number.NaN };
  const report = reconcileExecutionState({ ...base, orders: [order] });
  assert.ok(report.findings.some((f) => f.code === 'INVALID_ORDER'));
});
