import { Router, type Request, type Response } from 'express';

const router = Router();
const ALLOWED_TIMEFRAMES = new Set(['1m','3m','5m','15m','30m','1h','2h','4h','1d']);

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
      res.json({ configured: false, ok: false, mode: 'RESEARCH_ONLY', capabilities: ['ccxt_public_market_data','riskfolio_cvar_allocation'] });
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

export default router;
