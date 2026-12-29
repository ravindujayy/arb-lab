export type ReconciledOrderStatus =
  | 'NEW' | 'OPEN' | 'PARTIALLY_FILLED' | 'FILLED'
  | 'CANCELED' | 'REJECTED' | 'EXPIRED';

export interface ReconciliationOrder {
  orderId: string;
  clientOrderId: string;
  symbol: string;
  side: 'BUY' | 'SELL';
  status: ReconciledOrderStatus;
  requestedQuantity: number;
  filledQuantity: number;
  createdAt: string;
  updatedAt: string;
}

export interface ReconciliationPosition {
  symbol: string;
  side: 'LONG' | 'SHORT';
  quantity: number;
}

export interface ExecutionReconciliationInput {
  observedAt: string;
  orders: ReconciliationOrder[];
  exchangePositions: ReconciliationPosition[];
  ledgerPositions: ReconciliationPosition[];
}

export interface ExecutionReconciliationPolicy {
  maxOpenOrderAgeMs?: number;
  quantityAbsoluteTolerance?: number;
  quantityRelativeTolerance?: number;
}

export interface ExecutionReconciliationFinding {
  code:
    | 'DUPLICATE_ORDER_ID' | 'DUPLICATE_CLIENT_ORDER_ID'
    | 'INVALID_ORDER' | 'FILL_EXCEEDS_REQUEST'
    | 'STATUS_QUANTITY_MISMATCH' | 'STALE_OPEN_ORDER'
    | 'POSITION_QUANTITY_MISMATCH' | 'DUPLICATE_POSITION';
  severity: 'CRITICAL' | 'WARNING';
  subject: string;
  message: string;
}

export interface ExecutionReconciliationReport {
  mode: 'EXECUTION_RECONCILIATION_DIAGNOSTIC_ONLY';
  executionAllowed: false;
  reconciled: boolean;
  requiresRiskReview: boolean;
  observedAt: string;
  orderCount: number;
  openOrderCount: number;
  partiallyFilledOrderCount: number;
  filledOrderCount: number;
  rejectedOrderCount: number;
  canceledOrderCount: number;
  findings: ExecutionReconciliationFinding[];
  limitations: string[];
}

function finite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function validIso(value: string): number | null {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/.test(value)) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function positionKey(position: ReconciliationPosition): string {
  return `${position.symbol.trim().toUpperCase()}|${position.side}`;
}

