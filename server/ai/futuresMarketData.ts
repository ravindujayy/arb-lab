import type {
  ExchangeSource,
  MarketInstrumentType,
  MarketInterval,
  MarketKlinesResponse,
  MarketTicker,
  OhlcvCandle,
} from '../../src/aiTypes.ts';
import { INTERVAL_MS, normalizeSymbol, validateCandles } from './marketData.ts';

export type FuturesFundingStatus = 'AVAILABLE' | 'PARTIAL' | 'UNAVAILABLE';

export interface HistoricalFundingRate {
  fundingTime: number;
  fundingRate: number; // Decimal rate per 8h settlement (e.g. 0.0001 = 1 bp = 0.01%)
  source: ExchangeSource;
}

export interface FuturesKlinesResponse extends MarketKlinesResponse {
  marketType: 'usd_m_perpetual';
  contractSymbol: string;
  fundingHistory: HistoricalFundingRate[];
  fundingHistoryStatus: FuturesFundingStatus;
  fundingHistoryNote: string;
}

export interface FuturesTicker extends MarketTicker {
  marketType: 'usd_m_perpetual';
  contractSymbol: string;
}

export interface FuturesAdapterOptions {
  forceRefresh?: boolean;
  fetchJsonFn?: (url: string, timeoutMs?: number) => Promise<unknown>;
  nowMs?: number;
  startTimeMs?: number;
  endTimeMs?: number;
}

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

const futuresKlineCache = new Map<string, CacheEntry<FuturesKlinesResponse>>();
const futuresTickerCache = new Map<string, CacheEntry<FuturesTicker>>();

export function toOkxSwapInstId(symbol: string): string {
  const norm = normalizeSymbol(symbol);
  if (norm.endsWith('USDT')) return `${norm.slice(0, -4)}-USDT-SWAP`;
  if (norm.endsWith('USDC')) return `${norm.slice(0, -4)}-USDC-SWAP`;
  return `${norm}-SWAP`;
}

function isFinitePositive(n: number): boolean {
  return Number.isFinite(n) && n > 0;
}

export function assertPerpetualMarketData(
  marketType: MarketInstrumentType | undefined,
  context: string
): void {
  if (marketType !== 'usd_m_perpetual') {
    throw new Error(
      `Market-type integrity violation in ${context}: expected "usd_m_perpetual" futures data, received "${marketType ?? 'unspecified'}". Spot data cannot enter a USD-M perpetual futures backtest.`
    );
  }
}

async function defaultFetchJsonWithTimeout(url: string, timeoutMs = 8000): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: {
        Accept: 'application/json',
        'User-Agent': 'ArbLab-FuturesMarketData/1.0',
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

async function fetchBinanceFuturesKlines(
  symbol: string,
  interval: MarketInterval,
  limit: number,
  fetchJson: (url: string, timeoutMs?: number) => Promise<unknown>,
  nowMs: number,
  startTimeMs?: number,
  endTimeMs?: number
): Promise<OhlcvCandle[]> {
  const qs = new URLSearchParams({
    symbol,
    interval,
    limit: String(limit),
  });
  if (startTimeMs !== undefined) qs.set('startTime', String(Math.floor(startTimeMs)));
  if (endTimeMs !== undefined) qs.set('endTime', String(Math.floor(endTimeMs)));
  const url = `https://fapi.binance.com/fapi/v1/klines?${qs.toString()}`;
  const data = await fetchJson(url);
  if (!Array.isArray(data) || data.length === 0) {
    throw new Error(`Binance USD-M futures returned empty klines for ${symbol}`);
  }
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

async function fetchBybitLinearKlines(
  symbol: string,
  interval: MarketInterval,
  limit: number,
  fetchJson: (url: string, timeoutMs?: number) => Promise<unknown>,
  nowMs: number,
  startTimeMs?: number,
  endTimeMs?: number
): Promise<OhlcvCandle[]> {
  const qs = new URLSearchParams({
    category: 'linear',
    symbol,
    interval: BYBIT_INTERVAL[interval],
    limit: String(Math.min(limit, 1000)),
  });
  if (startTimeMs !== undefined) qs.set('start', String(Math.floor(startTimeMs)));
  if (endTimeMs !== undefined) qs.set('end', String(Math.floor(endTimeMs)));
  const url = `https://api.bybit.com/v5/market/kline?${qs.toString()}`;
  const data = (await fetchJson(url)) as {
    retCode?: number;
    result?: { list?: string[][] };
  };
  const list = data?.result?.list;
  if (!Array.isArray(list) || list.length === 0) {
    throw new Error(`Bybit linear perpetual returned empty klines for ${symbol}`);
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
        closed: closeTime <= nowMs,
      };
    })
    .reverse();
}

