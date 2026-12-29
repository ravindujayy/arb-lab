import { auditMarketDataIntegrity } from '../integrations/marketDataIntegrity.ts';
import type {
  DataValidationReport,
  ExchangeSource,
  MarketInterval,
  MarketKlinesResponse,
  MarketTicker,
  OhlcvCandle,
} from '../../src/aiTypes.ts';

export const DEFAULT_SYMBOLS = ['BTCUSDT', 'ETHUSDT', 'SOLUSDT'] as const;

export const INTERVAL_MS: Record<MarketInterval, number> = {
  '1m': 60_000,
  '3m': 3 * 60_000,
  '5m': 5 * 60_000,
  '15m': 15 * 60_000,
  '1h': 60 * 60_000,
  '4h': 4 * 60 * 60_000,
  '1d': 24 * 60 * 60_000,
};

const BYBIT_INTERVAL: Record<MarketInterval, string> = {
  '1m': '1',
  '3m': '3',
  '5m': '5',
  '15m': '15',
  '1h': '60',
  '4h': '240',
  '1d': 'D',
};

const OKX_INTERVAL: Record<MarketInterval, string> = {
  '1m': '1m',
  '3m': '3m',
  '5m': '5m',
  '15m': '15m',
  '1h': '1H',
  '4h': '4H',
  '1d': '1D',
};

interface CacheEntry<T> {
  data: T;
  expiresAt: number;
}

const klineCache = new Map<string, CacheEntry<MarketKlinesResponse>>();
const tickerCache = new Map<string, CacheEntry<MarketTicker>>();

export function normalizeSymbol(raw: string): string {
  const cleaned = raw.trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (!cleaned || cleaned.length < 5 || cleaned.length > 20) {
    throw new Error(`Invalid market symbol: ${raw}`);
  }
  return cleaned;
}

function toOkxInstId(symbol: string): string {
  if (symbol.endsWith('USDT')) return `${symbol.slice(0, -4)}-USDT`;
  if (symbol.endsWith('USD')) return `${symbol.slice(0, -3)}-USD`;
  if (symbol.endsWith('USDC')) return `${symbol.slice(0, -4)}-USDC`;
  return symbol;
}