export function reconcileExecutionState(
  input: ExecutionReconciliationInput,
  policy: ExecutionReconciliationPolicy = {},
): ExecutionReconciliationReport {
  const maxOpenOrderAgeMs = policy.maxOpenOrderAgeMs ?? 120_000;
  const absoluteTolerance = policy.quantityAbsoluteTolerance ?? 1e-8;
  const relativeTolerance = policy.quantityRelativeTolerance ?? 1e-6;
  const observedAtMs = validIso(input?.observedAt);
  if (!observedAtMs || !Array.isArray(input.orders) ||
      !Array.isArray(input.exchangePositions) || !Array.isArray(input.ledgerPositions) ||
      !finite(maxOpenOrderAgeMs) || maxOpenOrderAgeMs < 0 ||
      !finite(absoluteTolerance) || absoluteTolerance < 0 ||
      !finite(relativeTolerance) || relativeTolerance < 0) {
    throw new Error('Invalid reconciliation snapshot or policy.');
  }

  const findings: ExecutionReconciliationFinding[] = [];
  const orderIds = new Set<string>();
  const clientIds = new Set<string>();
  const allowed = new Set<ReconciledOrderStatus>([
    'NEW', 'OPEN', 'PARTIALLY_FILLED', 'FILLED', 'CANCELED', 'REJECTED', 'EXPIRED',
  ]);
  let openOrderCount = 0;
  let partiallyFilledOrderCount = 0;
  let filledOrderCount = 0;
  let rejectedOrderCount = 0;
  let canceledOrderCount = 0;

  const add = (code: ExecutionReconciliationFinding['code'], severity: ExecutionReconciliationFinding['severity'], subject: string, message: string) => {
    findings.push({ code, severity, subject, message });
  };

  for (const order of input.orders) {
    const subject = order?.clientOrderId || order?.orderId || 'unknown-order';
    if (!order || typeof order.orderId !== 'string' || !order.orderId.trim() ||
        typeof order.clientOrderId !== 'string' || !order.clientOrderId.trim() ||
        typeof order.symbol !== 'string' || !/^[A-Z0-9._:-]{2,30}$/.test(order.symbol.toUpperCase()) ||
        !['BUY', 'SELL'].includes(order.side) || !allowed.has(order.status) ||
        !finite(order.requestedQuantity) || order.requestedQuantity <= 0 ||
        !finite(order.filledQuantity) || order.filledQuantity < 0 ||
        validIso(order.createdAt) === null || validIso(order.updatedAt) === null ||
        validIso(order.updatedAt)! < validIso(order.createdAt)!) {
      add('INVALID_ORDER', 'CRITICAL', subject, 'Order fields, timestamps, status or quantities are invalid.');
      continue;
    }

    if (orderIds.has(order.orderId)) add('DUPLICATE_ORDER_ID', 'CRITICAL', order.orderId, 'Exchange order ID appears more than once in the snapshot.');
    if (clientIds.has(order.clientOrderId)) add('DUPLICATE_CLIENT_ORDER_ID', 'CRITICAL', order.clientOrderId, 'Client order ID appears more than once; possible duplicate submission or duplicated snapshot row.');
    orderIds.add(order.orderId);
    clientIds.add(order.clientOrderId);

    const epsilon = Math.max(absoluteTolerance, order.requestedQuantity * relativeTolerance);
    if (order.filledQuantity - order.requestedQuantity > epsilon) {
      add('FILL_EXCEEDS_REQUEST', 'CRITICAL', subject, 'Reported filled quantity exceeds requested quantity.');
    }

    const isOpen = order.status === 'NEW' || order.status === 'OPEN' || order.status === 'PARTIALLY_FILLED';
    if (isOpen) openOrderCount++;
    if (order.status === 'PARTIALLY_FILLED') partiallyFilledOrderCount++;
    if (order.status === 'FILLED') filledOrderCount++;
    if (order.status === 'REJECTED') rejectedOrderCount++;
    if (order.status === 'CANCELED' || order.status === 'EXPIRED') canceledOrderCount++;

    if (order.status === 'FILLED' && Math.abs(order.filledQuantity - order.requestedQuantity) > epsilon) {
      add('STATUS_QUANTITY_MISMATCH', 'CRITICAL', subject, 'Order is marked FILLED but filled quantity does not equal requested quantity.');
    }
    if (order.status === 'PARTIALLY_FILLED' &&
        (order.filledQuantity <= epsilon || order.filledQuantity >= order.requestedQuantity - epsilon)) {
      add('STATUS_QUANTITY_MISMATCH', 'CRITICAL', subject, 'PARTIALLY_FILLED status conflicts with the reported filled quantity.');
    }
    if (['NEW', 'OPEN'].includes(order.status) && order.filledQuantity > epsilon) {
      add('STATUS_QUANTITY_MISMATCH', 'CRITICAL', subject, 'Open order reports a non-zero fill without PARTIALLY_FILLED status.');
    }
    if (['CANCELED', 'REJECTED', 'EXPIRED'].includes(order.status) &&
        order.filledQuantity > epsilon && order.filledQuantity < order.requestedQuantity - epsilon) {
      add('STATUS_QUANTITY_MISMATCH', 'WARNING', subject, 'Terminal order retains a partial fill; reconcile the filled portion before releasing exposure.');
    }
    if (isOpen && observedAtMs - validIso(order.updatedAt)! > maxOpenOrderAgeMs) {
      add('STALE_OPEN_ORDER', 'CRITICAL', subject, 'Open order has not been updated within the configured age limit.');
    }
    if (validIso(order.createdAt)! > observedAtMs + 5_000 || validIso(order.updatedAt)! > observedAtMs + 5_000) {
      add('INVALID_ORDER', 'CRITICAL', subject, 'Order timestamp is later than the reconciliation observation time.');
    }
  }

  const comparePositions = (rows: ReconciliationPosition[], label: string) => {
    const map = new Map<string, number>();
    for (const row of rows) {
      if (!row || typeof row.symbol !== 'string' || !row.symbol.trim() ||
          !['LONG', 'SHORT'].includes(row.side) || !finite(row.quantity) || row.quantity < 0) {
        add('INVALID_ORDER', 'CRITICAL', label, 'Position snapshot contains an invalid row.');
        continue;
      }
      const key = positionKey(row);
      if (map.has(key)) add('DUPLICATE_POSITION', 'CRITICAL', key, `${label} contains duplicate symbol/side rows.`);
      map.set(key, (map.get(key) ?? 0) + row.quantity);
    }
    return map;
  };

  const exchange = comparePositions(input.exchangePositions, 'exchange');
  const ledger = comparePositions(input.ledgerPositions, 'ledger');
  for (const key of new Set([...exchange.keys(), ...ledger.keys()])) {
    const exchangeQty = exchange.get(key) ?? 0;
    const ledgerQty = ledger.get(key) ?? 0;
    const epsilon = Math.max(absoluteTolerance, Math.max(exchangeQty, ledgerQty) * relativeTolerance);
    if (Math.abs(exchangeQty - ledgerQty) > epsilon) {
      add('POSITION_QUANTITY_MISMATCH', 'CRITICAL', key,
        `Exchange quantity ${exchangeQty} differs from internal ledger quantity ${ledgerQty}.`);
    }
  }

  const critical = findings.some((finding) => finding.severity === 'CRITICAL');
  return {
    mode: 'EXECUTION_RECONCILIATION_DIAGNOSTIC_ONLY',
    executionAllowed: false,
    reconciled: findings.length === 0,
    requiresRiskReview: critical,
    observedAt: input.observedAt,
    orderCount: input.orders.length,
    openOrderCount,
    partiallyFilledOrderCount,
    filledOrderCount,
    rejectedOrderCount,
    canceledOrderCount,
    findings,
    limitations: [
      'This module compares supplied snapshots; it does not query an exchange or prove the snapshots are complete or contemporaneous.',
      'A production reconciler must obtain order status, fills, balances and positions from authenticated venue APIs and persist a durable idempotency key before submission.',
      'A partial fill on a terminal order is still real exposure and must be reconciled, not discarded.',
      'This diagnostic does not submit, amend or cancel orders and does not autonomously pause or resume trading.',
      'Escalation must use Arb Lab existing authoritative risk controls; this module is not a competing order manager or pause manager.',
      'The Director-Agent → Execution-Agent order-generation handoff remains unchanged.',
    ],
  };
}
