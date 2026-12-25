import type {
  AdaptiveAiState,
  AdaptiveBacktestResult,
  AdaptiveDiscoveryJob,
  AdaptiveEnsembleConfig,
  AdaptiveValidationReport,
  MultiAssetResearchReport,
} from '../adaptiveTypes';
import type { MarketInterval } from '../aiTypes';
import type {
  ExecutionMatrixReport,
  ExecutionOptimizationReport,
  ScalpComparisonReport,
  ScalpCostAttributionReport,
  ScalpPaperCostLedgerReport,
  ScalpProfitabilityReport,
  ScalpConfig,
  ScalpInterval,
  ScalpMatrixReport,
  ScalpOptimizationReport,
  ScalpPaperState,
} from '../scalpTypes';

async function parseJson<T>(res: Response): Promise<T> {
  const data = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) throw new Error(data?.error || `HTTP ${res.status}`);
  return data;
}

export async function fetchAdaptiveState(): Promise<AdaptiveAiState> {
  return parseJson(await fetch('/api/adaptive/state'));
}

export async function triggerAdaptiveTick(): Promise<{
  ok: boolean;
  status: string;
  evaluated: number;
  actions: string[];
  state: AdaptiveAiState;
}> {
  return parseJson(await fetch('/api/adaptive/tick', { method: 'POST' }));
}

export async function toggleAdaptiveEngine(enabled: boolean): Promise<{ state: AdaptiveAiState }> {
  return parseJson(
    await fetch('/api/adaptive/engine', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled }),
    })
  );
}

export async function setAdaptiveEmergencyPause(
  paused: boolean,
  reason?: string
): Promise<{ state: AdaptiveAiState }> {
  return parseJson(
    await fetch('/api/adaptive/pause', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ paused, reason }),
    })
  );
}

export async function setAdaptiveInterval(interval: MarketInterval): Promise<{ state: AdaptiveAiState }> {
  return parseJson(
    await fetch('/api/adaptive/interval', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ interval }),
    })
  );
}

export async function closeAdaptivePosition(id: string): Promise<{ state: AdaptiveAiState }> {
  return parseJson(
    await fetch(`/api/adaptive/positions/${encodeURIComponent(id)}/close`, { method: 'POST' })
  );
}

export async function rollbackAdaptiveConfig(version: number): Promise<{ state: AdaptiveAiState }> {
  return parseJson(
    await fetch('/api/adaptive/rollback', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ version }),
    })
  );
}

export async function applyAdaptiveConfig(
  config: AdaptiveEnsembleConfig,
  reason: string
): Promise<{ state: AdaptiveAiState }> {
  return parseJson(
    await fetch('/api/adaptive/apply-config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ config, reason }),
    })
  );
}

export async function runAdaptiveBacktestApi(params: {
  symbol: string;
  interval: MarketInterval;
  limit?: number;
}): Promise<{ result: AdaptiveBacktestResult; state: AdaptiveAiState }> {
  return parseJson(
    await fetch('/api/adaptive/backtest', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(params),
    })
  );
}

export async function runAdaptiveValidationApi(params: {
  symbol: string;
  interval: MarketInterval;
  limit?: number;
}): Promise<{ report: AdaptiveValidationReport; state: AdaptiveAiState }> {
  return parseJson(
    await fetch('/api/adaptive/validate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(params),
    })
  );
}

export async function runMultiAssetResearchApi(params: {
  symbols?: string[];
  intervals?: MarketInterval[];
  limit?: number;
}): Promise<{ report: MultiAssetResearchReport; state: AdaptiveAiState }> {
  return parseJson(
    await fetch('/api/adaptive/multi-asset', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(params),
    })
  );
}

export async function startAdaptiveDiscoveryApi(params: {
  symbol: string;
  interval: MarketInterval;
  limit?: number;
  maxCombinations?: number;
}): Promise<{ job: Omit<AdaptiveDiscoveryJob, 'completedHashes'>; state: AdaptiveAiState }> {
  return parseJson(
    await fetch('/api/adaptive/discovery', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(params),
    })
  );
}

