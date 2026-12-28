import {
  FrameworkSignalGate,
  FRAMEWORK_SOURCES,
  type FrameworkSignal,
  type FrameworkSource,
  type SignalGateResult,
} from './frameworkSignals.ts';
import { getFrameworkAdapterConfig } from './frameworkAdapters.ts';
import { FrameworkPaperStore } from './frameworkPaperStore.ts';

const EXCHANGE_INFO_URL = 'https://api.binance.com/api/v3/exchangeInfo';
const CACHE_TTL_MS = 10 * 60_000;
const MAX_HISTORY = 500;
const supportedSymbols = new Set<string>();
const gate = new FrameworkSignalGate({ supportedSymbols });
const paperStore = new FrameworkPaperStore();
const acceptedSignals: Array<{ acceptedAt: string; signal: FrameworkSignal; paperExecution: unknown }> = [];

let symbolCache: { symbols: Set<string>; expiresAt: number } | null = null;

export async function getBinanceSpotUsdtSymbols(now = Date.now()): Promise<Set<string>> {
  if (symbolCache && symbolCache.expiresAt > now) return new Set(symbolCache.symbols);

  const response = await fetch(EXCHANGE_INFO_URL, {
    signal: AbortSignal.timeout(8_000),
    headers: { Accept: 'application/json' },
  });
  if (!response.ok) throw new Error(`Binance Spot exchangeInfo returned HTTP ${response.status}`);

  const payload = await response.json() as {
    symbols?: Array<{ symbol?: string; status?: string; quoteAsset?: string; isSpotTradingAllowed?: boolean }>;
  };
  if (!Array.isArray(payload.symbols)) throw new Error('Binance Spot exchangeInfo response was invalid.');

  const symbols = new Set(
    payload.symbols
      .filter((item) =>
        item.status === 'TRADING' &&
        item.quoteAsset === 'USDT' &&
        item.isSpotTradingAllowed !== false &&
        typeof item.symbol === 'string'
      )
      .map((item) => item.symbol as string)
  );
  symbolCache = { symbols, expiresAt: now + CACHE_TTL_MS };
  supportedSymbols.clear();
  for (const symbol of symbols) supportedSymbols.add(symbol);
  return new Set(symbols);
}

export function getFrameworkIntegrationStatus() {
  return {
    executionMode: 'PAPER_ONLY',
    liveTradingEnabled: false,
    orderSubmissionEnabled: false,
    walletConnectionsEnabled: false,
    symbolSource: 'Binance Spot exchangeInfo',
    frameworks: getFrameworkAdapterConfig(),
    acceptedSignalCount: acceptedSignals.length,
    historyLimit: MAX_HISTORY,
    verifiedSpotUsdtSymbolCount: supportedSymbols.size,
    paper: paperStore.getState(),
  };
}

export async function intakeFrameworkSignal(input: unknown): Promise<{ gate: SignalGateResult; paperExecution?: unknown }> {
  await getBinanceSpotUsdtSymbols();
  const result = gate.evaluate(input);
  if (!result.accepted) return { gate: result };

  let paperExecution: unknown;
  try {
    paperExecution = await paperStore.processSignal(result.signal);
  } catch (error) {
    paperExecution = {
      executed: false,
      code: 'PAPER_EXECUTION_ERROR',
      reason: error instanceof Error ? error.message : String(error),
    };
  }
  acceptedSignals.unshift({ acceptedAt: new Date().toISOString(), signal: result.signal, paperExecution });
  if (acceptedSignals.length > MAX_HISTORY) acceptedSignals.length = MAX_HISTORY;
  return { gate: result, paperExecution };
}

export function getAcceptedFrameworkSignals() {
  return acceptedSignals.map((entry) => ({ ...entry, signal: { ...entry.signal } }));
}

export async function markFrameworkPaperToMarket() {
  return paperStore.markToMarket();
}

export function getFrameworkPaperState() {
  return paperStore.getState();
}

export function isFrameworkSource(value: unknown): value is FrameworkSource {
  return typeof value === 'string' && (FRAMEWORK_SOURCES as readonly string[]).includes(value);
}
