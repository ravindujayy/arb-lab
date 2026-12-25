import type {
  IndicatorPoint,
  IndicatorSnapshot,
  MarketKlinesResponse,
  OhlcvCandle,
} from '../../src/aiTypes.ts';

export function computeSMA(values: number[], period: number): Array<number | null> {
  const out: Array<number | null> = new Array(values.length).fill(null);
  if (period <= 0 || values.length < period) return out;
  let sum = 0;
  for (let i = 0; i < values.length; i++) {
    sum += values[i];
    if (i >= period) sum -= values[i - period];
    if (i >= period - 1) out[i] = sum / period;
  }
  return out;
}

export function computeEMA(values: number[], period: number): Array<number | null> {
  const out: Array<number | null> = new Array(values.length).fill(null);
  if (period <= 0 || values.length < period) return out;
  let seed = 0;
  for (let i = 0; i < period; i++) seed += values[i];
  let prev = seed / period;
  out[period - 1] = prev;
  const k = 2 / (period + 1);
  for (let i = period; i < values.length; i++) {
    prev = values[i] * k + prev * (1 - k);
    out[i] = prev;
  }
  return out;
}

export function computeRSI(values: number[], period = 14): Array<number | null> {
  const out: Array<number | null> = new Array(values.length).fill(null);
  if (period <= 0 || values.length <= period) return out;

  let avgGain = 0;
  let avgLoss = 0;
  for (let i = 1; i <= period; i++) {
    const change = values[i] - values[i - 1];
    if (change >= 0) avgGain += change;
    else avgLoss -= change;
  }
  avgGain /= period;
  avgLoss /= period;

  out[period] = avgLoss === 0 ? (avgGain === 0 ? 50 : 100) : 100 - 100 / (1 + avgGain / avgLoss);

  for (let i = period + 1; i < values.length; i++) {
    const change = values[i] - values[i - 1];
    const gain = change > 0 ? change : 0;
    const loss = change < 0 ? -change : 0;
    avgGain = (avgGain * (period - 1) + gain) / period;
    avgLoss = (avgLoss * (period - 1) + loss) / period;
    out[i] = avgLoss === 0 ? (avgGain === 0 ? 50 : 100) : 100 - 100 / (1 + avgGain / avgLoss);
  }
  return out;
}

export function computeMACD(
  values: number[],
  fastPeriod = 12,
  slowPeriod = 26,
  signalPeriod = 9
): {
  macd: Array<number | null>;
  signal: Array<number | null>;
  histogram: Array<number | null>;
} {
  const fast = computeEMA(values, fastPeriod);
  const slow = computeEMA(values, slowPeriod);
  const macd: Array<number | null> = new Array(values.length).fill(null);
  const validMacd: number[] = [];
  const validIndices: number[] = [];

  for (let i = 0; i < values.length; i++) {
    if (fast[i] !== null && slow[i] !== null) {
      const m = (fast[i] as number) - (slow[i] as number);
      macd[i] = m;
      validMacd.push(m);
      validIndices.push(i);
    }
  }

  const signalCompact = computeEMA(validMacd, signalPeriod);
  const signal: Array<number | null> = new Array(values.length).fill(null);
  const histogram: Array<number | null> = new Array(values.length).fill(null);

  for (let j = 0; j < validIndices.length; j++) {
    const idx = validIndices[j];
    const s = signalCompact[j];
    if (s !== null && macd[idx] !== null) {
      signal[idx] = s;
      histogram[idx] = (macd[idx] as number) - s;
    }
  }
  return { macd, signal, histogram };
}

export function computeTrueRange(candles: OhlcvCandle[]): number[] {
  const tr: number[] = new Array(candles.length).fill(0);
  for (let i = 0; i < candles.length; i++) {
    const c = candles[i];
    if (i === 0) {
      tr[i] = c.high - c.low;
    } else {
      const prevClose = candles[i - 1].close;
      tr[i] = Math.max(
        c.high - c.low,
        Math.abs(c.high - prevClose),
        Math.abs(c.low - prevClose)
      );
    }
  }
  return tr;
}

export function computeATR(candles: OhlcvCandle[], period = 14): Array<number | null> {
  const out: Array<number | null> = new Array(candles.length).fill(null);
  if (period <= 0 || candles.length < period) return out;
  const tr = computeTrueRange(candles);
  let seed = 0;
  for (let i = 0; i < period; i++) seed += tr[i];
  let prev = seed / period;
  out[period - 1] = prev;
  for (let i = period; i < candles.length; i++) {
    prev = (prev * (period - 1) + tr[i]) / period;
    out[i] = prev;
  }
  return out;
}