async function fetchOkxSwapKlines(
  symbol: string,
  interval: MarketInterval,
  limit: number,
  fetchJson: (url: string, timeoutMs?: number) => Promise<unknown>,
  nowMs: number
): Promise<{ candles: OhlcvCandle[]; contractSymbol: string }> {
  const instId = toOkxSwapInstId(symbol);
  const qs = new URLSearchParams({
    instId,
    bar: OKX_INTERVAL[interval],
    limit: String(Math.min(limit, 300)),
  });
  const url = `https://www.okx.com/api/v5/market/candles?${qs.toString()}`;
  const data = (await fetchJson(url)) as {
    data?: string[][];
  };
  const list = data?.data;
  if (!Array.isArray(list) || list.length === 0) {
    throw new Error(`OKX swap returned empty klines for ${instId}`);
  }
  const intervalMs = INTERVAL_MS[interval];
  const candles = list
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
        closed: row[8] === '1' || closeTime <= nowMs,
      };
    })
    .reverse();
  return { candles, contractSymbol: instId };
}

async function resolveFundingIntervalMs(
  symbol: string,
  source: ExchangeSource,
  fetchJson: (url: string, timeoutMs?: number) => Promise<unknown>
): Promise<number | null> {
  if (source === 'binance') {
    const data = await fetchJson('https://fapi.binance.com/fapi/v1/fundingInfo') as Array<{
      symbol?: string; fundingIntervalHours?: number;
    }>;
    if (!Array.isArray(data)) return null;
    const adjusted = data.find((row) => row.symbol === symbol);
    const hours = adjusted?.fundingIntervalHours ?? 8;
    return Number.isFinite(hours) && hours > 0 ? hours * 60 * 60 * 1000 : null;
  }
  if (source === 'bybit') {
    const qs = new URLSearchParams({ category: 'linear', symbol });
    const data = await fetchJson(`https://api.bybit.com/v5/market/instruments-info?${qs.toString()}`) as {
      retCode?: number; result?: { list?: Array<{ fundingInterval?: number | string }> };
    };
    if (data?.retCode !== undefined && data.retCode !== 0) return null;
    const minutes = Number(data?.result?.list?.[0]?.fundingInterval);
    return Number.isFinite(minutes) && minutes > 0 ? minutes * 60 * 1000 : null;
  }
  const instId = toOkxSwapInstId(symbol);
  const data = await fetchJson(
    `https://www.okx.com/api/v5/public/funding-rate?instId=${encodeURIComponent(instId)}`
  ) as { code?: string; data?: Array<{ fundingTime?: string; nextFundingTime?: string }> };
  if (data?.code !== undefined && data.code !== '0') return null;
  const row = data?.data?.[0];
  const interval = Number(row?.nextFundingTime) - Number(row?.fundingTime);
  return Number.isFinite(interval) && interval > 0 ? interval : null;
}

