export const FRAMEWORK_SOURCES = ['tradingagents', 'vibe-trading', 'autohedge'] as const;

export type FrameworkSource = (typeof FRAMEWORK_SOURCES)[number];
export type SignalDirection = 'LONG' | 'SHORT' | 'FLAT';

export interface FrameworkSignal {
  signalId: string;
  source: FrameworkSource;
  symbol: string;
  timeframe: string;
  direction: SignalDirection;
  confidence: number;
  generatedAt: string;
  expiresAt: string;
  strategyId: string;
  strategyVersion: string;
  riskFraction: number;
  stopLossPct: number;
  rationale: string;
  dataSnapshotRef?: string;
}

export type SignalRejectionCode =
  | 'INVALID_SCHEMA'
  | 'UNSUPPORTED_SOURCE'
  | 'UNSUPPORTED_SYMBOL'
  | 'STALE_SIGNAL'
  | 'FUTURE_SIGNAL'
  | 'EXPIRED_SIGNAL'
  | 'INVALID_EXPIRY'
  | 'RISK_LIMIT'
  | 'DUPLICATE_SIGNAL';

export type SignalGateResult =
  | { accepted: true; signal: FrameworkSignal }
  | { accepted: false; code: SignalRejectionCode; reason: string };

export interface SignalGateOptions {
  supportedSymbols: ReadonlySet<string>;
  now?: () => number;
  maxAgeMs?: number;
  maxFutureSkewMs?: number;
  maxRiskFraction?: number;
  maxRememberedIds?: number;
}

const DEFAULT_MAX_AGE_MS = 5 * 60_000;
const DEFAULT_MAX_FUTURE_SKEW_MS = 5_000;
const DEFAULT_MAX_RISK_FRACTION = 0.01;

function reject(code: SignalRejectionCode, reason: string): SignalGateResult {
  return { accepted: false, code, reason };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown, maxLength: number): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= maxLength;
}

function isIsoTimestamp(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?(Z|[+-]\d{2}:\d{2})$/.test(value)) {
    return false;
  }
  return Number.isFinite(Date.parse(value));
}

export function parseFrameworkSignal(input: unknown): FrameworkSignal | null {
  if (!isRecord(input)) return null;

  const {
    signalId, source, symbol, timeframe, direction, confidence, generatedAt,
    expiresAt, strategyId, strategyVersion, riskFraction, stopLossPct, rationale,
    dataSnapshotRef,
  } = input;

  if (
    !isNonEmptyString(signalId, 128) ||
    !isNonEmptyString(source, 32) ||
    !isNonEmptyString(symbol, 20) ||
    !isNonEmptyString(timeframe, 12) ||
    !isNonEmptyString(strategyId, 128) ||
    !isNonEmptyString(strategyVersion, 64) ||
    !isNonEmptyString(rationale, 1000) ||
    !isIsoTimestamp(generatedAt) ||
    !isIsoTimestamp(expiresAt) ||
    !['LONG', 'SHORT', 'FLAT'].includes(String(direction)) ||
    typeof confidence !== 'number' || !Number.isFinite(confidence) || confidence < 0 || confidence > 1 ||
    typeof riskFraction !== 'number' || !Number.isFinite(riskFraction) || riskFraction < 0 ||
    typeof stopLossPct !== 'number' || !Number.isFinite(stopLossPct) || stopLossPct < 0 ||
    (dataSnapshotRef !== undefined && !isNonEmptyString(dataSnapshotRef, 256))
  ) {
    return null;
  }

  return {
    signalId: signalId.trim(),
    source: source as FrameworkSource,
    symbol: symbol.trim().toUpperCase(),
    timeframe: timeframe.trim(),
    direction: direction as SignalDirection,
    confidence,
    generatedAt,
    expiresAt,
    strategyId: strategyId.trim(),
    strategyVersion: strategyVersion.trim(),
    riskFraction,
    stopLossPct,
    rationale: rationale.trim(),
    ...(typeof dataSnapshotRef === 'string' ? { dataSnapshotRef: dataSnapshotRef.trim() } : {}),
  };
}

/**
 * Validates research-framework proposals before they can become PAPER intents.
 * This gate never places orders and does not modify any existing paper ledger.
 */
export class FrameworkSignalGate {
  private readonly seenIds = new Map<string, number>();
  private readonly now: () => number;
  private readonly maxAgeMs: number;
  private readonly maxFutureSkewMs: number;
  private readonly maxRiskFraction: number;
  private readonly maxRememberedIds: number;

  constructor(private readonly options: SignalGateOptions) {
    this.now = options.now ?? Date.now;
    this.maxAgeMs = options.maxAgeMs ?? DEFAULT_MAX_AGE_MS;
    this.maxFutureSkewMs = options.maxFutureSkewMs ?? DEFAULT_MAX_FUTURE_SKEW_MS;
    this.maxRiskFraction = options.maxRiskFraction ?? DEFAULT_MAX_RISK_FRACTION;
    this.maxRememberedIds = options.maxRememberedIds ?? 10_000;
  }

  evaluate(input: unknown): SignalGateResult {
    const signal = parseFrameworkSignal(input);
    if (!signal) return reject('INVALID_SCHEMA', 'Signal fields are missing or invalid.');

    if (!(FRAMEWORK_SOURCES as readonly string[]).includes(signal.source)) {
      return reject('UNSUPPORTED_SOURCE', 'Signal source is not one of the registered research frameworks.');
    }

    if (!/^[A-Z0-9]{2,15}USDT$/.test(signal.symbol) || !this.options.supportedSymbols.has(signal.symbol)) {
      return reject('UNSUPPORTED_SYMBOL', `${signal.symbol} is not in the verified Binance Spot USDT symbol allowlist.`);
    }

    const now = this.now();
    const generated = Date.parse(signal.generatedAt);
    const expires = Date.parse(signal.expiresAt);

    if (generated > now + this.maxFutureSkewMs) {
      return reject('FUTURE_SIGNAL', 'Signal timestamp is too far in the future.');
    }
    if (now - generated > this.maxAgeMs) {
      return reject('STALE_SIGNAL', 'Signal is older than the permitted freshness window.');
    }
    if (expires <= now) {
      return reject('EXPIRED_SIGNAL', 'Signal has expired.');
    }
    if (expires <= generated || expires - generated > 24 * 60 * 60_000) {
      return reject('INVALID_EXPIRY', 'Expiry must follow generation and be no more than 24 hours later.');
    }

    if (
      signal.riskFraction > this.maxRiskFraction ||
      signal.stopLossPct > 25 ||
      (signal.direction === 'FLAT' && signal.riskFraction !== 0)
    ) {
      return reject('RISK_LIMIT', 'Signal exceeds the PAPER risk policy.');
    }

    const duplicateKey = `${signal.source}:${signal.signalId}`;
    if (this.seenIds.has(duplicateKey)) {
      return reject('DUPLICATE_SIGNAL', 'This framework signal ID has already been processed.');
    }

    this.seenIds.set(duplicateKey, now);
    while (this.seenIds.size > this.maxRememberedIds) {
      const oldest = this.seenIds.keys().next().value;
      if (oldest === undefined) break;
      this.seenIds.delete(oldest);
    }

    return { accepted: true, signal };
  }

  get rememberedSignalCount(): number {
    return this.seenIds.size;
  }
}