export function computeADX(
  candles: OhlcvCandle[],
  period = 14
): {
  adx: Array<number | null>;
  plusDi: Array<number | null>;
  minusDi: Array<number | null>;
} {
  const len = candles.length;
  const adx: Array<number | null> = new Array(len).fill(null);
  const plusDi: Array<number | null> = new Array(len).fill(null);
  const minusDi: Array<number | null> = new Array(len).fill(null);
  if (len < period * 2) return { adx, plusDi, minusDi };

  const tr = computeTrueRange(candles);
  const plusDm: number[] = new Array(len).fill(0);
  const minusDm: number[] = new Array(len).fill(0);

  for (let i = 1; i < len; i++) {
    const upMove = candles[i].high - candles[i - 1].high;
    const downMove = candles[i - 1].low - candles[i].low;
    plusDm[i] = upMove > downMove && upMove > 0 ? upMove : 0;
    minusDm[i] = downMove > upMove && downMove > 0 ? downMove : 0;
  }

  let smoothTr = 0;
  let smoothPlus = 0;
  let smoothMinus = 0;
  for (let i = 1; i <= period; i++) {
    smoothTr += tr[i];
    smoothPlus += plusDm[i];
    smoothMinus += minusDm[i];
  }

  const dxValues: number[] = [];
  const dxIndices: number[] = [];

  for (let i = period; i < len; i++) {
    if (i > period) {
      smoothTr = smoothTr - smoothTr / period + tr[i];
      smoothPlus = smoothPlus - smoothPlus / period + plusDm[i];
      smoothMinus = smoothMinus - smoothMinus / period + minusDm[i];
    }
    const pdi = smoothTr > 0 ? (100 * smoothPlus) / smoothTr : 0;
    const mdi = smoothTr > 0 ? (100 * smoothMinus) / smoothTr : 0;
    plusDi[i] = pdi;
    minusDi[i] = mdi;
    const sumDi = pdi + mdi;
    const dx = sumDi > 0 ? (100 * Math.abs(pdi - mdi)) / sumDi : 0;
    dxValues.push(dx);
    dxIndices.push(i);
  }

  if (dxValues.length >= period) {
    let seed = 0;
    for (let j = 0; j < period; j++) seed += dxValues[j];
    let prevAdx = seed / period;
    adx[dxIndices[period - 1]] = prevAdx;
    for (let j = period; j < dxValues.length; j++) {
      prevAdx = (prevAdx * (period - 1) + dxValues[j]) / period;
      adx[dxIndices[j]] = prevAdx;
    }
  }

  return { adx, plusDi, minusDi };
}

export function computeBollingerBands(
  values: number[],
  period = 20,
  stdDev = 2
): {
  upper: Array<number | null>;
  middle: Array<number | null>;
  lower: Array<number | null>;
  pctB: Array<number | null>;
} {
  const len = values.length;
  const upper: Array<number | null> = new Array(len).fill(null);
  const middle: Array<number | null> = new Array(len).fill(null);
  const lower: Array<number | null> = new Array(len).fill(null);
  const pctB: Array<number | null> = new Array(len).fill(null);

  if (period <= 0 || len < period) return { upper, middle, lower, pctB };

  for (let i = period - 1; i < len; i++) {
    let sum = 0;
    for (let j = i - period + 1; j <= i; j++) sum += values[j];
    const mean = sum / period;
    let sq = 0;
    for (let j = i - period + 1; j <= i; j++) {
      const diff = values[j] - mean;
      sq += diff * diff;
    }
    const sd = Math.sqrt(sq / period);
    const u = mean + stdDev * sd;
    const l = mean - stdDev * sd;
    middle[i] = mean;
    upper[i] = u;
    lower[i] = l;
    pctB[i] = u > l ? (values[i] - l) / (u - l) : 0.5;
  }

  return { upper, middle, lower, pctB };
}

export function computeSuperTrend(
  candles: OhlcvCandle[],
  period = 10,
  multiplier = 3
): {
  value: Array<number | null>;
  direction: Array<number | null>; // 1 = bullish, -1 = bearish
} {
  const len = candles.length;
  const value: Array<number | null> = new Array(len).fill(null);
  const direction: Array<number | null> = new Array(len).fill(null);
  const atr = computeATR(candles, period);

  let prevFinalUpper = 0;
  let prevFinalLower = 0;
  let prevDir = 1;
  let initialized = false;

  for (let i = 0; i < len; i++) {
    const a = atr[i];
    if (a === null) continue;
    const hl2 = (candles[i].high + candles[i].low) / 2;
    const basicUpper = hl2 + multiplier * a;
    const basicLower = hl2 - multiplier * a;

    if (!initialized) {
      prevFinalUpper = basicUpper;
      prevFinalLower = basicLower;
      prevDir = candles[i].close >= hl2 ? 1 : -1;
      initialized = true;
    } else {
      const prevClose = candles[i - 1].close;
      const finalUpper =
        basicUpper < prevFinalUpper || prevClose > prevFinalUpper
          ? basicUpper
          : prevFinalUpper;
      const finalLower =
        basicLower > prevFinalLower || prevClose < prevFinalLower
          ? basicLower
          : prevFinalLower;

      let dir = prevDir;
      if (prevDir === -1 && candles[i].close > prevFinalUpper) dir = 1;
      else if (prevDir === 1 && candles[i].close < prevFinalLower) dir = -1;

      prevFinalUpper = finalUpper;
      prevFinalLower = finalLower;
      prevDir = dir;
    }

    direction[i] = prevDir;
    value[i] = prevDir === 1 ? prevFinalLower : prevFinalUpper;
  }

  return { value, direction };
}