export async function fetchFuturesFundingHistory(
  rawSymbol: string,
  preferredSource?: ExchangeSource,
  options: {
    startTimeMs?: number;
    endTimeMs?: number;
    limit?: number;
    fetchJsonFn?: (url: string, timeoutMs?: number) => Promise<unknown>;
  } = {}
): Promise<{
  rates: HistoricalFundingRate[];
  status: FuturesFundingStatus;
  note: string;
}> {
  const symbol = normalizeSymbol(rawSymbol);
  const fetchJson = options.fetchJsonFn ?? defaultFetchJsonWithTimeout;
  const pageSize = Math.max(10, Math.min(200, Math.floor(options.limit ?? 100)));
  const hasWindow = Number.isFinite(options.startTimeMs) && Number.isFinite(options.endTimeMs);
  const requestedStart = options.startTimeMs;
  const requestedEnd = options.endTimeMs;
  if (requestedStart !== undefined && requestedEnd !== undefined && requestedStart > requestedEnd) {
    return { rates: [], status: 'UNAVAILABLE', note: 'Invalid funding history window: startTimeMs is after endTimeMs.' };
  }

  const order: ExchangeSource[] = preferredSource
    ? [preferredSource, ...(['binance', 'bybit', 'okx'] as ExchangeSource[]).filter((s) => s !== preferredSource)]
    : ['binance', 'bybit', 'okx'];
  const errors: string[] = [];
  let bestPartial: HistoricalFundingRate[] = [];

  const queryEnd = requestedEnd;

  for (const src of order) {
    try {
      // Use the exchange's symbol-specific settlement interval. If unavailable,
      // this source cannot prove complete requested-window coverage.
      const coverageToleranceMs = await resolveFundingIntervalMs(symbol, src, fetchJson);
      if (coverageToleranceMs === null) {
        throw new Error('symbol-specific funding interval could not be established');
      }
      const queryStart = requestedStart === undefined
        ? undefined
        : Math.max(0, requestedStart - coverageToleranceMs);
      const collected: HistoricalFundingRate[] = [];
      let reachedStart = false;
      let reachedEnd = false;
      let exhausted = false;
      let cursor: number | undefined;
      let page = 0;
      const maxPages = 100;

      while (page < maxPages) {
        page += 1;
        let pageRates: HistoricalFundingRate[] = [];
        let pageLength = 0;

        if (src === 'binance') {
          const qs = new URLSearchParams({ symbol, limit: String(Math.min(1000, pageSize)) });
          if (cursor !== undefined) qs.set('startTime', String(cursor));
          else if (queryStart !== undefined) qs.set('startTime', String(Math.floor(queryStart)));
          if (queryEnd !== undefined) qs.set('endTime', String(Math.floor(queryEnd)));
          const data = await fetchJson(`https://fapi.binance.com/fapi/v1/fundingRate?${qs.toString()}`) as Array<{ fundingTime: number; fundingRate: string }>;
          if (!Array.isArray(data)) throw new Error('invalid Binance funding response');
          pageLength = data.length;
          pageRates = data.map((r) => ({
            fundingTime: Number(r.fundingTime),
            fundingRate: Number(r.fundingRate),
            source: 'binance' as ExchangeSource,
          })).filter((r) => Number.isFinite(r.fundingTime) && Number.isFinite(r.fundingRate));
          if (pageLength === 0 || pageLength < pageSize) exhausted = true;
          if (pageRates.length) {
            const last = Math.max(...pageRates.map((r) => r.fundingTime));
            if (queryEnd !== undefined && last >= queryEnd) reachedEnd = true;
            if (requestedStart !== undefined && last >= requestedStart - coverageToleranceMs) {
              // Continue until the returned window has also crossed its lower boundary.
            }
            cursor = last + 1;
            if (queryEnd !== undefined && last >= queryEnd) exhausted = true;
          }
        } else if (src === 'bybit') {
          const qs = new URLSearchParams({ category: 'linear', symbol, limit: String(Math.min(200, pageSize)) });
          if (queryStart !== undefined) qs.set('startTime', String(Math.floor(queryStart)));
          if (cursor !== undefined) qs.set('endTime', String(cursor));
          else if (queryEnd !== undefined) qs.set('endTime', String(Math.floor(queryEnd)));
          const data = await fetchJson(`https://api.bybit.com/v5/market/funding/history?${qs.toString()}`) as {
            retCode?: number; retMsg?: string;
            result?: { list?: Array<{ fundingRateTimestamp: string; fundingRate: string }> };
          };
          if (data?.retCode !== undefined && data.retCode !== 0) throw new Error(`Bybit retCode ${data.retCode}: ${data.retMsg ?? 'request failed'}`);
          const list = data?.result?.list;
          if (!Array.isArray(list)) throw new Error('invalid Bybit funding response');
          pageLength = list.length;
          pageRates = list.map((r) => ({
            fundingTime: Number(r.fundingRateTimestamp),
            fundingRate: Number(r.fundingRate),
            source: 'bybit' as ExchangeSource,
          })).filter((r) => Number.isFinite(r.fundingTime) && Number.isFinite(r.fundingRate));
          if (pageLength === 0 || pageLength < pageSize) exhausted = true;
          if (pageRates.length) {
            const oldest = Math.min(...pageRates.map((r) => r.fundingTime));
            const newest = Math.max(...pageRates.map((r) => r.fundingTime));
            if (queryEnd !== undefined && newest >= queryEnd - coverageToleranceMs) reachedEnd = true;
            cursor = oldest - 1;
            if (queryStart !== undefined && oldest <= queryStart) reachedStart = true;
            if (requestedStart === undefined) reachedStart = exhausted;
          }
        } else {
          const instId = toOkxSwapInstId(symbol);
          const qs = new URLSearchParams({ instId, limit: String(Math.min(400, pageSize)) });
          if (cursor !== undefined) qs.set('after', String(cursor));
          const data = await fetchJson(`https://www.okx.com/api/v5/public/funding-rate-history?${qs.toString()}`) as {
            code?: string; msg?: string; data?: Array<{ fundingTime: string; fundingRate: string; realizedRate?: string }>;
          };
          if (data?.code !== undefined && data.code !== '0') throw new Error(`OKX code ${data.code}: ${data.msg ?? 'request failed'}`);
          const list = data?.data;
          if (!Array.isArray(list)) throw new Error('invalid OKX funding response');
          pageLength = list.length;
          pageRates = list.map((r) => ({
            fundingTime: Number(r.fundingTime),
            fundingRate: Number(r.realizedRate),
            source: 'okx' as ExchangeSource,
          })).filter((r) => Number.isFinite(r.fundingTime) && Number.isFinite(r.fundingRate));
          if (pageLength === 0 || pageLength < pageSize) exhausted = true;
          if (pageRates.length) {
            const oldest = Math.min(...pageRates.map((r) => r.fundingTime));
            const newest = Math.max(...pageRates.map((r) => r.fundingTime));
            if (queryEnd !== undefined && newest >= queryEnd - coverageToleranceMs) reachedEnd = true;
            cursor = oldest - 1;
            if (queryStart !== undefined && oldest <= queryStart) reachedStart = true;
            if (requestedStart === undefined) reachedStart = exhausted;
          }
        }

        for (const rate of pageRates) {
          if (requestedStart !== undefined && rate.fundingTime < queryStart!) continue;
          if (requestedEnd !== undefined && rate.fundingTime > requestedEnd) continue;
          collected.push(rate);
        }

        if (src === 'binance') {
          if (pageRates.length) {
            const oldest = Math.min(...pageRates.map((r) => r.fundingTime));
            if (queryStart !== undefined && oldest <= queryStart + coverageToleranceMs) reachedStart = true;
            if (requestedStart === undefined) reachedStart = exhausted;
          } else if (exhausted) {
            reachedStart = queryStart === undefined;
          }
        }

        if (exhausted || (reachedStart && reachedEnd)) break;
        if (!pageRates.length || cursor === undefined) { exhausted = true; break; }
      }

      const unique = [...new Map(collected.map((r) => [r.fundingTime, r])).values()]
        .sort((a, b) => a.fundingTime - b.fundingTime);
      const first = unique[0]?.fundingTime;
      const last = unique[unique.length - 1]?.fundingTime;
      const startCovered = requestedStart === undefined
        ? exhausted
        : first !== undefined && first <= requestedStart + coverageToleranceMs;
      const endCovered = requestedEnd === undefined
        ? exhausted
        : last !== undefined && last >= requestedEnd - coverageToleranceMs;
      const maxObservedGapCovered = unique.every((rate, index) =>
        index === 0 || rate.fundingTime - unique[index - 1].fundingTime <= coverageToleranceMs
      );
      const complete = hasWindow && startCovered && endCovered && maxObservedGapCovered &&
        (exhausted || (reachedStart && reachedEnd));
      if (unique.length && complete) {
        return {
          rates: unique,
          status: 'AVAILABLE',
          note: `Loaded ${unique.length} historical funding settlements from ${src}; pagination and requested-window coverage checks passed.`,
        };
      }
      if (unique.length > bestPartial.length) bestPartial = unique;
      errors.push(`${src}: ${unique.length} records; complete coverage not established (start=${startCovered}, end=${endCovered}, exhausted=${exhausted})`);
    } catch (err) {
      errors.push(`${src}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  if (bestPartial.length) {
    return {
      rates: bestPartial,
      status: 'PARTIAL',
      note: `Funding history is partial; complete requested-window coverage could not be proven. ${errors.join(' | ')}. Duration-based fallback remains in use.`,
    };
  }
  return {
    rates: [],
    status: 'UNAVAILABLE',
    note: `Historical funding unavailable (${errors.join(' | ')}). Funding uses the configured fallback estimate only when explicitly disclosed.`,
  };
}

/**
 * Resolves the 8h perpetual funding rate at a given timestamp.
 * Strictly causal: selects only historical settlements with fundingTime <= timestampMs.
 * Never fabricates historical funding values.
 */
export function resolveFundingRate8hAtTime(
  fundingHistory: HistoricalFundingRate[] | undefined,
  timestampMs: number,
  fallbackRate8h: number
): { rate8h: number; isHistorical: boolean; source: 'historical' | 'estimated_fallback' } {
  if (fundingHistory && fundingHistory.length > 0) {
    let matched: HistoricalFundingRate | null = null;
    for (let i = fundingHistory.length - 1; i >= 0; i--) {
      if (fundingHistory[i].fundingTime <= timestampMs) {
        matched = fundingHistory[i];
        break;
      }
    }
    if (matched) {
      return { rate8h: matched.fundingRate, isHistorical: true, source: 'historical' };
    }
  }
  return { rate8h: fallbackRate8h, isHistorical: false, source: 'estimated_fallback' };
}

/**
 * Fetches USD-M Perpetual Futures OHLCV + real historical funding rates.
 * STRICT RULE: NEVER falls back to Spot endpoints. Throws if all futures feeds fail.
 */
export async function fetchFuturesKlines(
  rawSymbol: string,
  interval: MarketInterval,
  rawLimit = 250,
  options: FuturesAdapterOptions = {}
): Promise<FuturesKlinesResponse> {
  const symbol = normalizeSymbol(rawSymbol);
  const limit = Math.max(50, Math.min(1000, Math.floor(rawLimit)));
  const fetchJson = options.fetchJsonFn ?? defaultFetchJsonWithTimeout;
  const nowMs = options.nowMs ?? Date.now();
  const isCustomRange = options.startTimeMs !== undefined || options.endTimeMs !== undefined;
  const cacheKey = `${symbol}:${interval}:${limit}`;

  if (!options.forceRefresh && !options.fetchJsonFn && !isCustomRange) {
    const cached = futuresKlineCache.get(cacheKey);
    if (cached && cached.expiresAt > nowMs) {
      return { ...cached.data, cached: true };
    }
  }

  const attempts: Array<{
    source: ExchangeSource;
    fn: () => Promise<{ candles: OhlcvCandle[]; contractSymbol: string }>;
  }> = [
    {
      source: 'binance',
      fn: async () => ({
        candles: await fetchBinanceFuturesKlines(
          symbol,
          interval,
          limit,
          fetchJson,
          nowMs,
          options.startTimeMs,
          options.endTimeMs
        ),
        contractSymbol: symbol,
      }),
    },
    {
      source: 'bybit',
      fn: async () => ({
        candles: await fetchBybitLinearKlines(
          symbol,
          interval,
          limit,
          fetchJson,
          nowMs,
          options.startTimeMs,
          options.endTimeMs
        ),
        contractSymbol: symbol,
      }),
    },
    {
      source: 'okx',
      fn: () => fetchOkxSwapKlines(symbol, interval, limit, fetchJson, nowMs),
    },
  ];

  const errors: string[] = [];
  for (const attempt of attempts) {
    try {
      const { candles: raw, contractSymbol } = await attempt.fn();
      const { candles, validation } = validateCandles(raw, interval, nowMs);
      if (candles.length < 20) {
        errors.push(`${attempt.source}_futures: only ${candles.length} valid candles`);
        continue;
      }

      const first = candles[0];
      const last = candles[candles.length - 1];
      const funding = await fetchFuturesFundingHistory(symbol, attempt.source, {
        startTimeMs: Math.max(0, first.openTime - 8 * 60 * 60 * 1000),
        endTimeMs: last.closeTime,
        limit: 100,
        fetchJsonFn: fetchJson,
      });

      const changePct = first.open > 0 ? ((last.close - first.open) / first.open) * 100 : 0;
      const response: FuturesKlinesResponse = {
        symbol,
        contractSymbol,
        interval,
        source: attempt.source,
        marketType: 'usd_m_perpetual',
        fetchedAt: nowMs,
        cached: false,
        candles,
        validation,
        lastPrice: last.close,
        changePct,
        fundingHistory: funding.rates,
        fundingHistoryStatus: funding.status,
        fundingHistoryNote: funding.note,
      };

      if (!options.fetchJsonFn && !isCustomRange) {
        const ttlMs = interval === '1m' ? 12_000 : interval === '3m' ? 16_000 : interval === '5m' ? 20_000 : 30_000;
        futuresKlineCache.set(cacheKey, { data: response, expiresAt: nowMs + ttlMs });
      }
      return response;
    } catch (err) {
      errors.push(`${attempt.source}_futures: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  throw new Error(
    `Failed to fetch USD-M perpetual futures OHLCV for ${symbol} ${interval} (Spot fallback is disabled). ${errors.join(' | ')}`
  );
}

/**
 * Fetches USD-M Perpetual Futures live ticker. Never falls back to Spot endpoints.
 */
export async function fetchFuturesTicker(
  rawSymbol: string,
  forceRefresh = false,
  fetchJson: (url: string, timeoutMs?: number) => Promise<unknown> = defaultFetchJsonWithTimeout
): Promise<FuturesTicker> {
  const symbol = normalizeSymbol(rawSymbol);
  const nowMs = Date.now();
  if (!forceRefresh && fetchJson === defaultFetchJsonWithTimeout) {
    const cached = futuresTickerCache.get(symbol);
    if (cached && cached.expiresAt > nowMs) return cached.data;
  }

  const errors: string[] = [];

  try {
    const data = (await fetchJson(
      `https://fapi.binance.com/fapi/v1/ticker/24hr?symbol=${encodeURIComponent(symbol)}`
    )) as Record<string, string>;
    const price = Number(data.lastPrice);
    if (isFinitePositive(price)) {
      const ticker: FuturesTicker = {
        symbol,
        contractSymbol: symbol,
        source: 'binance',
        marketType: 'usd_m_perpetual',
        price,
        change24hPct: Number(data.priceChangePercent) || 0,
        high24h: Number(data.highPrice) || price,
        low24h: Number(data.lowPrice) || price,
        volume24h: Number(data.quoteVolume) || 0,
        fetchedAt: nowMs,
      };
      if (fetchJson === defaultFetchJsonWithTimeout) {
        futuresTickerCache.set(symbol, { data: ticker, expiresAt: nowMs + 10_000 });
      }
      return ticker;
    }
  } catch (err) {
    errors.push(`binance_futures: ${err instanceof Error ? err.message : String(err)}`);
  }

  try {
    const data = (await fetchJson(
      `https://api.bybit.com/v5/market/tickers?category=linear&symbol=${encodeURIComponent(symbol)}`
    )) as { result?: { list?: Array<Record<string, string>> } };
    const row = data?.result?.list?.[0];
    if (row) {
      const price = Number(row.lastPrice);
      if (isFinitePositive(price)) {
        const ticker: FuturesTicker = {
          symbol,
          contractSymbol: symbol,
          source: 'bybit',
          marketType: 'usd_m_perpetual',
          price,
          change24hPct: (Number(row.price24hPcnt) || 0) * 100,
          high24h: Number(row.highPrice24h) || price,
          low24h: Number(row.lowPrice24h) || price,
          volume24h: Number(row.turnover24h) || 0,
          fetchedAt: nowMs,
        };
        if (fetchJson === defaultFetchJsonWithTimeout) {
          futuresTickerCache.set(symbol, { data: ticker, expiresAt: nowMs + 10_000 });
        }
        return ticker;
      }
    }
  } catch (err) {
    errors.push(`bybit_futures: ${err instanceof Error ? err.message : String(err)}`);
  }

  try {
    const instId = toOkxSwapInstId(symbol);
    const data = (await fetchJson(
      `https://www.okx.com/api/v5/market/ticker?instId=${encodeURIComponent(instId)}`
    )) as { data?: Array<Record<string, string>> };
    const row = data?.data?.[0];
    if (row) {
      const price = Number(row.last);
      const open24h = Number(row.open24h);
      if (isFinitePositive(price)) {
        const ticker: FuturesTicker = {
          symbol,
          contractSymbol: instId,
          source: 'okx',
          marketType: 'usd_m_perpetual',
          price,
          change24hPct: open24h > 0 ? ((price - open24h) / open24h) * 100 : 0,
          high24h: Number(row.high24h) || price,
          low24h: Number(row.low24h) || price,
          volume24h: Number(row.volCcy24h) || 0,
          fetchedAt: nowMs,
        };
        if (fetchJson === defaultFetchJsonWithTimeout) {
          futuresTickerCache.set(symbol, { data: ticker, expiresAt: nowMs + 10_000 });
        }
        return ticker;
      }
    }
  } catch (err) {
    errors.push(`okx_futures: ${err instanceof Error ? err.message : String(err)}`);
  }

  throw new Error(
    `Failed to fetch USD-M perpetual futures ticker for ${symbol} (Spot fallback is disabled). ${errors.join(' | ')}`
  );
}