async function fetchJsonWithTimeout(url: string, timeoutMs = 8000): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: {
        Accept: 'application/json',
        'User-Agent': 'ArbLab-MarketData/1.0',
      },
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} from ${new URL(url).hostname}`);
    }
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

function isFinitePositive(n: number): boolean {
  return Number.isFinite(n) && n > 0;
}

export function validateCandles(
  rawCandles: OhlcvCandle[],
  interval: MarketInterval,
  nowMs = Date.now()
): { candles: OhlcvCandle[]; validation: DataValidationReport } {
  const expectedIntervalMs = INTERVAL_MS[interval];
  const warnings: string[] = [];
  let invalidCandleCount = 0;

  const validRaw: OhlcvCandle[] = [];
  for (const c of rawCandles) {
    if (
      !Number.isFinite(c.openTime) ||
      !isFinitePositive(c.open) ||
      !isFinitePositive(c.high) ||
      !isFinitePositive(c.low) ||
      !isFinitePositive(c.close) ||
      !Number.isFinite(c.volume) ||
      c.volume < 0 ||
      c.high < c.low
    ) {
      invalidCandleCount++;
      continue;
    }
    validRaw.push({
      ...c,
      closed: c.closeTime <= nowMs,
    });
  }

  validRaw.sort((a, b) => a.openTime - b.openTime);

  const deduped: OhlcvCandle[] = [];
  let duplicateCount = 0;
  for (const c of validRaw) {
    const prev = deduped[deduped.length - 1];
    if (prev && prev.openTime === c.openTime) {
      duplicateCount++;
      deduped[deduped.length - 1] = c;
    } else {
      deduped.push(c);
    }
  }

  let gapCount = 0;
  let missingIntervals = 0;
  for (let i = 1; i < deduped.length; i++) {
    const delta = deduped[i].openTime - deduped[i - 1].openTime;
    if (delta > expectedIntervalMs * 1.5) {
      gapCount++;
      missingIntervals += Math.max(1, Math.round(delta / expectedIntervalMs) - 1);
    }
  }

  const last = deduped[deduped.length - 1] ?? null;
  const first = deduped[0] ?? null;
  const ageMs = last ? Math.max(0, nowMs - last.closeTime) : Number.POSITIVE_INFINITY;
  const isStale = !last || ageMs > expectedIntervalMs * 2.5;

  if (invalidCandleCount > 0) {
    warnings.push(`Filtered ${invalidCandleCount} malformed candle(s).`);
  }
  if (duplicateCount > 0) {
    warnings.push(`Deduplicated ${duplicateCount} overlapping candle(s).`);
  }
  if (gapCount > 0) {
    warnings.push(
      `Detected ${gapCount} gap(s) (~${missingIntervals} missing ${interval} bar(s)).`
    );
  }
  if (isStale) {
    warnings.push('Market data appears stale relative to the expected candle interval.');
  }

  const closedCandles = deduped.filter((c) => c.closed).length;

  return {
    candles: deduped,
    validation: {
      totalCandles: deduped.length,
      closedCandles,
      gapCount,
      missingIntervals,
      duplicateCount,
      invalidCandleCount,
      firstTimestamp: first ? first.openTime : null,
      lastTimestamp: last ? last.openTime : null,
      ageMs: Number.isFinite(ageMs) ? ageMs : 0,
      isStale,
      expectedIntervalMs,
      warnings,
    },
  };
}

async function fetchBinanceKlines(
  symbol: string,
  interval: MarketInterval,
  limit: number,
  host: 'api.binance.com' | 'api.binance.us'
): Promise<OhlcvCandle[]> {
  const url = `https://${host}/api/v3/klines?symbol=${encodeURIComponent(symbol)}&interval=${encodeURIComponent(interval)}&limit=${limit}`;
  const data = await fetchJsonWithTimeout(url);
  if (!Array.isArray(data) || data.length === 0) {
    throw new Error(`${host} returned empty klines for ${symbol}`);
  }
  const nowMs = Date.now();
  return data.map((row: unknown) => {
    const arr = row as [number, string, string, string, string, string, number];
    const closeTime = Number(arr[6]);
    return {
      openTime: Number(arr[0]),
      open: Number(arr[1]),
      high: Number(arr[2]),
      low: Number(arr[3]),
      close: Number(arr[4]),
      volume: Number(arr[5]),
      closeTime,
      closed: closeTime <= nowMs,
    };
  });
}

async function fetchBybitKlines(
  symbol: string,
  interval: MarketInterval,
  limit: number
): Promise<OhlcvCandle[]> {
  const bybitInt = BYBIT_INTERVAL[interval];
  const capped = Math.min(limit, 1000);
  const url = `https://api.bybit.com/v5/market/kline?category=spot&symbol=${encodeURIComponent(symbol)}&interval=${bybitInt}&limit=${capped}`;
  const data = (await fetchJsonWithTimeout(url)) as {
    retCode?: number;
    result?: { list?: string[][] };
  };
  const list = data?.result?.list;
  if (!Array.isArray(list) || list.length === 0) {
    throw new Error(`Bybit returned empty klines for ${symbol}`);
  }
  const intervalMs = INTERVAL_MS[interval];
  const nowMs = Date.now();
  return list
    .map((row) => {
      const openTime = Number(row[0]);
      const closeTime = openTime + intervalMs - 1;
      return {
        openTime,
        open: Number(row[1]),
        high: Number(row[2]),
        low: Number(row[3]),
        close: Number(row[4]),
        volume: Number(row[5]),
        closeTime,
        closed: closeTime <= nowMs,
      };
    })
    .reverse();
}

