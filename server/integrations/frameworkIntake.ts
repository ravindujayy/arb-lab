import {
  FrameworkSignalGate,
  FRAMEWORK_SOURCES,
  type FrameworkSignal,
  type FrameworkSource,
  type SignalGateResult,
} from './frameworkSignals.ts';

const EXCHANGE_INFO_URL = 'https://api.binance.com/api/v3/exchangeInfo';
const CACHE_TTL_MS = 10 * 60_000;
const MAX_HISTORY = 500;
const supportedSymbols = new Set<string>();
const gate = new FrameworkSignalGate({ supportedSymbols });
const acceptedSignals: Array<{ acceptedAt: string; signal: FrameworkSignal }> = [];

let symbolCache: { symbols: Set<string>; expiresAt: number } | null = null;

export async function getBinanceSpotUsdtSymbols(now = Date.now()): Promise<Set<string>> {
  if (symbolCache && symbolCache.expiresAt > now) return new Set(symbolCache.symbols);

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8_000);
  try {
    const response = await fetch(EXCHANGE_INFO_URL, {
      signal: controller.signal,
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
  } finally {
    clearTimeout(timeout);
  }
}

export function getFrameworkIntegrationStatus() {
  return {
    executionMode: 'PAPER_ONLY',
    liveTradingEnabled: false,
    orderSubmissionEnabled: false,
    walletConnectionsEnabled: false,
    symbolSource: 'Binance Spot exchangeInfo',
    frameworks: FRAMEWORK_SOURCES.map((source: FrameworkSource) => ({
      source,
      connected: false,
      status: 'AWAITING_ADAPTER',
    })),
    acceptedSignalCount: acceptedSignals.length,
    historyLimit: MAX_HISTORY,
    verifiedSpotUsdtSymbolCount: supportedSymbols.size,
  };
}

export async function intakeFrameworkSignal(input: unknown): Promise<SignalGateResult> {
  await getBinanceSpotUsdtSymbols();
  const result = gate.evaluate(input);

  if (result.accepted) {
    acceptedSignals.unshift({ acceptedAt: new Date().toISOString(), signal: result.signal });
    if (acceptedSignals.length > MAX_HISTORY) acceptedSignals.length = MAX_HISTORY;
  }
  return result;
}

export function getAcceptedFrameworkSignals() {
  return acceptedSignals.map((entry) => ({ ...entry, signal: { ...entry.signal } }));
}
