import { timingSafeEqual } from 'node:crypto';
import { Router, type NextFunction, type Request, type Response } from 'express';

const router = Router();
router.use(requireQuantStackProxyKey);
const ALLOWED_TIMEFRAMES = new Set(['1m','3m','5m','15m','30m','1h','2h','4h','1d']);

export function isValidQuantStackProxyAuthorization(authorization: string | undefined, configuredKey: string | undefined): boolean {
  const expectedKey = configuredKey?.trim();
  if (!expectedKey || !authorization?.startsWith('Bearer ')) return false;
  const supplied = Buffer.from(authorization.slice(7), 'utf8');
  const expected = Buffer.from(expectedKey, 'utf8');
  return supplied.length === expected.length && timingSafeEqual(supplied, expected);
}

function requireQuantStackProxyKey(req: Request, res: Response, next: NextFunction): void {
  const configuredKey = process.env.QUANT_STACK_PROXY_API_KEY;
  if (!configuredKey?.trim()) {
    res.status(503).json({ ok: false, failClosed: true, error: 'Quant stack proxy authentication is not configured.' });
    return;
  }
  if (!isValidQuantStackProxyAuthorization(req.header('authorization'), configuredKey)) {
    res.status(401).json({ ok: false, error: 'Quant stack proxy authentication failed.' });
    return;
  }
  next();
}

function adapterBase(): URL | null {
  const raw = process.env.QUANT_STACK_ADAPTER_URL?.trim();
  if (!raw) return null;
  const url = new URL(raw);
  const local = ['localhost','127.0.0.1','::1'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(local && url.protocol === 'http:')) {
    throw new Error('QUANT_STACK_ADAPTER_URL must use HTTPS (HTTP only for loopback).');
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new Error('QUANT_STACK_ADAPTER_URL must not contain credentials, query strings or fragments.');
  }
  return url;
}

