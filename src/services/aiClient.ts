import type {
  AiAssistantMessage,
  AiPaperPosition,
  AiPaperTrade,
  AiPlatformState,
  BacktestResult,
  IndicatorSnapshot,
  MarketInterval,
  MarketKlinesResponse,
  MarketTicker,
  OptimizationReport,
  PortfolioRiskConfig,
  SearchJobConfig,
  SearchJobSummary,
  StrategyConfig,
  StrategyExplanation,
  StrategyRecord,
  StrategyStatus,
} from '../aiTypes';

async function parseJson<T>(res: Response): Promise<T> {
  const data = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) {
    throw new Error(data?.error || `Request failed with HTTP ${res.status}`);
  }
  return data;
}

export async function fetchAiState(): Promise<AiPlatformState> {
  const res = await fetch('/api/ai/state');
  return parseJson<AiPlatformState>(res);
}

export async function fetchKlines(
  symbol: string,
  interval: MarketInterval,
  limit = 250,
  force = false
): Promise<MarketKlinesResponse> {
  const res = await fetch(
    `/api/market/klines?symbol=${encodeURIComponent(symbol)}&interval=${interval}&limit=${limit}${force ? '&force=1' : ''}`
  );
  return parseJson<MarketKlinesResponse>(res);
}

export async function fetchTicker(symbol: string, force = false): Promise<MarketTicker> {
  const res = await fetch(
    `/api/market/ticker?symbol=${encodeURIComponent(symbol)}${force ? '&force=1' : ''}`
  );
  return parseJson<MarketTicker>(res);
}

export async function fetchIndicators(
  symbol: string,
  interval: MarketInterval,
  limit = 250,
  force = false
): Promise<IndicatorSnapshot> {
  const res = await fetch(
    `/api/market/indicators?symbol=${encodeURIComponent(symbol)}&interval=${interval}&limit=${limit}${force ? '&force=1' : ''}`
  );
  return parseJson<IndicatorSnapshot>(res);
}

export async function addMarketSymbol(symbol: string): Promise<{ symbols: string[] }> {
  const res = await fetch('/api/ai/market/symbols', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ symbol }),
  });
  return parseJson<{ symbols: string[] }>(res);
}

export async function generateAiStrategy(params: {
  prompt: string;
  symbol: string;
  timeframe: MarketInterval;
}): Promise<{
  config: StrategyConfig;
  explanation: StrategyExplanation;
  originalPrompt: string;
}> {
  const res = await fetch('/api/ai/strategies/generate', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params),
  });
  return parseJson(res);
}

export async function saveStrategy(params: {
  config: StrategyConfig;
  explanation: StrategyExplanation;
  source: StrategyRecord['source'];
  originalPrompt?: string;
  parentStrategyId?: string;
}): Promise<{ strategy: StrategyRecord; state: AiPlatformState }> {
  const res = await fetch('/api/ai/strategies', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params),
  });
  return parseJson(res);
}

export async function setStrategyStatus(
  id: string,
  status: StrategyStatus
): Promise<{ strategy: StrategyRecord; state: AiPlatformState }> {
  const res = await fetch(`/api/ai/strategies/${encodeURIComponent(id)}/status`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ status }),
  });
  return parseJson(res);
}

export async function deleteStrategy(id: string): Promise<{ state: AiPlatformState }> {
  const res = await fetch(`/api/ai/strategies/${encodeURIComponent(id)}`, {
    method: 'DELETE',
  });
  return parseJson(res);
}

export async function runBacktest(params: {
  strategyId?: string;
  config?: StrategyConfig;
  startingBalanceUsd: number;
  limit: number;
  useMakerFees?: boolean;
  includeFunding?: boolean;
}): Promise<{ result: BacktestResult; state: AiPlatformState }> {
  const res = await fetch('/api/ai/backtest', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params),
  });
  return parseJson(res);
}

export async function runOptimization(params: {
  strategyId?: string;
  config?: StrategyConfig;
  startingBalanceUsd: number;
  limit: number;
  withAiSummary?: boolean;
}): Promise<{ report: OptimizationReport; state: AiPlatformState }> {
  const res = await fetch('/api/ai/optimize', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params),
  });
  return parseJson(res);
}

export async function openAiPaperOrder(params: {
  strategyId?: string;
  strategyName?: string;
  symbol: string;
  interval: MarketInterval;
  side: 'LONG' | 'SHORT';
  marketType: 'spot' | 'perp';
  notionalUsd: number;
  stopLossPct: number;
  takeProfitPct: number;
}): Promise<{ position: AiPaperPosition; state: AiPlatformState }> {
  const res = await fetch('/api/ai/paper/order', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params),
  });
  return parseJson(res);
}

export async function closeAiPaperPosition(
  id: string
): Promise<{ trade: AiPaperTrade; state: AiPlatformState }> {
  const res = await fetch(`/api/ai/paper/close/${encodeURIComponent(id)}`, {
    method: 'POST',
  });
  return parseJson(res);
}

export async function triggerAiPaperTick(): Promise<{
  status: string;
  evaluated: number;
  actions: string[];
  state: AiPlatformState;
}> {
  const res = await fetch('/api/ai/paper/tick', { method: 'POST' });
  return parseJson(res);
}

export async function toggleAiPaperEngine(
  enabled: boolean
): Promise<{ state: AiPlatformState }> {
  const res = await fetch('/api/ai/paper/engine', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ enabled }),
  });
  return parseJson(res);
}

export async function updatePortfolioRisk(
  patch: Partial<PortfolioRiskConfig>
): Promise<{ risk: PortfolioRiskConfig; state: AiPlatformState }> {
  const res = await fetch('/api/ai/risk', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(patch),
  });
  return parseJson(res);
}

export async function askAiAssistant(params: {
  question: string;
  symbol: string;
  interval: MarketInterval;
}): Promise<{ message: AiAssistantMessage; state: AiPlatformState }> {
  const res = await fetch('/api/ai/assistant', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params),
  });
  return parseJson(res);
}

export async function listSearchJobs(): Promise<{ jobs: SearchJobSummary[] }> {
  const res = await fetch('/api/ai/search/jobs');
  return parseJson(res);
}

export async function startSearchJob(
  params: Partial<SearchJobConfig>
): Promise<{ job: SearchJobSummary; jobs: SearchJobSummary[] }> {
  const res = await fetch('/api/ai/search/jobs', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params),
  });
  return parseJson(res);
}

export async function pauseSearchJob(
  jobId: string
): Promise<{ job: SearchJobSummary; jobs: SearchJobSummary[] }> {
  const res = await fetch(`/api/ai/search/jobs/${encodeURIComponent(jobId)}/pause`, {
    method: 'POST',
  });
  return parseJson(res);
}

export async function resumeSearchJob(
  jobId: string
): Promise<{ job: SearchJobSummary; jobs: SearchJobSummary[] }> {
  const res = await fetch(`/api/ai/search/jobs/${encodeURIComponent(jobId)}/resume`, {
    method: 'POST',
  });
  return parseJson(res);
}

export async function cancelSearchJob(
  jobId: string
): Promise<{ job: SearchJobSummary; jobs: SearchJobSummary[] }> {
  const res = await fetch(`/api/ai/search/jobs/${encodeURIComponent(jobId)}/cancel`, {
    method: 'POST',
  });
  return parseJson(res);
}