export function buildIndicatorSeries(candles: OhlcvCandle[]): IndicatorPoint[] {
  const closes = candles.map((c) => c.close);
  const volumes = candles.map((c) => c.volume);

  const sma20 = computeSMA(closes, 20);
  const ema20 = computeEMA(closes, 20);
  const ema50 = computeEMA(closes, 50);
  const ema200 = computeEMA(closes, 200);
  const rsi14 = computeRSI(closes, 14);
  const macdObj = computeMACD(closes, 12, 26, 9);
  const atr14 = computeATR(candles, 14);
  const adxObj = computeADX(candles, 14);
  const stObj = computeSuperTrend(candles, 10, 3);
  const bbObj = computeBollingerBands(closes, 20, 2);
  const volSma20 = computeSMA(volumes, 20);

  return candles.map((c, i) => ({
    time: c.openTime,
    open: c.open,
    high: c.high,
    low: c.low,
    close: c.close,
    volume: c.volume,
    sma20: sma20[i],
    ema20: ema20[i],
    ema50: ema50[i],
    ema200: ema200[i],
    rsi14: rsi14[i],
    macd: macdObj.macd[i],
    macdSignal: macdObj.signal[i],
    macdHist: macdObj.histogram[i],
    atr14: atr14[i],
    adx14: adxObj.adx[i],
    plusDi14: adxObj.plusDi[i],
    minusDi14: adxObj.minusDi[i],
    supertrend: stObj.value[i],
    supertrendDir: stObj.direction[i],
    bbUpper: bbObj.upper[i],
    bbMiddle: bbObj.middle[i],
    bbLower: bbObj.lower[i],
    bbPctB: bbObj.pctB[i],
    volumeSma20: volSma20[i],
    volumeRatio:
      volSma20[i] !== null && (volSma20[i] as number) > 0
        ? c.volume / (volSma20[i] as number)
        : null,
  }));
}

export function classifyMarketRegime(
  latest: IndicatorPoint | null
): {
  regime: IndicatorSnapshot['regime'];
  summary: string;
} {
  if (!latest || latest.atr14 === null || latest.close <= 0) {
    return { regime: 'UNKNOWN', summary: 'Insufficient candle data to classify market regime.' };
  }
  const atrPct = (latest.atr14 / latest.close) * 100;
  if (atrPct >= 3.5) {
    return {
      regime: 'HIGH_VOLATILITY',
      summary: `High volatility regime (ATR ${atrPct.toFixed(2)}% of price). Widen volatility stops and reduce position size.`,
    };
  }
  const adx = latest.adx14 ?? 0;
  const upStack =
    latest.ema20 !== null &&
    latest.ema50 !== null &&
    latest.close > latest.ema20 &&
    latest.ema20 > latest.ema50;
  const downStack =
    latest.ema20 !== null &&
    latest.ema50 !== null &&
    latest.close < latest.ema20 &&
    latest.ema20 < latest.ema50;

  if (adx >= 22 && (upStack || (latest.supertrendDir === 1 && (latest.plusDi14 ?? 0) > (latest.minusDi14 ?? 0)))) {
    return {
      regime: 'STRONG_UPTREND',
      summary: `Strong uptrend (ADX ${adx.toFixed(1)}, bullish structure${latest.rsi14 !== null ? `, RSI ${latest.rsi14.toFixed(1)}` : ''}).`,
    };
  }
  if (adx >= 22 && (downStack || (latest.supertrendDir === -1 && (latest.minusDi14 ?? 0) > (latest.plusDi14 ?? 0)))) {
    return {
      regime: 'STRONG_DOWNTREND',
      summary: `Strong downtrend (ADX ${adx.toFixed(1)}, bearish structure${latest.rsi14 !== null ? `, RSI ${latest.rsi14.toFixed(1)}` : ''}).`,
    };
  }
  if (atrPct <= 0.7 && adx < 20) {
    return {
      regime: 'LOW_VOLATILITY',
      summary: `Low volatility compression (ATR ${atrPct.toFixed(2)}%, ADX ${adx.toFixed(1)}). Breakout moves may expand sharply.`,
    };
  }
  return {
    regime: 'SIDEWAYS',
    summary: `Sideways / low-conviction market (ADX ${adx.toFixed(1)}, ATR ${atrPct.toFixed(2)}%). Trend-following signals face whipsaw risk.`,
  };
}

export function buildIndicatorSnapshot(klines: MarketKlinesResponse): IndicatorSnapshot {
  const series = buildIndicatorSeries(klines.candles);
  const latest = series.length > 0 ? series[series.length - 1] : null;
  const { regime, summary } = classifyMarketRegime(latest);
  return {
    symbol: klines.symbol,
    interval: klines.interval,
    source: klines.source,
    fetchedAt: klines.fetchedAt,
    latest,
    series,
    validation: klines.validation,
    regime,
    summary,
  };
}
