import { FRAMEWORK_SOURCES, type FrameworkSignal, type FrameworkSource } from './frameworkSignals.ts';

const CONFIG: Record<FrameworkSource, { urlEnv: string; keyEnv: string; nativeName: string; role: string }> = {
  tradingagents: {
    urlEnv: 'TRADINGAGENTS_ADAPTER_URL',
    keyEnv: 'TRADINGAGENTS_ADAPTER_API_KEY',
    nativeName: 'TauricResearch/TradingAgents',
    role: 'multi-agent research and risk analysis',
  },
  'vibe-trading': {
    urlEnv: 'VIBE_TRADING_ADAPTER_URL',
    keyEnv: 'VIBE_TRADING_ADAPTER_API_KEY',
    nativeName: 'HKUDS/Vibe-Trading',
    role: 'research, strategy backtesting and paper-trading research',
  },
  autohedge: {
    urlEnv: 'AUTOHEDGE_ADAPTER_URL',
    keyEnv: 'AUTOHEDGE_ADAPTER_API_KEY',
    nativeName: 'The-Swarm-Corporation/AutoHedge',
    role: 'multi-agent thesis, quant and risk analysis',
  },
};

export interface FrameworkResearchRequest {
  symbol: string;
  timeframe: string;
  lookbackBars: number;
  objective?: string;
}

export interface FrameworkBacktestRequest {
  symbol: string;
  timeframe: string;
  startTime: string;
  endTime: string;
  strategy: string;
  initialCapitalUsd: number;
  /** Native framework-specific research action, used by Vibe-Trading only. */
  nativeAction?: 'walk_forward' | 'cost_sensitivity' | 'factor_audit' | 'replay';
  /** Exact upstream request object; must satisfy the framework's own schema. */
  nativeRequest?: Record<string, unknown>;
}

function configuredUrl(source: FrameworkSource): URL | null {
  const raw = process.env[CONFIG[source].urlEnv]?.trim();
  if (!raw) return null;
  let url: URL;
  try { url = new URL(raw); } catch { throw new Error(`${CONFIG[source].urlEnv} must be a valid URL.`); }
  const local = ['localhost', '127.0.0.1', '::1'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(local && url.protocol === 'http:')) {
    throw new Error(`${CONFIG[source].urlEnv} must use HTTPS (HTTP is allowed only for loopback).`);
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new Error(`${CONFIG[source].urlEnv} must not contain credentials, query strings or fragments.`);
  }
  return url;
}

function endpoint(base: URL, path: string): URL {
  const root = base.toString().replace(/\/$/, '');
  return new URL(`${root}${path}`);
}

async function callAdapter<T>(source: FrameworkSource, path: string, method: 'GET' | 'POST', body?: unknown, timeoutMs = 30_000): Promise<T> {
  const base = configuredUrl(source);
  if (!base) throw new Error(`${source} adapter is not configured. Set ${CONFIG[source].urlEnv} in server secrets.`);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const apiKey = process.env[CONFIG[source].keyEnv]?.trim();
    const response = await fetch(endpoint(base, path), {
      method,
      signal: controller.signal,
      headers: {
        Accept: 'application/json',
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    let payload: unknown;
    try { payload = text ? JSON.parse(text) : {}; } catch { throw new Error(`${source} adapter returned non-JSON data.`); }
    if (!response.ok) {
      const message = payload && typeof payload === 'object' && 'error' in payload
        ? String((payload as { error: unknown }).error)
        : `HTTP ${response.status}`;
      throw new Error(`${source} adapter request failed: ${message}`);
    }
    return payload as T;
  } finally {
    clearTimeout(timer);
  }
}

export function getFrameworkAdapterConfig() {
  return FRAMEWORK_SOURCES.map((source) => {
    const base = configuredUrl(source);
    return {
      source,
      nativeFramework: CONFIG[source].nativeName,
      role: CONFIG[source].role,
      configured: Boolean(base),
      adapterBaseUrl: base ? base.origin : null,
      authenticationConfigured: Boolean(process.env[CONFIG[source].keyEnv]?.trim()),
      protocol: 'Arb Lab Framework Adapter v1',
      status: base ? 'CONFIGURED_NOT_HEALTH_CHECKED' : 'NOT_CONFIGURED',
    };
  });
}

export async function checkFrameworkAdapter(source: FrameworkSource) {
  const started = Date.now();
  const result = await callAdapter<{ ok?: boolean; name?: string; version?: string }>(source, '/health', 'GET');
  return { ok: result.ok === true, name: result.name ?? CONFIG[source].nativeName, version: result.version ?? null, latencyMs: Date.now() - started };
}

export async function requestFrameworkSignal(source: FrameworkSource, request: FrameworkResearchRequest): Promise<FrameworkSignal> {
  const result = await callAdapter<{ signal?: unknown }>(source, '/v1/research', 'POST', {
    ...request,
    mode: 'PAPER_SIGNAL_ONLY',
    executionAllowed: false,
  });
  if (!result || !result.signal) throw new Error(`${source} adapter response did not contain a signal object.`);
  return result.signal as FrameworkSignal;
}

export async function requestFrameworkBacktest(source: FrameworkSource, request: FrameworkBacktestRequest) {
  return callAdapter<Record<string, unknown>>(source, '/v1/backtest', 'POST', {
    ...request,
    executionMode: 'BACKTEST_ONLY',
    liveOrdersAllowed: false,
    ...(request.nativeAction ? { nativeAction: request.nativeAction } : {}),
    ...(request.nativeRequest ? { nativeRequest: request.nativeRequest } : {}),
  }, source === 'vibe-trading' && request.nativeAction ? 240_000 : 30_000);
}


export interface FrameworkResearchReportRequest {
  symbol: string;
  timeframe: string;
  lookbackBars: number;
  objective?: string;
}

/** Research report only. This path never returns a FrameworkSignal or reaches the paper ledger. */
export async function requestFrameworkResearchReport(source: FrameworkSource, request: FrameworkResearchReportRequest) {
  if (source !== 'tradingagents') {
    throw new Error('Research-report endpoint is currently implemented only for TradingAgents.');
  }
  return callAdapter<Record<string, unknown>>(source, '/v1/analyze', 'POST', {
    ...request,
    mode: 'RESEARCH_ONLY',
    executionAllowed: false,
    signalGenerationEnabled: false,
  }, 180_000);
}