async function fetchOkxKlines(
  symbol: string,
  interval: MarketInterval,
  limit: number
): Promise<OhlcvCandle[]> {
  const instId = toOkxInstId(symbol);
  const bar = OKX_INTERVAL[interval];
  const capped = Math.min(limit, 300);
  const url = `https://www.okx.com/api/v5/market/candles?instId=${encodeURIComponent(instId)}&bar=${bar}&limit=${capped}`;
  const data = (await fetchJsonWithTimeout(url)) as {
    data?: string[][];
  };
  const list = data?.data;
  if (!Array.isArray(list) || list.length === 0) {
    throw new Error(`OKX returned empty klines for ${symbol}`);
  }
  const intervalMs = INTERVAL_MS[interval];
  return list
    .map((row) => {
      const openTime = Number(row[0]);
      const closeTime = openTime + intervalMs - 1;
      return {
        openTime,
        open: Number(row[1]),
        high: Number(row[2]),
        low: Number(row[3]),
        close: Number(row[4]),
        volume: Number(row[5]),
        closeTime,
        closed: row[8] === '1' || closeTime <= Date.now(),
      };
    })
    .reverse();
}

export async function fetchMarketKlines(
  rawSymbol: string,
  interval: MarketInterval,
  rawLimit = 250,
  forceRefresh = false
): Promise<MarketKlinesResponse> {
  const symbol = normalizeSymbol(rawSymbol);
  const limit = Math.max(50, Math.min(1000, Math.floor(rawLimit)));
  const cacheKey = `${symbol}:${interval}:${limit}`;
  const nowMs = Date.now();

  if (!forceRefresh) {
    const cached = klineCache.get(cacheKey);
    if (cached && cached.expiresAt > nowMs) {
      return { ...cached.data, cached: true };
    }
  }

  const attempts: Array<{ source: ExchangeSource; fn: () => Promise<OhlcvCandle[]> }> = [
    { source: 'binance', fn: () => fetchBinanceKlines(symbol, interval, limit, 'api.binance.com') },
    { source: 'okx', fn: () => fetchOkxKlines(symbol, interval, limit) },
    { source: 'bybit', fn: () => fetchBybitKlines(symbol, interval, limit) },
    { source: 'binance_us', fn: () => fetchBinanceKlines(symbol, interval, limit, 'api.binance.us') },
  ];

  const errors: string[] = [];
  for (const attempt of attempts) {
    try {
      const raw = await attempt.fn();
      const fetchedAtMs = Date.now();
      const formingCandles = raw.filter((c) => !c.closed || c.closeTime > fetchedAtMs);
      const trailingFormingCandle = raw[raw.length - 1];
      if (formingCandles.some((c) => c !== trailingFormingCandle)) {
        errors.push(`${attempt.source}: an unfinished candle appeared before the latest row.`);
        continue;
      }
      // Exchanges commonly include the currently forming final bar; exclude it rather than
      // rejecting an otherwise valid completed-candle history.
      const completedRaw = raw.filter((c) => c.closed && c.closeTime <= fetchedAtMs);
      const integrity = auditMarketDataIntegrity(completedRaw, interval, fetchedAtMs, fetchedAtMs, {
        requireFresh: true, requireClosed: true, requireContiguous: true,
      });
      if (!integrity.accepted) {
        errors.push(`${attempt.source}: market-data integrity rejected: ${integrity.rejectionReasons.join(' ')}`);
        continue;
      }
      const { candles, validation } = validateCandles(completedRaw, interval, fetchedAtMs);
      if (candles.length < 20) {
        errors.push(`${attempt.source}: only ${candles.length} valid candles`);
        continue;
      }
      const first = candles[0];
      const last = candles[candles.length - 1];
      const changePct = first.open > 0 ? ((last.close - first.open) / first.open) * 100 : 0;

      const response: MarketKlinesResponse = {
        symbol,
        interval,
        source: attempt.source,
        marketType: 'spot',
        fetchedAt: nowMs,
        cached: false,
        candles,
        validation,
        lastPrice: last.close,
        changePct,
      };
      const ttlMs = interval === '1m' ? 12_000 : interval === '3m' ? 16_000 : interval === '5m' ? 20_000 : 30_000;
      klineCache.set(cacheKey, { data: response, expiresAt: nowMs + ttlMs });
      return response;
    } catch (err) {
      errors.push(`${attempt.source}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  throw new Error(`Failed to fetch real OHLCV data for ${symbol} ${interval}. ${errors.join(' | ')}`);
}

export async function fetchMarketTicker(
  rawSymbol: string,
  forceRefresh = false
): Promise<MarketTicker> {
  const symbol = normalizeSymbol(rawSymbol);
  const nowMs = Date.now();
  if (!forceRefresh) {
    const cached = tickerCache.get(symbol);
    if (cached && cached.expiresAt > nowMs) {
      return cached.data;
    }
  }

  const errors: string[] = [];

  try {
    const data = (await fetchJsonWithTimeout(
      `https://api.binance.com/api/v3/ticker/24hr?symbol=${encodeURIComponent(symbol)}`
    )) as Record<string, string>;
    const price = Number(data.lastPrice);
    if (isFinitePositive(price)) {
      const ticker: MarketTicker = {
        symbol,
        source: 'binance',
        marketType: 'spot',
        price,
        change24hPct: Number(data.priceChangePercent) || 0,
        high24h: Number(data.highPrice) || price,
        low24h: Number(data.lowPrice) || price,
        volume24h: Number(data.quoteVolume) || 0,
        fetchedAt: nowMs,
      };
      tickerCache.set(symbol, { data: ticker, expiresAt: nowMs + 10_000 });
      return ticker;
    }
  } catch (err) {
    errors.push(`binance: ${err instanceof Error ? err.message : String(err)}`);
  }

  try {
    const instId = toOkxInstId(symbol);
    const data = (await fetchJsonWithTimeout(
      `https://www.okx.com/api/v5/market/ticker?instId=${encodeURIComponent(instId)}`
    )) as { data?: Array<Record<string, string>> };
    const row = data?.data?.[0];
    if (row) {
      const price = Number(row.last);
      const open24h = Number(row.open24h);
      if (isFinitePositive(price)) {
        const ticker: MarketTicker = {
          symbol,
          source: 'okx',
          marketType: 'spot',
          price,
          change24hPct: open24h > 0 ? ((price - open24h) / open24h) * 100 : 0,
          high24h: Number(row.high24h) || price,
          low24h: Number(row.low24h) || price,
          volume24h: Number(row.volCcy24h) || 0,
          fetchedAt: nowMs,
        };
        tickerCache.set(symbol, { data: ticker, expiresAt: nowMs + 10_000 });
        return ticker;
      }
    }
  } catch (err) {
    errors.push(`okx: ${err instanceof Error ? err.message : String(err)}`);
  }

  try {
    const data = (await fetchJsonWithTimeout(
      `https://api.bybit.com/v5/market/tickers?category=spot&symbol=${encodeURIComponent(symbol)}`
    )) as { result?: { list?: Array<Record<string, string>> } };
    const row = data?.result?.list?.[0];
    if (row) {
      const price = Number(row.lastPrice);
      if (isFinitePositive(price)) {
        const ticker: MarketTicker = {
          symbol,
          source: 'bybit',
          marketType: 'spot',
          price,
          change24hPct: (Number(row.price24hPcnt) || 0) * 100,
          high24h: Number(row.highPrice24h) || price,
          low24h: Number(row.lowPrice24h) || price,
          volume24h: Number(row.turnover24h) || 0,
          fetchedAt: nowMs,
        };
        tickerCache.set(symbol, { data: ticker, expiresAt: nowMs + 10_000 });
        return ticker;
      }
    }
  } catch (err) {
    errors.push(`bybit: ${err instanceof Error ? err.message : String(err)}`);
  }

  throw new Error(`Failed to fetch real ticker for ${symbol}. ${errors.join(' | ')}`);
}