export async function controlAdaptiveDiscoveryApi(
  id: string,
  action: 'pause' | 'resume' | 'cancel'
): Promise<{ state: AdaptiveAiState }> {
  return parseJson(
    await fetch(`/api/adaptive/discovery/${encodeURIComponent(id)}/${action}`, { method: 'POST' })
  );
}

// Frequent / Scalping Engine Client
export async function fetchScalpState(): Promise<ScalpPaperState> {
  return parseJson(await fetch('/api/adaptive/scalp/state'));
}

export async function triggerScalpTick(): Promise<{
  ok: boolean;
  status: string;
  evaluated: number;
  actions: string[];
  state: ScalpPaperState;
}> {
  return parseJson(await fetch('/api/adaptive/scalp/tick', { method: 'POST' }));
}

export async function toggleScalpEngine(enabled: boolean): Promise<{ state: ScalpPaperState }> {
  return parseJson(
    await fetch('/api/adaptive/scalp/engine', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled }),
    })
  );
}

export async function updateScalpConfigApi(params: {
  config?: Partial<ScalpConfig>;
  interval?: ScalpInterval;
}): Promise<{ state: ScalpPaperState }> {
  return parseJson(
    await fetch('/api/adaptive/scalp/config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(params),
    })
  );
}

export async function closeScalpPositionApi(id: string): Promise<{ state: ScalpPaperState }> {
  return parseJson(
    await fetch(`/api/adaptive/scalp/positions/${encodeURIComponent(id)}/close`, { method: 'POST' })
  );
}

export async function runScalpBacktestApi(params: {
  symbol: string;
  interval: ScalpInterval;
  limit?: number;
  config?: Partial<ScalpConfig>;
}): Promise<{ report: ScalpComparisonReport; state: ScalpPaperState }> {
  return parseJson(
    await fetch('/api/adaptive/scalp/backtest', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(params),
    })
  );
}

export async function runScalpOptimizeApi(params: {
  symbol: string;
  interval: ScalpInterval;
  limit?: number;
}): Promise<{ report: ScalpOptimizationReport; state: ScalpPaperState }> {
  return parseJson(
    await fetch('/api/adaptive/scalp/optimize', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(params),
    })
  );
}

export async function runScalpMatrixApi(params: {
  symbols?: string[];
  intervals?: ScalpInterval[];
  limit?: number;
}): Promise<{ report: ScalpMatrixReport; state: ScalpPaperState }> {
  return parseJson(
    await fetch('/api/adaptive/scalp/matrix', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(params),
    })
  );
}

export async function runExecutionOptimizeApi(params: {
  symbol: string;
  interval: ScalpInterval;
  limit?: number;
}): Promise<{ report: ExecutionOptimizationReport; state: ScalpPaperState }> {
  return parseJson(
    await fetch('/api/adaptive/scalp/optimize-execution', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(params),
    })
  );
}

export async function runExecutionMatrixApi(params: {
  symbols?: string[];
  intervals?: ScalpInterval[];
  limit?: number;
}): Promise<{ report: ExecutionMatrixReport; state: ScalpPaperState }> {
  return parseJson(
    await fetch('/api/adaptive/scalp/matrix-execution', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(params),
    })
  );
}


export async function fetchScalpCostAttribution(params: {
  interval: ScalpInterval;
  side: 'LONG' | 'SHORT';
  winProb: number;
}): Promise<{ report: ScalpCostAttributionReport }> {
  return parseJson(
    await fetch('/api/adaptive/scalp/cost-attribution', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(params),
    })
  );
}

export async function fetchScalpPaperCostLedger(): Promise<{ report: ScalpPaperCostLedgerReport }> {
  return parseJson(await fetch('/api/adaptive/scalp/cost-ledger'));
}


export async function fetchScalpProfitability(): Promise<{ report: ScalpProfitabilityReport }> {
  return parseJson(await fetch('/api/adaptive/scalp/profitability'));
}