async function forward(path: string, body?: unknown): Promise<unknown> {
  const base = adapterBase();
  if (!base) throw new Error('Quant stack is not configured. Set QUANT_STACK_ADAPTER_URL.');
  const key = process.env.QUANT_STACK_ADAPTER_API_KEY?.trim();
  const response = await fetch(new URL(path, base.toString().replace(/\/$/, '') + '/'), {
    method: body === undefined ? 'GET' : 'POST',
    headers: {
      Accept: 'application/json',
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      ...(key ? { Authorization: `Bearer ${key}` } : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(30_000),
  });
  const raw = await response.text();
  let payload: unknown;
  try { payload = raw ? JSON.parse(raw) : {}; } catch { throw new Error('Quant stack returned invalid JSON.'); }
  if (!response.ok) {
    const detail = payload && typeof payload === 'object' && 'detail' in payload
      ? String((payload as { detail: unknown }).detail)
      : `HTTP ${response.status}`;
    throw new Error(detail);
  }
  return payload;
}

router.get('/status', async (_req: Request, res: Response) => {
  try {
    const configured = Boolean(adapterBase());
    if (!configured) {
      res.json({ configured: false, ok: false, mode: 'RESEARCH_ONLY', capabilities: ['ccxt_public_market_data','riskfolio_cvar_allocation','pairs_trading_backtest'] });
      return;
    }
    const health = await forward('/health') as Record<string, unknown>;
    res.json({ configured: true, ...health, mode: 'RESEARCH_ONLY' });
  } catch (error) {
    res.status(503).json({ configured: Boolean(process.env.QUANT_STACK_ADAPTER_URL), ok: false, failClosed: true, error: error instanceof Error ? error.message : String(error) });
  }
});

router.post('/market/snapshot', async (req: Request, res: Response) => {
  try {
    const exchange = String(req.body?.exchange || 'binance').toLowerCase();
    const symbol = String(req.body?.symbol || '').trim().toUpperCase();
    const timeframe = String(req.body?.timeframe || '1h');
    const limit = Number(req.body?.limit ?? 500);
    if (!/^[A-Z0-9]{2,20}\/[A-Z0-9]{2,20}(?::[A-Z0-9]{2,20})?$/.test(symbol) ||
        !['binance','bybit','okx','kraken'].includes(exchange) ||
        !ALLOWED_TIMEFRAMES.has(timeframe) || !Number.isInteger(limit) || limit < 50 || limit > 2000) {
      res.status(400).json({ ok: false, error: 'Invalid exchange, CCXT unified symbol, timeframe or candle limit.' });
      return;
    }
    res.json(await forward('/v1/market/snapshot', { exchange, symbol, timeframe, limit }));
  } catch (error) {
    res.status(503).json({ ok: false, mode: 'RESEARCH_ONLY', failClosed: true, error: error instanceof Error ? error.message : String(error) });
  }
});

router.post('/portfolio/optimize', async (req: Request, res: Response) => {
  try {
    const returns = req.body?.returns;
    if (!returns || typeof returns !== 'object' || Array.isArray(returns)) {
      res.status(400).json({ ok: false, error: 'returns must be an object mapping asset names to aligned simple-return arrays.' });
      return;
    }
    const riskMeasure = req.body?.riskMeasure === undefined ? 'CVaR' : String(req.body.riskMeasure);
    const minimumObservations = Number(req.body?.minimumObservations ?? 60);
    if (riskMeasure !== 'CVaR' || !Number.isInteger(minimumObservations) || minimumObservations < 30 || minimumObservations > 5000) {
      res.status(400).json({ ok: false, error: 'Only CVaR minimum-risk optimization is currently enabled.' });
      return;
    }
    res.json(await forward('/v1/portfolio/optimize', { returns, risk_measure: 'CVaR', minimum_observations: minimumObservations }));
  } catch (error) {
    res.status(503).json({ ok: false, mode: 'RESEARCH_ONLY', failClosed: true, error: error instanceof Error ? error.message : String(error) });
  }
});


router.post('/strategies/pairs-backtest', async (req: Request, res: Response) => {
  try {
    const body = req.body ?? {};
    const pricesA = body.pricesA;
    const pricesB = body.pricesB;
    const assetA = String(body.assetA || '').trim().toUpperCase();
    const assetB = String(body.assetB || '').trim().toUpperCase();
    if (!/^[A-Z0-9/-]{2,24}$/.test(assetA) || !/^[A-Z0-9/-]{2,24}$/.test(assetB) ||
        assetA === assetB || !Array.isArray(pricesA) || !Array.isArray(pricesB) ||
        pricesA.length !== pricesB.length || pricesA.length < 120 || pricesA.length > 5000 ||
        !pricesA.every((value: unknown) => typeof value === 'number' && Number.isFinite(value) && value > 0) ||
        !pricesB.every((value: unknown) => typeof value === 'number' && Number.isFinite(value) && value > 0)) {
      res.status(400).json({ ok: false, error: 'Provide two different assets and aligned positive price arrays containing 120 to 5,000 observations.' });
      return;
    }
    const timeframe = String(body.timeframe || '1h');
    const lookback = Number(body.lookback ?? 120);
    const entryZ = Number(body.entryZ ?? 2);
    const exitZ = Number(body.exitZ ?? 0.25);
    const stopZ = Number(body.stopZ ?? 4);
    const feeBps = Number(body.feeBps ?? 5);
    const slippageBps = Number(body.slippageBps ?? 3);
    const borrowBpsPerDay = Number(body.borrowBpsPerDay ?? 2);
    const pairUniverseSize = Number(body.pairUniverseSize ?? 1);
    if (!['5m','15m','30m','1h','2h','4h','1d'].includes(timeframe) ||
        !Number.isInteger(lookback) || lookback < 30 || lookback > 500 ||
        ![entryZ,exitZ,stopZ,feeBps,slippageBps,borrowBpsPerDay].every(Number.isFinite) ||
        entryZ < 0.5 || entryZ > 5 || exitZ < 0 || exitZ >= entryZ ||
        stopZ <= entryZ || stopZ > 8 || feeBps < 0 || feeBps > 100 ||
        slippageBps < 0 || slippageBps > 100 || borrowBpsPerDay < 0 || borrowBpsPerDay > 500 ||
        !Number.isInteger(pairUniverseSize) || pairUniverseSize < 1 || pairUniverseSize > 1000) {
      res.status(400).json({ ok: false, error: 'Invalid timeframe, lookback, z-score thresholds or cost assumptions.' });
      return;
    }
    res.json(await forward('/v1/strategies/pairs-backtest', {
      asset_a: assetA, asset_b: assetB, prices_a: pricesA, prices_b: pricesB,
      timeframe, lookback, entry_z: entryZ, exit_z: exitZ, stop_z: stopZ,
      fee_bps: feeBps, slippage_bps: slippageBps, borrow_bps_per_day: borrowBpsPerDay,
      pair_universe_size: pairUniverseSize,
    }));
  } catch (error) {
    res.status(503).json({ ok: false, mode: 'BACKTEST_RESEARCH_ONLY', failClosed: true, error: error instanceof Error ? error.message : String(error) });
  }
});

export default router;
