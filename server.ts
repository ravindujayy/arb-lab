import 'dotenv/config';
import express, { type Request, type Response } from 'express';
import path from 'path';
import { fileURLToPath } from 'url';
import { LocalPaperBot } from './server/paperBot.ts';
import { runMultiPairScan } from './server/multiPairScanner.ts';
import { AiTradingStore } from './server/ai/aiStore.ts';
import { fetchMarketKlines, fetchMarketTicker } from './server/ai/marketData.ts';
import { buildIndicatorSnapshot } from './server/ai/indicators.ts';
import { runBacktestOnCandles } from './server/ai/backtester.ts';
import { runStrategyOptimization } from './server/ai/optimizer.ts';
import { StrategySearchManager } from './server/ai/searchEngine.ts';
import { AdaptiveAiStore } from './server/ai/adaptive/adaptiveStore.ts';
import { ScalpPaperStore } from './server/ai/adaptive/scalpStore.ts';
import { buildScalpCostAttribution } from './server/ai/adaptive/costAttribution.ts';
import { buildScalpPaperCostLedger } from './server/ai/adaptive/scalpPaperCostLedger.ts';
import { buildScalpProfitabilityReport } from './server/ai/adaptive/scalpProfitability.ts';
import type { ScalpInterval } from './src/scalpTypes.ts';
import { validateStrategyConfig } from './server/ai/strategyEngine.ts';
import {
  getAcceptedFrameworkSignals,
  getFrameworkIntegrationStatus,
  getBinanceSpotUsdtSymbols,
  intakeFrameworkSignal,
} from './server/integrations/frameworkIntake.ts';
import {
  checkFrameworkAdapter,
  requestFrameworkBacktest,
  requestFrameworkResearchReport,
  requestFrameworkSignal,
} from './server/integrations/frameworkAdapters.ts';
import {
  askResearchAssistant,
  generateStrategyFromPrompt,
  isGeminiConfigured,
  summarizeOptimizationWithGemini,
} from './server/ai/geminiService.ts';
import type { MarketInterval, StrategyStatus } from './src/aiTypes.ts';
import quantStackRoutes from './server/integrations/quantStackRoutes.ts';
import { collectFrameworkPaperEvidence } from './server/integrations/paperValidationEvidence.ts';
import { authenticateResearchRunner, parseResearchRunnerKeys, ResearchEvidenceStore } from './server/integrations/researchEvidenceStore.ts';
import { evaluateStoredResearchEvidence } from './server/integrations/storedEvidenceEvaluation.ts';

import {
  ALLOWED_RPC_METHODS,
  ARBITRUM_CHAIN_ID,
  DEFAULT_PUBLIC_RPC,
  checkRpcHealth,
  classifyHttpStatus,
  inspectSecretConfig,
  sanitizeCustomRpcUrl,
  sendJsonRpc,
  type RpcHealthStatus,
  type SecretDiagnostics,
} from './server/rpcConfig.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT) || 3000;

function authorizeResearchEvidenceRequest(req: Request, res: Response): boolean {
  try {
    const runnerId = req.header('x-research-runner-id') || '';
    const keys = parseResearchRunnerKeys(process.env.RESEARCH_RUNNER_KEYS_JSON);
    if (!authenticateResearchRunner(req.header('authorization'), runnerId, keys)) {
      res.status(401).json({ error: 'Research evidence access authentication failed.', failClosed: true, executionAllowed: false });
      return false;
    }
    return true;
  } catch {
    res.status(401).json({ error: 'Research evidence access is not configured.', failClosed: true, executionAllowed: false });
    return false;
  }
}

// Official Arbitrum One WETH/USDC 0.05% pool & token addresses for read-only diagnostics
const VERIFY_WETH_ADDRESS = '0x82af49447d8a07e3bd95bd0d56f35241523fbab1';
const VERIFY_USDC_ADDRESS = '0xaf88d065e77c8cc2239327c5edb3a432268e5831';
const VERIFY_POOL_500_ADDRESS = '0xc6962004f452be9203591991d15f6b388e09e8d0';
const SEL_TOKEN0 = '0x0dfe1681';
const SEL_TOKEN1 = '0xd21220a7';
const SEL_FEE = '0xddca3f43';
const SEL_SLOT0 = '0x3850c7bd';



function resolveUpstreamTarget(req: Request): {
  url: string;
  source: 'server-secret' | 'custom-https' | 'public-default';
  secretDiagnostics: SecretDiagnostics | null;
} {
  const headerVal = req.headers['x-rpc-target'];
  const customRaw = typeof headerVal === 'string' ? headerVal : '';
  const sanitizedCustom = sanitizeCustomRpcUrl(customRaw);
  if (sanitizedCustom) {
    return { url: sanitizedCustom, source: 'custom-https', secretDiagnostics: null };
  }

  const secretCheck = inspectSecretConfig(process.env.ARBITRUM_RPC_URL);
  if (secretCheck.diagnostics.configured) {
    if (!secretCheck.sanitizedUrl) {
      const err = new Error(
        secretCheck.errorMessage || 'ARBITRUM_RPC_URL secret is malformed.'
      ) as Error & { healthStatus?: RpcHealthStatus; secretDiagnostics?: SecretDiagnostics };
      err.healthStatus = 'config_error';
      err.secretDiagnostics = secretCheck.diagnostics;
      throw err;
    }
    return {
      url: secretCheck.sanitizedUrl,
      source: 'server-secret',
      secretDiagnostics: secretCheck.diagnostics,
    };
  }

  return { url: DEFAULT_PUBLIC_RPC, source: 'public-default', secretDiagnostics: null };
}

function validateJsonRpcBody(body: unknown): { id: string | number | null; method: string; params: unknown[] } {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new Error('Expected a single JSON-RPC 2.0 request object.');
  }
  const obj = body as Record<string, unknown>;
  const method = typeof obj.method === 'string' ? obj.method : '';
  if (!ALLOWED_RPC_METHODS.has(method)) {
    throw new Error(`RPC method "${method || 'unknown'}" is not allowed (read-only proxy).`);
  }
  const params = Array.isArray(obj.params) ? obj.params : [];
  const rawId = obj.id;
  const id = typeof rawId === 'number' || typeof rawId === 'string' || rawId === null ? rawId : 1;
  return { id, method, params };
}



function decodeAddressWord(hex: string): string | null {
  if (typeof hex !== 'string' || !hex.startsWith('0x') || hex.length < 66) return null;
  return `0x${hex.slice(26, 66).toLowerCase()}`;
}

function decodeUintWord(hex: string, wordIndex = 0): bigint | null {
  const start = 2 + wordIndex * 64;
  if (typeof hex !== 'string' || !hex.startsWith('0x') || hex.length < start + 64) return null;
  try {
    return BigInt(`0x${hex.slice(start, start + 64)}`);
  } catch {
    return null;
  }
}



async function startServer() {
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '256kb' }));
  app.use('/api/quant-stack', quantStackRoutes);

  app.get('/api/health', (_req: Request, res: Response) => {
    res.json({ ok: true });
  });

  // Research-framework signal intake is isolated from every existing paper ledger.
  app.get('/api/integrations/frameworks/status', (_req: Request, res: Response) => {
    res.json(getFrameworkIntegrationStatus());
  });

  app.get('/api/integrations/frameworks/symbols', async (_req: Request, res: Response) => {
    try {
      const symbols = await getBinanceSpotUsdtSymbols();
      res.json({ source: 'binance_spot_exchange_info', quoteAsset: 'USDT', count: symbols.size, symbols: [...symbols].sort() });
    } catch (err) {
      res.status(503).json({
        error: err instanceof Error ? err.message : String(err),
        failClosed: true,
      });
    }
  });

  app.get('/api/integrations/frameworks/signals', (_req: Request, res: Response) => {
    res.json({ mode: 'PAPER_ONLY', signals: getAcceptedFrameworkSignals() });
  });

  app.get('/api/integrations/frameworks/adapters/health', async (_req: Request, res: Response) => {
    const sources = ['tradingagents', 'vibe-trading', 'autohedge'] as const;
    const checks = await Promise.all(sources.map(async (source) => {
      try { return { source, ...(await checkFrameworkAdapter(source)) }; }
      catch (err) { return { source, ok: false, error: err instanceof Error ? err.message : String(err) }; }
    }));
    res.json({ mode: 'PAPER_ONLY', adapters: checks });
  });

  app.post('/api/integrations/frameworks/analyze', async (req: Request, res: Response) => {
    try {
      const source = String(req.body?.source || '');
      const symbol = String(req.body?.symbol || '').trim().toUpperCase();
      const timeframe = String(req.body?.timeframe || '4h');
      const lookbackBars = Number(req.body?.lookbackBars ?? 500);
      const objective = typeof req.body?.objective === 'string' ? req.body.objective.slice(0, 1000) : undefined;
      if (source !== 'tradingagents') {
        res.status(400).json({ error: 'Research-only analysis is currently supported for TradingAgents.' }); return;
      }
      if (!/^[A-Z0-9]{2,15}USDT$/.test(symbol) || !['1m','3m','5m','15m','1h','4h','1d'].includes(timeframe) ||
          !Number.isInteger(lookbackBars) || lookbackBars < 50 || lookbackBars > 2000) {
        res.status(400).json({ error: 'Invalid symbol, timeframe or lookbackBars.' }); return;
      }
      const symbols = await getBinanceSpotUsdtSymbols();
      if (!symbols.has(symbol)) {
        res.status(422).json({ error: `${symbol} is not a currently trading Binance Spot USDT pair.` }); return;
      }
      const report = await requestFrameworkResearchReport('tradingagents', { symbol, timeframe, lookbackBars, objective });
      res.json({ ok: true, mode: 'RESEARCH_ONLY', report, signalGenerated: false, paperExecution: false, orderSubmitted: false });
    } catch (err) {
      res.status(503).json({ ok: false, error: err instanceof Error ? err.message : String(err), failClosed: true, signalGenerated: false, paperExecution: false });
    }
  });

  app.post('/api/integrations/frameworks/research', async (req: Request, res: Response) => {
    try {
      const source = String(req.body?.source || '');
      const symbol = String(req.body?.symbol || '').trim().toUpperCase();
      const timeframe = String(req.body?.timeframe || '1h');
      const lookbackBars = Number(req.body?.lookbackBars ?? 500);
      const objective = typeof req.body?.objective === 'string' ? req.body.objective.slice(0, 1000) : undefined;
      if (!['tradingagents', 'vibe-trading', 'autohedge'].includes(source)) {
        res.status(400).json({ error: 'Unsupported framework source.' }); return;
      }
      if (!/^[A-Z0-9]{2,15}USDT$/.test(symbol) || !['1m','3m','5m','15m','1h','4h','1d'].includes(timeframe) || !Number.isInteger(lookbackBars) || lookbackBars < 50 || lookbackBars > 2000) {
        res.status(400).json({ error: 'Invalid symbol, timeframe or lookbackBars.' }); return;
      }
      const symbols = await getBinanceSpotUsdtSymbols();
      if (!symbols.has(symbol)) {
        res.status(422).json({ error: `${symbol} is not a currently trading Binance Spot USDT pair.` }); return;
      }
      const proposed = await requestFrameworkSignal(source as 'tradingagents' | 'vibe-trading' | 'autohedge', { symbol, timeframe, lookbackBars, objective });
      const normalized = { ...(proposed as unknown as Record<string, unknown>), source, symbol };
      const result = await intakeFrameworkSignal(normalized);
      if (!result.gate.accepted) {
        res.status(422).json({ ok: false, mode: 'PAPER_ONLY', rejection: result.gate }); return;
      }
      res.status(202).json({ ok: true, mode: 'PAPER_ONLY', signal: result.gate.signal, paperExecution: result.paperExecution, orderSubmitted: false });
    } catch (err) {
      res.status(503).json({ ok: false, error: err instanceof Error ? err.message : String(err), failClosed: true });
    }
  });

  app.post('/api/integrations/frameworks/backtest', async (req: Request, res: Response) => {
    try {
      const source = String(req.body?.source || '');
      const symbol = String(req.body?.symbol || '').trim().toUpperCase();
      const timeframe = String(req.body?.timeframe || '1h');
      const startTime = String(req.body?.startTime || '');
      const endTime = String(req.body?.endTime || '');
      const strategy = typeof req.body?.strategy === 'string' ? req.body.strategy.trim().slice(0, 4000) : '';
      const initialCapitalUsd = Number(req.body?.initialCapitalUsd ?? 10_000);
      const nativeAction = typeof req.body?.nativeAction === 'string' ? req.body.nativeAction : undefined;
      const nativeRequest = req.body?.nativeRequest && typeof req.body.nativeRequest === 'object' &&
        !Array.isArray(req.body.nativeRequest) ? req.body.nativeRequest as Record<string, unknown> : undefined;
      const nativeActionAllowed = ['walk_forward', 'cost_sensitivity', 'factor_audit', 'replay'].includes(nativeAction || '');
      if (!['tradingagents', 'vibe-trading', 'autohedge'].includes(source) || !/^[A-Z0-9]{2,15}USDT$/.test(symbol) ||
          !['1m','3m','5m','15m','1h','4h','1d'].includes(timeframe) || !strategy ||
          !Number.isFinite(Date.parse(startTime)) || !Number.isFinite(Date.parse(endTime)) ||
          Date.parse(endTime) <= Date.parse(startTime) || !Number.isFinite(initialCapitalUsd) || initialCapitalUsd < 100 || initialCapitalUsd > 1_000_000 ||
          (nativeAction !== undefined && (source !== 'vibe-trading' || !nativeActionAllowed || !nativeRequest))) {
        res.status(400).json({ error: 'Invalid framework backtest request. Native research actions are Vibe-Trading-only and require an allowed action plus nativeRequest.' }); return;
      }
      const symbols = await getBinanceSpotUsdtSymbols();
      if (!symbols.has(symbol)) {
        res.status(422).json({ error: `${symbol} is not a currently trading Binance Spot USDT pair.` }); return;
      }
      const result = await requestFrameworkBacktest(source as 'tradingagents' | 'vibe-trading' | 'autohedge', {
        symbol, timeframe, startTime, endTime, strategy, initialCapitalUsd,
        ...(nativeAction ? { nativeAction: nativeAction as 'walk_forward' | 'cost_sensitivity' | 'factor_audit' | 'replay' } : {}),
        ...(nativeRequest ? { nativeRequest } : {}),
      });
      res.json({ ok: true, mode: 'BACKTEST_ONLY', source, symbol, result, liveOrdersAllowed: false });
    } catch (err) {
      res.status(503).json({ ok: false, error: err instanceof Error ? err.message : String(err), failClosed: true });
    }
  });

  // Authenticated runner-only evidence ingestion. Never connected to order execution.
  app.post('/api/research/evidence', (req: Request, res: Response) => {
    try {
      const input = req.body as import('./server/integrations/researchEvidenceProvenance.ts').ResearchEvidenceProvenanceInput;
      const keys = parseResearchRunnerKeys(process.env.RESEARCH_RUNNER_KEYS_JSON);
      const runnerId = typeof input?.runner?.id === 'string' ? input.runner.id : '';
      if (!authenticateResearchRunner(req.header('authorization'), runnerId, keys)) {
        res.status(401).json({ error: 'Research runner authentication failed.', failClosed: true });
        return;
      }
      const store = new ResearchEvidenceStore(process.env.RESEARCH_EVIDENCE_STORE_DIR);
      const envelope = store.save(input);
      res.status(201).json({ ok: true, mode: envelope.mode, executionAllowed: false, recordSha256: envelope.recordSha256 });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err), failClosed: true, executionAllowed: false });
    }
  });

  app.get('/api/research/evidence', (req: Request, res: Response) => {
    if (!authorizeResearchEvidenceRequest(req, res)) return;
    const limit = Number(req.query.limit ?? 50);
    try {
      const store = new ResearchEvidenceStore(process.env.RESEARCH_EVIDENCE_STORE_DIR);
      res.json({ mode: 'RESEARCH_EVIDENCE_PROVENANCE_ONLY', executionAllowed: false, records: store.list(limit) });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err), failClosed: true });
    }
  });

  app.post('/api/research/evidence/:recordSha256/evaluate', (req: Request, res: Response) => {
    if (!authorizeResearchEvidenceRequest(req, res)) return;
    try {
      const store = new ResearchEvidenceStore(process.env.RESEARCH_EVIDENCE_STORE_DIR);
      const record = store.get(req.params.recordSha256);
      if (!record) {
        res.status(404).json({ error: 'Verified research evidence record not found.', failClosed: true, executionAllowed: false });
        return;
      }
      const result = evaluateStoredResearchEvidence(record, {
        candidateId: String(req.body?.candidateId ?? ''),
        strategyVersion: String(req.body?.strategyVersion ?? ''),
        strategySourceSha256: String(req.body?.strategySourceSha256 ?? ''),
      });
      res.json(result);
    } catch (err) {
      res.status(422).json({
        error: err instanceof Error ? err.message : String(err),
        failClosed: true,
        executionAllowed: false,
      });
    }
  });

  app.get('/api/research/evidence/:recordSha256', (req: Request, res: Response) => {
    if (!authorizeResearchEvidenceRequest(req, res)) return;
    const store = new ResearchEvidenceStore(process.env.RESEARCH_EVIDENCE_STORE_DIR);
    const record = store.get(req.params.recordSha256);
    if (!record) { res.status(404).json({ error: 'Verified research evidence record not found.' }); return; }
    res.json(record);
  });

  app.get('/api/integrations/frameworks/paper', (_req: Request, res: Response) => {
    res.json(getFrameworkIntegrationStatus().paper);
  });

  app.get('/api/integrations/frameworks/paper/evidence', (_req: Request, res: Response) => {
    try {
      const paper = getFrameworkIntegrationStatus().paper;
      res.json(collectFrameworkPaperEvidence(paper));
    } catch (err) {
      res.status(503).json({
        mode: 'PAPER_LEDGER_EVIDENCE_ONLY',
        executionAllowed: false,
        error: err instanceof Error ? err.message : String(err),
        failClosed: true,
      });
    }
  });

  app.post('/api/integrations/frameworks/paper/tick', async (_req: Request, res: Response) => {
    try {
      const { markFrameworkPaperToMarket } = await import('./server/integrations/frameworkIntake.ts');
      res.json(await markFrameworkPaperToMarket());
    } catch (err) {
      res.status(503).json({ error: err instanceof Error ? err.message : String(err), failClosed: true });
    }
  });

  app.post('/api/integrations/frameworks/signals', async (req: Request, res: Response) => {
    try {
      const result = await intakeFrameworkSignal(req.body);
      if (!result.gate.accepted) {
        res.status(422).json({ ok: false, mode: 'PAPER_ONLY', rejection: result.gate });
        return;
      }
      res.status(202).json({
        ok: true, mode: 'PAPER_ONLY', orderSubmitted: false,
        signal: result.gate.signal, paperExecution: result.paperExecution,
      });
    } catch (err) {
      res.status(503).json({
        ok: false,
        error: err instanceof Error ? err.message : String(err),
        failClosed: true,
      });
    }
  });

  // Reports only non-secret configuration diagnostics; never exposes the URL or API key.
  app.get('/api/rpc/status', (_req: Request, res: Response) => {
    const secretCheck = inspectSecretConfig(process.env.ARBITRUM_RPC_URL);
    res.json({
      hasServerRpc: secretCheck.diagnostics.configured,
      activeSource: secretCheck.sanitizedUrl ? 'server-secret' : 'public-default',
      usingFallback: !secretCheck.sanitizedUrl,
      chainId: ARBITRUM_CHAIN_ID,
      readOnlyProxy: true,
      secretDiagnostics: secretCheck.diagnostics.configured ? secretCheck.diagnostics : null,
    });
  });

  // Live read-only server-side Arbitrum RPC health check (never exposes URL or API key).
  app.get('/api/rpc/health', async (_req: Request, res: Response) => {
    const { statusCode, body } = await checkRpcHealth({
      rawSecretUrl: process.env.ARBITRUM_RPC_URL,
    });
    res.status(statusCode).json(body);
  });

  // Verifies eth_chainId (42161), eth_blockNumber, and an on-chain Uniswap V3 pool call server-side.
  app.post('/api/rpc/test', async (req: Request, res: Response) => {
    const start = Date.now();
    let target: ReturnType<typeof resolveUpstreamTarget>;
    try {
      target = resolveUpstreamTarget(req);
    } catch (err) {
      const typedErr = err as Error & {
        healthStatus?: RpcHealthStatus;
        secretDiagnostics?: SecretDiagnostics;
      };
      res.status(400).json({
        ok: false,
        source: typedErr.secretDiagnostics ? 'server-secret' : 'custom-https',
        healthStatus: typedErr.healthStatus ?? 'config_error',
        chainId: null,
        blockNumber: null,
        poolCheck: null,
        upstreamHint: null,
        secretDiagnostics: typedErr.secretDiagnostics ?? null,
        latencyMs: Date.now() - start,
        error: typedErr.message || 'Invalid RPC URL.',
      });
      return;
    }

    try {
      const [chainResp, blockResp, token0Resp, token1Resp, feeResp, slot0Resp] = await Promise.all([
        sendJsonRpc(target.url, { jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] }),
        sendJsonRpc(target.url, { jsonrpc: '2.0', id: 2, method: 'eth_blockNumber', params: [] }),
        sendJsonRpc(target.url, {
          jsonrpc: '2.0',
          id: 3,
          method: 'eth_call',
          params: [{ to: VERIFY_POOL_500_ADDRESS, data: SEL_TOKEN0 }, 'latest'],
        }),
        sendJsonRpc(target.url, {
          jsonrpc: '2.0',
          id: 4,
          method: 'eth_call',
          params: [{ to: VERIFY_POOL_500_ADDRESS, data: SEL_TOKEN1 }, 'latest'],
        }),
        sendJsonRpc(target.url, {
          jsonrpc: '2.0',
          id: 5,
          method: 'eth_call',
          params: [{ to: VERIFY_POOL_500_ADDRESS, data: SEL_FEE }, 'latest'],
        }),
        sendJsonRpc(target.url, {
          jsonrpc: '2.0',
          id: 6,
          method: 'eth_call',
          params: [{ to: VERIFY_POOL_500_ADDRESS, data: SEL_SLOT0 }, 'latest'],
        }),
      ]);

      const chainBody = chainResp.data as { result?: string; error?: { message?: string } };
      if (chainResp.status !== 200 || chainBody.error || !chainBody.result) {
        const health: RpcHealthStatus =
          chainResp.healthStatus ?? (chainResp.status === 200 ? 'invalid_response' : classifyHttpStatus(chainResp.status));
        res.status(chainResp.status === 200 ? 502 : chainResp.status).json({
          ok: false,
          source: target.source,
          healthStatus: health,
          chainId: null,
          blockNumber: null,
          poolCheck: null,
          upstreamHint: chainResp.upstreamHint,
          secretDiagnostics: target.secretDiagnostics,
          latencyMs: Date.now() - start,
          error: chainBody.error?.message || 'eth_chainId check failed.',
        });
        return;
      }

      const chainId = Number.parseInt(chainBody.result, 16);
      if (!Number.isFinite(chainId)) {
        res.status(502).json({
          ok: false,
          source: target.source,
          healthStatus: 'invalid_response',
          chainId: null,
          blockNumber: null,
          poolCheck: null,
          upstreamHint: null,
          secretDiagnostics: target.secretDiagnostics,
          latencyMs: Date.now() - start,
          error: 'eth_chainId returned an invalid hex response.',
        });
        return;
      }
      if (chainId !== ARBITRUM_CHAIN_ID) {
        res.status(400).json({
          ok: false,
          source: target.source,
          healthStatus: 'chain_mismatch',
          chainId,
          blockNumber: null,
          poolCheck: null,
          upstreamHint: null,
          secretDiagnostics: target.secretDiagnostics,
          latencyMs: Date.now() - start,
          error: `Connected endpoint returned chain ID ${chainId}, expected Arbitrum One (${ARBITRUM_CHAIN_ID}).`,
        });
        return;
      }

      const blockBody = blockResp.data as { result?: string; error?: { message?: string } };
      if (blockResp.status !== 200 || blockBody.error || !blockBody.result) {
        res.status(blockResp.status === 200 ? 502 : blockResp.status).json({
          ok: false,
          source: target.source,
          healthStatus: blockResp.healthStatus ?? 'invalid_response',
          chainId,
          blockNumber: null,
          poolCheck: null,
          upstreamHint: blockResp.upstreamHint,
          secretDiagnostics: target.secretDiagnostics,
          latencyMs: Date.now() - start,
          error: blockBody.error?.message || 'eth_blockNumber check failed.',
        });
        return;
      }

      const blockNumber = Number.parseInt(blockBody.result, 16);
      if (!Number.isFinite(blockNumber) || blockNumber <= 0) {
        res.status(502).json({
          ok: false,
          source: target.source,
          healthStatus: 'invalid_response',
          chainId,
          blockNumber: null,
          poolCheck: null,
          upstreamHint: null,
          secretDiagnostics: target.secretDiagnostics,
          latencyMs: Date.now() - start,
          error: 'eth_blockNumber returned an invalid block number.',
        });
        return;
      }

      // Verify authentic Uniswap V3 WETH/USDC 0.05% pool state on Arbitrum One
      const t0Body = token0Resp.data as { result?: string; error?: { message?: string } };
      const t1Body = token1Resp.data as { result?: string; error?: { message?: string } };
      const fBody = feeResp.data as { result?: string; error?: { message?: string } };
      const s0Body = slot0Resp.data as { result?: string; error?: { message?: string } };

      let poolCheck: {
        ok: boolean;
        address: string;
        feeTier: number;
        verifiedTokens: boolean;
        spotPriceUsdc: number | null;
        error: string | null;
      };

      const t0 = t0Body.result ? decodeAddressWord(t0Body.result) : null;
      const t1 = t1Body.result ? decodeAddressWord(t1Body.result) : null;
      const feeVal = fBody.result ? decodeUintWord(fBody.result, 0) : null;
      const sqrtPriceX96 = s0Body.result ? decodeUintWord(s0Body.result, 0) : null;

      if (
        token0Resp.status !== 200 ||
        token1Resp.status !== 200 ||
        feeResp.status !== 200 ||
        slot0Resp.status !== 200 ||
        t0Body.error ||
        t1Body.error ||
        fBody.error ||
        s0Body.error
      ) {
        poolCheck = {
          ok: false,
          address: VERIFY_POOL_500_ADDRESS,
          feeTier: 500,
          verifiedTokens: false,
          spotPriceUsdc: null,
          error:
            s0Body.error?.message ||
            t0Body.error?.message ||
            'Uniswap V3 pool eth_call failed.',
        };
      } else if (
        t0 !== VERIFY_WETH_ADDRESS ||
        t1 !== VERIFY_USDC_ADDRESS ||
        feeVal !== 500n ||
        sqrtPriceX96 === null ||
        sqrtPriceX96 <= 0n
      ) {
        poolCheck = {
          ok: false,
          address: VERIFY_POOL_500_ADDRESS,
          feeTier: 500,
          verifiedTokens: false,
          spotPriceUsdc: null,
          error: 'Pool verification mismatch (unexpected token0/token1/fee or empty slot0).',
        };
      } else {
        // price = (sqrtPriceX96^2 / 2^192) * 10^(18 - 6)
        const priceNum = Number((sqrtPriceX96 * sqrtPriceX96 * 1_000_000_000_000n) / (1n << 192n));
        // Higher precision via float ratio for USDC per WETH (6 decimals offset already multiplied as 1e12)
        const scale = 1000000n;
        const scaled = (sqrtPriceX96 * sqrtPriceX96 * 1_000_000_000_000n * scale) / (1n << 192n);
        const spotPriceUsdc = Number.isFinite(Number(scaled))
          ? Number(scaled) / Number(scale)
          : priceNum;
        poolCheck = {
          ok: true,
          address: VERIFY_POOL_500_ADDRESS,
          feeTier: 500,
          verifiedTokens: true,
          spotPriceUsdc: Number.isFinite(spotPriceUsdc) && spotPriceUsdc > 0 ? spotPriceUsdc : null,
          error: null,
        };
      }

      if (!poolCheck.ok) {
        res.status(502).json({
          ok: false,
          source: target.source,
          healthStatus: 'invalid_response',
          chainId,
          blockNumber,
          poolCheck,
          upstreamHint: slot0Resp.upstreamHint,
          secretDiagnostics: target.secretDiagnostics,
          latencyMs: Date.now() - start,
          error: poolCheck.error || 'Verified Uniswap V3 pool check failed.',
        });
        return;
      }

      // Fetch latest block timestamp for freshness verification
      let blockTimestamp: number | null = null;
      let blockAgeSec: number | null = null;
      let isStaleBlock = false;
      try {
        const blkResp = await sendJsonRpc(target.url, {
          jsonrpc: '2.0',
          id: 7,
          method: 'eth_getBlockByNumber',
          params: ['latest', false],
        });
        const blkBody = blkResp.data as { result?: { timestamp?: string } | null };
        if (blkBody?.result?.timestamp) {
          blockTimestamp = Number.parseInt(blkBody.result.timestamp, 16);
          if (Number.isFinite(blockTimestamp) && blockTimestamp > 0) {
            blockAgeSec = Math.max(0, Math.round(Date.now() / 1000 - blockTimestamp));
            isStaleBlock = blockAgeSec > 30;
          }
        }
      } catch {
        // Non-fatal; blockTimestamp stays null
      }

      res.json({
        ok: !isStaleBlock,
        source: target.source,
        healthStatus: isStaleBlock ? 'invalid_response' : 'healthy',
        chainId,
        blockNumber,
        blockTimestamp,
        blockAgeSec,
        isStaleBlock,
        poolCheck,
        upstreamHint: null,
        secretDiagnostics: target.secretDiagnostics,
        latencyMs: Date.now() - start,
        error: isStaleBlock ? `Latest block is stale (${blockAgeSec}s old).` : null,
      });
    } catch (err) {
      const isTimeout = err instanceof Error && err.name === 'AbortError';
      const message = isTimeout
        ? 'Upstream RPC request timed out after 12 seconds.'
        : 'Server proxy could not reach the upstream Arbitrum One RPC endpoint (network/DNS error).';
      res.status(502).json({
        ok: false,
        source: target.source,
        healthStatus: 'network_error',
        chainId: null,
        blockNumber: null,
        poolCheck: null,
        upstreamHint: null,
        secretDiagnostics: target.secretDiagnostics,
        latencyMs: Date.now() - start,
        error: message,
      });
    }
  });

  // Read-only JSON-RPC proxy route for ethers v6 browser requests.
  app.post('/api/rpc', async (req: Request, res: Response) => {
    let target: ReturnType<typeof resolveUpstreamTarget>;
    try {
      target = resolveUpstreamTarget(req);
    } catch (err) {
      res.status(400).json({
        jsonrpc: '2.0',
        id: null,
        error: {
          code: -32602,
          message: err instanceof Error ? err.message : 'Invalid RPC URL.',
        },
      });
      return;
    }

    let validated: ReturnType<typeof validateJsonRpcBody>;
    try {
      validated = validateJsonRpcBody(req.body);
    } catch (err) {
      res.status(400).json({
        jsonrpc: '2.0',
        id: null,
        error: {
          code: -32600,
          message: err instanceof Error ? err.message : 'Invalid JSON-RPC request.',
        },
      });
      return;
    }

    try {
      const result = await sendJsonRpc(target.url, {
        jsonrpc: '2.0',
        id: validated.id,
        method: validated.method,
        params: validated.params,
      });
      res.status(result.status).json(result.data);
    } catch (err) {
      const message =
        err instanceof Error && err.name === 'AbortError'
          ? 'Upstream RPC request timed out after 12 seconds.'
          : 'Server proxy could not reach the upstream Arbitrum One RPC endpoint.';
      res.status(502).json({
        jsonrpc: '2.0',
        id: validated.id,
        error: { code: -32000, message },
      });
    }
  });

  // Local 24/7 background Paper Validation Bot (persists atomically to data/arb-lab-state.json; never stores secrets)
  const paperBot = new LocalPaperBot(() => {
    const check = inspectSecretConfig(process.env.ARBITRUM_RPC_URL);
    return check.sanitizedUrl;
  });

  app.get('/api/bot/state', (_req: Request, res: Response) => {
    res.json(paperBot.getPublicState());
  });

  app.post('/api/bot/start', (req: Request, res: Response) => {
    const body = req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>) : {};
    const state = paperBot.start({
      intervalMs: body.intervalMs,
      rpcMode: body.rpcMode,
      settings: body.settings,
      paperConfig: body.paperConfig,
    });
    res.json(state);
  });

  app.post('/api/bot/stop', (_req: Request, res: Response) => {
    res.json(paperBot.stop());
  });

  app.post('/api/bot/scan-once', async (_req: Request, res: Response) => {
    const state = await paperBot.scanOnce('Manual (24/7 bot)', true);
    res.json(state);
  });

  app.post('/api/bot/config', (req: Request, res: Response) => {
    const body = req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>) : {};
    res.json(
      paperBot.updateConfig({
        intervalMs: body.intervalMs,
        rpcMode: body.rpcMode,
        settings: body.settings,
        paperConfig: body.paperConfig,
      })
    );
  });

  app.post('/api/bot/simulate', (req: Request, res: Response) => {
    const body = req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>) : {};
    const rowId = typeof body.rowId === 'string' ? body.rowId : '';
    const result = paperBot.simulateTrade(rowId);
    res.status(result.ok ? 200 : 400).json(result);
  });

  app.post('/api/bot/reset', (_req: Request, res: Response) => {
    res.json(paperBot.reset());
  });

  app.post('/api/bot/shadow/start', (req: Request, res: Response) => {
    res.json(paperBot.startAutoShadow(req.body));
  });

  app.post('/api/bot/shadow/stop', (_req: Request, res: Response) => {
    res.json(paperBot.stopAutoShadow());
  });

  app.post('/api/bot/shadow/simulate', async (req: Request, res: Response) => {
    const body = req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>) : {};
    const deliberateTest =
      body.deliberateTest === 'slippage' ||
      body.deliberateTest === 'flashloan' ||
      body.deliberateTest === 'strict-repay' ||
      body.deliberateTest === 'rpc-failure'
        ? body.deliberateTest
        : null;
    if (deliberateTest) {
      const result = await paperBot.runShadowDeliberateTest(deliberateTest);
      res.status(result.ok ? 200 : 400).json(result);
      return;
    }
    const rowId = typeof body.rowId === 'string' && body.rowId.trim() ? body.rowId.trim() : undefined;
    const enforceDedup = Boolean(body.enforceDedup);
    const result = await paperBot.runShadowForRow(rowId, { enforceDedup });
    res.status(result.ok ? 200 : result.suppressedDuplicate ? 409 : 400).json(result);
  });

  app.post('/api/bot/shadow/config', (req: Request, res: Response) => {
    res.json(paperBot.updateShadowConfig(req.body));
  });

  app.post('/api/bot/shadow/clear', (_req: Request, res: Response) => {
    res.json(paperBot.clearShadowHistory());
  });

  app.get('/api/scanner/multi-pair', async (req: Request, res: Response) => {
    const secretCheck = inspectSecretConfig(process.env.ARBITRUM_RPC_URL);
    const botState = paperBot.getPublicState();
    const useSecret = Boolean(secretCheck.sanitizedUrl) && botState.rpcMode === 'server-secret';
    const rpcUrl = useSecret ? (secretCheck.sanitizedUrl as string) : DEFAULT_PUBLIC_RPC;
    const rpcSource = useSecret ? 'server-secret' : 'public-default';
    const force = req.query.force === '1' || req.query.force === 'true';
    const result = await runMultiPairScan({
      rpcUrl,
      rpcSource,
      force,
      refEthPriceUsdcFallback: botState.refEthPriceUsdc,
    });
    res.status(result.ok ? 200 : 502).json(result);
  });

  app.get('/api/bot/export', (_req: Request, res: Response) => {
    const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="arb-lab-local-backup-${stamp}.json"`);
    res.send(paperBot.getExportJson());
  });

  // =========================================================================
  // ENGINE A — AI Algorithmic Trading, Market Data, Backtester, Optimizer
  // All market data is fetched live from public exchanges.
  // All Gemini API calls execute strictly server-side.
  // PAPER/SHADOW mode only — live order submission is permanently disabled.
  // =========================================================================
  const aiStore = new AiTradingStore();
  const searchManager = new StrategySearchManager();
  const adaptiveStore = new AdaptiveAiStore();
  const scalpStore = new ScalpPaperStore({
    getAdaptiveConfig: () => adaptiveStore.getState().activeConfig,
  });

  const VALID_INTERVALS = new Set<MarketInterval>(['1m', '3m', '5m', '15m', '1h', '4h', '1d']);
  const VALID_SCALP_INTERVALS = new Set<ScalpInterval>(['1m', '3m', '5m', '15m']);
  const parseScalpInterval = (raw: unknown): ScalpInterval =>
    typeof raw === 'string' && VALID_SCALP_INTERVALS.has(raw as ScalpInterval)
      ? (raw as ScalpInterval)
      : '5m';
  const parseInterval = (raw: unknown): MarketInterval =>
    typeof raw === 'string' && VALID_INTERVALS.has(raw as MarketInterval)
      ? (raw as MarketInterval)
      : '1h';

  app.get('/api/market/klines', async (req: Request, res: Response) => {
    try {
      const symbol = String(req.query.symbol || 'BTCUSDT');
      const interval = parseInterval(req.query.interval);
      const limit = Number(req.query.limit) || 250;
      const force = req.query.force === '1' || req.query.force === 'true';
      const data = await fetchMarketKlines(symbol, interval, limit, force);
      res.json(data);
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.get('/api/market/ticker', async (req: Request, res: Response) => {
    try {
      const symbol = String(req.query.symbol || 'BTCUSDT');
      const force = req.query.force === '1' || req.query.force === 'true';
      const data = await fetchMarketTicker(symbol, force);
      res.json(data);
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.get('/api/market/indicators', async (req: Request, res: Response) => {
    try {
      const symbol = String(req.query.symbol || 'BTCUSDT');
      const interval = parseInterval(req.query.interval);
      const limit = Number(req.query.limit) || 250;
      const force = req.query.force === '1' || req.query.force === 'true';
      const klines = await fetchMarketKlines(symbol, interval, limit, force);
      res.json(buildIndicatorSnapshot(klines));
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.get('/api/ai/state', (_req: Request, res: Response) => {
    res.json(aiStore.getState());
  });

  app.post('/api/ai/market/symbols', (req: Request, res: Response) => {
    try {
      const symbol = String(req.body?.symbol || '');
      const symbols = aiStore.addSymbol(symbol);
      res.json({ ok: true, symbols });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/ai/strategies/generate', async (req: Request, res: Response) => {
    try {
      const prompt = String(req.body?.prompt || '').trim();
      if (prompt.length < 10) {
        res.status(400).json({ error: 'Please describe your strategy in at least 10 characters.' });
        return;
      }
      const symbol = String(req.body?.symbol || 'BTCUSDT').toUpperCase();
      const timeframe = parseInterval(req.body?.timeframe || '1h');
      let marketContext = '';
      try {
        const klines = await fetchMarketKlines(symbol, timeframe, 220);
        const snap = buildIndicatorSnapshot(klines);
        if (snap.latest) {
          marketContext = `${snap.symbol} ${snap.interval} (${snap.source}): close=${snap.latest.close}, RSI14=${snap.latest.rsi14?.toFixed(1) ?? 'n/a'}, ADX14=${snap.latest.adx14?.toFixed(1) ?? 'n/a'}, ATR14=${snap.latest.atr14?.toFixed(2) ?? 'n/a'}, EMA20=${snap.latest.ema20?.toFixed(2) ?? 'n/a'}, EMA50=${snap.latest.ema50?.toFixed(2) ?? 'n/a'}, SuperTrendDir=${snap.latest.supertrendDir ?? 'n/a'}, Regime=${snap.regime}`;
        }
      } catch {
        // Proceed without context if live market call briefly fails
      }
      const generated = await generateStrategyFromPrompt(prompt, {
        symbol,
        timeframe,
        marketContext: marketContext || undefined,
      });
      res.json({ ok: true, ...generated, originalPrompt: prompt });
    } catch (err) {
      res.status(isGeminiConfigured() ? 502 : 503).json({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  app.post('/api/ai/strategies', (req: Request, res: Response) => {
    try {
      const { config, explanation, source, originalPrompt, parentStrategyId } = req.body ?? {};
      const record = aiStore.createStrategy({
        config,
        explanation: explanation ?? {
          entryRationale: 'Rule-based entry logic.',
          exitRationale: 'Rule-based and risk-managed exit logic.',
          marketRegime: 'Requires empirical backtesting.',
          majorRisks: ['Slippage, fees, and regime shifts can erode returns.'],
          weaknesses: ['Unvalidated until tested across out-of-sample data.'],
        },
        source:
          source === 'ai-generated' ||
          source === 'optimized' ||
          source === 'template' ||
          source === 'manual'
            ? source
            : 'manual',
        originalPrompt: typeof originalPrompt === 'string' ? originalPrompt : undefined,
        parentStrategyId: typeof parentStrategyId === 'string' ? parentStrategyId : undefined,
      });
      res.status(201).json({ ok: true, strategy: record, state: aiStore.getState() });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.put('/api/ai/strategies/:id', (req: Request, res: Response) => {
    try {
      const strategy = aiStore.updateStrategy(
        req.params.id,
        req.body?.config,
        typeof req.body?.note === 'string' ? req.body.note : undefined
      );
      res.json({ ok: true, strategy, state: aiStore.getState() });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/ai/strategies/:id/status', (req: Request, res: Response) => {
    try {
      const status = String(req.body?.status || '') as StrategyStatus;
      const strategy = aiStore.updateStrategyStatus(req.params.id, status);
      res.json({ ok: true, strategy, state: aiStore.getState() });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.delete('/api/ai/strategies/:id', (req: Request, res: Response) => {
    try {
      aiStore.deleteStrategy(req.params.id);
      res.json({ ok: true, state: aiStore.getState() });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/ai/backtest', async (req: Request, res: Response) => {
    try {
      const body = req.body ?? {};
      const stateNow = aiStore.getState();
      const strategyRec = body.strategyId
        ? stateNow.strategies.find((s) => s.id === body.strategyId)
        : undefined;
      const config = validateStrategyConfig(body.config ?? strategyRec?.config);
      const limit = Math.max(80, Math.min(1000, Number(body.limit) || 400));
      const startingBalanceUsd = Math.max(
        100,
        Math.min(10_000_000, Number(body.startingBalanceUsd) || stateNow.risk.aiStartingCapitalUsd)
      );

      const klines = await fetchMarketKlines(config.symbol, config.timeframe, limit);
      let htfCandles = null;
      if (config.trendFilter?.enabled) {
        try {
          const htf = await fetchMarketKlines(config.symbol, config.trendFilter.timeframe, 200);
          htfCandles = htf.candles;
        } catch {
          htfCandles = null;
        }
      }

      const result = runBacktestOnCandles({
        strategyId: strategyRec?.id,
        strategyName: strategyRec?.config.name ?? config.name,
        config,
        candles: klines.candles,
        htfCandles,
        source: klines.source,
        validation: klines.validation,
        startingBalanceUsd,
        useMakerFees: Boolean(body.useMakerFees),
        includeFunding:
          body.includeFunding !== undefined ? Boolean(body.includeFunding) : config.marketType === 'perp',
      });
      aiStore.recordBacktest(result);
      res.json({ ok: true, result, state: aiStore.getState() });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.get('/api/ai/backtests', (_req: Request, res: Response) => {
    res.json({ backtests: aiStore.getState().backtests });
  });

  app.post('/api/ai/optimize', async (req: Request, res: Response) => {
    try {
      const body = req.body ?? {};
      const stateNow = aiStore.getState();
      const strategyRec = body.strategyId
        ? stateNow.strategies.find((s) => s.id === body.strategyId)
        : undefined;
      const config = validateStrategyConfig(body.config ?? strategyRec?.config);
      const limit = Math.max(150, Math.min(1000, Number(body.limit) || 500));
      const startingBalanceUsd = Math.max(
        100,
        Math.min(10_000_000, Number(body.startingBalanceUsd) || stateNow.risk.aiStartingCapitalUsd)
      );

      const klines = await fetchMarketKlines(config.symbol, config.timeframe, limit);
      let htfCandles = null;
      if (config.trendFilter?.enabled) {
        try {
          const htf = await fetchMarketKlines(config.symbol, config.trendFilter.timeframe, 200);
          htfCandles = htf.candles;
        } catch {
          htfCandles = null;
        }
      }
      const report = runStrategyOptimization({
        strategyId: strategyRec?.id,
        strategyName: strategyRec?.config.name ?? config.name,
        config,
        candles: klines.candles,
        htfCandles,
        source: klines.source,
        validation: klines.validation,
        startingBalanceUsd,
      });

      if (body.withAiSummary !== false && isGeminiConfigured()) {
        try {
          report.aiAnalysis = await summarizeOptimizationWithGemini(report);
        } catch {
          // Keep numeric report intact even if AI summary call fails
        }
      }

      aiStore.recordOptimization(report);
      res.json({ ok: true, report, state: aiStore.getState() });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.get('/api/ai/optimizations', (_req: Request, res: Response) => {
    res.json({ optimizations: aiStore.getState().optimizations });
  });

  // Resumable Background Strategy Discovery Jobs (Section 14)
  app.get('/api/ai/search/jobs', (_req: Request, res: Response) => {
    res.json({ jobs: searchManager.listJobs() });
  });

  app.get('/api/ai/search/jobs/:id', (req: Request, res: Response) => {
    const job = searchManager.getJob(req.params.id);
    if (!job) {
      res.status(404).json({ error: 'Search job not found.' });
      return;
    }
    res.json({ job });
  });

  app.post('/api/ai/search/jobs', (req: Request, res: Response) => {
    try {
      const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
      const job = searchManager.createJob({
        symbol: typeof body.symbol === 'string' ? body.symbol : 'BTCUSDT',
        interval: typeof body.interval === 'string' ? (body.interval as MarketInterval) : '4h',
        limit: Number(body.limit) || 600,
        startingBalanceUsd: Number(body.startingBalanceUsd) || aiStore.getState().risk.aiStartingCapitalUsd,
        families: Array.isArray(body.families) ? (body.families as never[]) : undefined,
        maxCombinations: Number(body.maxCombinations) || 42,
        concurrency: Number(body.concurrency) || 1,
        includeShort: body.includeShort !== false,
      });
      res.status(202).json({ ok: true, job, jobs: searchManager.listJobs() });
    } catch (err) {
      res.status(409).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/ai/search/jobs/:id/pause', (req: Request, res: Response) => {
    try {
      const job = searchManager.pauseJob(req.params.id);
      res.json({ ok: true, job, jobs: searchManager.listJobs() });
    } catch (err) {
      res.status(404).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/ai/search/jobs/:id/resume', (req: Request, res: Response) => {
    try {
      const job = searchManager.resumeJob(req.params.id);
      res.json({ ok: true, job, jobs: searchManager.listJobs() });
    } catch (err) {
      res.status(404).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/ai/search/jobs/:id/cancel', (req: Request, res: Response) => {
    try {
      const job = searchManager.cancelJob(req.params.id);
      res.json({ ok: true, job, jobs: searchManager.listJobs() });
    } catch (err) {
      res.status(404).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // =========================================================================
  // ARB LAB ADAPTIVE AI ENSEMBLE (PAPER ONLY — LIVE PERMANENTLY LOCKED)
  // =========================================================================
  app.get('/api/adaptive/state', (_req: Request, res: Response) => {
    res.json(adaptiveStore.getState());
  });

  app.post('/api/adaptive/tick', async (_req: Request, res: Response) => {
    try {
      const result = await adaptiveStore.runTick();
      res.json({ ok: true, ...result, state: adaptiveStore.getState() });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/adaptive/engine', (req: Request, res: Response) => {
    const enabled = Boolean(req.body?.enabled);
    res.json({ ok: true, state: adaptiveStore.setAutoEnabled(enabled) });
  });

  app.post('/api/adaptive/pause', (req: Request, res: Response) => {
    const paused = Boolean(req.body?.paused);
    const reason = typeof req.body?.reason === 'string' ? req.body.reason : undefined;
    res.json({ ok: true, state: adaptiveStore.setEmergencyPause(paused, reason) });
  });

  app.post('/api/adaptive/interval', (req: Request, res: Response) => {
    try {
      const interval = parseInterval(req.body?.interval || '4h');
      res.json({ ok: true, state: adaptiveStore.setPrimaryInterval(interval) });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/adaptive/positions/:id/close', async (req: Request, res: Response) => {
    try {
      const trade = await adaptiveStore.closePosition(req.params.id, 'MANUAL');
      res.json({ ok: true, trade, state: adaptiveStore.getState() });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/adaptive/rollback', (req: Request, res: Response) => {
    try {
      const version = Number(req.body?.version);
      res.json({ ok: true, state: adaptiveStore.rollbackToVersion(version) });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/adaptive/apply-config', (req: Request, res: Response) => {
    try {
      const cfg = req.body?.config;
      const reason = typeof req.body?.reason === 'string' ? req.body.reason : 'Manual candidate promotion';
      if (!cfg || typeof cfg !== 'object') {
        res.status(400).json({ error: 'Config object is required.' });
        return;
      }
      res.json({ ok: true, state: adaptiveStore.applyConfig(cfg, reason) });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/adaptive/backtest', async (req: Request, res: Response) => {
    try {
      const symbol = String(req.body?.symbol || 'BTCUSDT');
      const interval = parseInterval(req.body?.interval || '4h');
      const limit = Math.max(120, Math.min(1000, Number(req.body?.limit) || 650));
      const result = await adaptiveStore.runBacktest(symbol, interval, limit);
      res.json({ ok: true, result, state: adaptiveStore.getState() });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/adaptive/validate', async (req: Request, res: Response) => {
    try {
      const symbol = String(req.body?.symbol || 'BTCUSDT');
      const interval = parseInterval(req.body?.interval || '4h');
      const limit = Math.max(180, Math.min(1000, Number(req.body?.limit) || 750));
      const report = await adaptiveStore.runValidation(symbol, interval, limit);
      res.json({ ok: true, report, state: adaptiveStore.getState() });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/adaptive/multi-asset', async (req: Request, res: Response) => {
    try {
      const symbols = Array.isArray(req.body?.symbols) && req.body.symbols.length > 0
        ? req.body.symbols.map((s: unknown) => String(s))
        : ['BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'BNBUSDT'];
      const intervals = Array.isArray(req.body?.intervals) && req.body.intervals.length > 0
        ? req.body.intervals.map((i: unknown) => parseInterval(String(i)))
        : (['1h', '4h', '1d'] as MarketInterval[]);
      const limit = Math.max(180, Math.min(999, Number(req.body?.limit) || 650));
      const report = await adaptiveStore.runMultiAsset(symbols, intervals, limit);
      res.json({ ok: true, report, state: adaptiveStore.getState() });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.get('/api/adaptive/discovery', (_req: Request, res: Response) => {
    res.json({ jobs: adaptiveStore.discovery.listJobs() });
  });

  app.post('/api/adaptive/discovery', (req: Request, res: Response) => {
    try {
      const job = adaptiveStore.discovery.createJob({
        symbol: String(req.body?.symbol || 'BTCUSDT'),
        interval: parseInterval(req.body?.interval || '4h'),
        limit: Number(req.body?.limit) || 650,
        maxCombinations: Number(req.body?.maxCombinations) || 16,
        baseConfig: adaptiveStore.getState().activeConfig,
      });
      res.status(202).json({ ok: true, job, state: adaptiveStore.getState() });
    } catch (err) {
      res.status(409).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/adaptive/discovery/:id/pause', (req: Request, res: Response) => {
    try {
      const job = adaptiveStore.discovery.pauseJob(req.params.id);
      res.json({ ok: true, job, state: adaptiveStore.getState() });
    } catch (err) {
      res.status(404).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/adaptive/discovery/:id/resume', (req: Request, res: Response) => {
    try {
      const job = adaptiveStore.discovery.resumeJob(req.params.id, adaptiveStore.getState().activeConfig);
      res.json({ ok: true, job, state: adaptiveStore.getState() });
    } catch (err) {
      res.status(404).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/adaptive/discovery/:id/cancel', (req: Request, res: Response) => {
    try {
      const job = adaptiveStore.discovery.cancelJob(req.params.id);
      res.json({ ok: true, job, state: adaptiveStore.getState() });
    } catch (err) {
      res.status(404).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // =========================================================================
  // FREQUENT / SCALPING NET-PROFIT ENGINE (PAPER ONLY — LIVE LOCKED)
  // =========================================================================
  app.get('/api/adaptive/scalp/state', (_req: Request, res: Response) => {
    res.json(scalpStore.getState());
  });

  // Read-only cost attribution. This endpoint never writes to PAPER state or config.
  app.post('/api/adaptive/scalp/cost-attribution', (req: Request, res: Response) => {
    try {
      const state = scalpStore.getState();
      const side = req.body?.side === 'SHORT' ? 'SHORT' : 'LONG';
      const rawWinProb = Number(req.body?.winProb);
      const winProb = Number.isFinite(rawWinProb) ? Math.max(0, Math.min(1, rawWinProb)) : 0.5;
      const interval = parseScalpInterval(req.body?.interval);
      const report = buildScalpCostAttribution({
        cfg: state.config,
        makerCfg: state.makerConfig,
        interval,
        side,
        winProb,
        marketType: 'usd_m_perpetual',
      });
      res.json({ ok: true, report });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // Read-only strategy/regime profitability analysis over simulated PAPER closes.
  app.get('/api/adaptive/scalp/profitability', (_req: Request, res: Response) => {
    try {
      const state = scalpStore.getState();
      res.json({ ok: true, report: buildScalpProfitabilityReport(scalpStore.getTradeHistory(500)) });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // Read-only ledger over stored simulated PAPER trade records; never changes trading state.
  app.get('/api/adaptive/scalp/cost-ledger', (_req: Request, res: Response) => {
    try {
      const state = scalpStore.getState();
      res.json({ ok: true, report: buildScalpPaperCostLedger(scalpStore.getTradeHistory(500)) });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/adaptive/scalp/tick', async (_req: Request, res: Response) => {
    try {
      const result = await scalpStore.runTick();
      res.json({ ok: true, ...result, state: scalpStore.getState() });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/adaptive/scalp/engine', (req: Request, res: Response) => {
    res.json({ ok: true, state: scalpStore.setAutoEnabled(Boolean(req.body?.enabled)) });
  });

  app.post('/api/adaptive/scalp/config', (req: Request, res: Response) => {
    try {
      const patch = req.body?.config && typeof req.body.config === 'object' ? req.body.config : req.body ?? {};
      if (req.body?.interval) {
        scalpStore.setIntervalValue(parseScalpInterval(req.body.interval));
      }
      res.json({ ok: true, state: scalpStore.updateConfig(patch) });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/adaptive/scalp/positions/:id/close', async (req: Request, res: Response) => {
    try {
      const trade = await scalpStore.closePosition(req.params.id, 'MANUAL');
      res.json({ ok: true, trade, state: scalpStore.getState() });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/adaptive/scalp/backtest', async (req: Request, res: Response) => {
    try {
      const symbol = String(req.body?.symbol || 'BTCUSDT');
      const interval = parseScalpInterval(req.body?.interval || '5m');
      const limit = Number(req.body?.limit) || 900;
      const report = await scalpStore.runComparisonBacktest(
        symbol,
        interval,
        limit,
        req.body?.config && typeof req.body.config === 'object' ? req.body.config : undefined
      );
      res.json({ ok: true, report, state: scalpStore.getState() });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/adaptive/scalp/optimize', async (req: Request, res: Response) => {
    try {
      const symbol = String(req.body?.symbol || 'BTCUSDT');
      const interval = parseScalpInterval(req.body?.interval || '5m');
      const limit = Number(req.body?.limit) || 900;
      const report = await scalpStore.runOptimization(symbol, interval, limit);
      res.json({ ok: true, report, state: scalpStore.getState() });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/adaptive/scalp/matrix', async (req: Request, res: Response) => {
    try {
      const symbols = Array.isArray(req.body?.symbols) && req.body.symbols.length > 0
        ? req.body.symbols.map((s: unknown) => String(s))
        : ['BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'BNBUSDT'];
      const intervals = Array.isArray(req.body?.intervals) && req.body.intervals.length > 0
        ? req.body.intervals.map((i: unknown) => parseScalpInterval(i))
        : (['1m', '3m', '5m', '15m'] as ScalpInterval[]);
      const limit = Number(req.body?.limit) || 800;
      const report = await scalpStore.runMatrix(symbols, intervals, limit);
      res.json({ ok: true, report, state: scalpStore.getState() });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/adaptive/scalp/optimize-execution', async (req: Request, res: Response) => {
    try {
      const symbol = String(req.body?.symbol || 'BTCUSDT');
      const interval = parseScalpInterval(req.body?.interval || '5m');
      const limit = Math.max(280, Math.min(1000, Number(req.body?.limit) || 1000));
      const report = await scalpStore.runExecutionOptimization(symbol, interval, limit);
      res.json({ ok: true, report, state: scalpStore.getState() });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/adaptive/scalp/matrix-execution', async (req: Request, res: Response) => {
    try {
      const symbols = Array.isArray(req.body?.symbols) && req.body.symbols.length > 0
        ? req.body.symbols.map((s: unknown) => String(s))
        : ['BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'BNBUSDT'];
      const intervals = Array.isArray(req.body?.intervals) && req.body.intervals.length > 0
        ? req.body.intervals.map((i: unknown) => parseScalpInterval(i))
        : (['1m', '3m', '5m', '15m'] as ScalpInterval[]);
      const limit = Math.max(280, Math.min(1000, Number(req.body?.limit) || 900));
      const report = await scalpStore.runExecutionMatrixReport(symbols, intervals, limit);
      res.json({ ok: true, report, state: scalpStore.getState() });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/ai/paper/order', async (req: Request, res: Response) => {
    try {
      const body = req.body ?? {};
      const side = body.side === 'SHORT' ? 'SHORT' : 'LONG';
      const notionalUsd = Number(body.notionalUsd) || 250;
      const pos = await aiStore.openPaperPosition({
        strategyId: typeof body.strategyId === 'string' ? body.strategyId : 'manual_ai',
        strategyName: typeof body.strategyName === 'string' ? body.strategyName : 'Manual AI Paper Order',
        symbol: String(body.symbol || 'BTCUSDT'),
        interval: parseInterval(body.interval || '1h'),
        side,
        marketType: body.marketType === 'spot' ? 'spot' : 'perp',
        notionalUsd,
        stopLossPct: body.stopLossPct !== undefined ? Number(body.stopLossPct) : 2,
        takeProfitPct: body.takeProfitPct !== undefined ? Number(body.takeProfitPct) : 4,
        source: 'manual',
      });
      res.status(201).json({ ok: true, position: pos, state: aiStore.getState() });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/ai/paper/close/:id', async (req: Request, res: Response) => {
    try {
      const trade = await aiStore.closePaperPosition(req.params.id, 'MANUAL');
      res.json({ ok: true, trade, state: aiStore.getState() });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/ai/paper/tick', async (_req: Request, res: Response) => {
    try {
      const result = await aiStore.runEngineTick();
      res.json({ ok: true, ...result, state: aiStore.getState() });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/ai/paper/engine', (req: Request, res: Response) => {
    const enabled = Boolean(req.body?.enabled);
    const engine = aiStore.setAutoEnabled(enabled);
    res.json({ ok: true, engine, state: aiStore.getState() });
  });

  app.post('/api/ai/risk', (req: Request, res: Response) => {
    try {
      const risk = aiStore.updateRiskConfig(req.body ?? {});
      res.json({ ok: true, risk, state: aiStore.getState() });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/ai/assistant', async (req: Request, res: Response) => {
    try {
      const question = String(req.body?.question || '').trim();
      if (!question) {
        res.status(400).json({ error: 'Question cannot be empty.' });
        return;
      }
      const focusSymbol = String(req.body?.symbol || 'BTCUSDT');
      const focusInterval = parseInterval(req.body?.interval || '1h');
      const aiState = aiStore.getState();
      const botState = paperBot.getPublicState();

      let marketSnapshot: Record<string, unknown> | null = null;
      try {
        const klines = await fetchMarketKlines(focusSymbol, focusInterval, 220);
        const ind = buildIndicatorSnapshot(klines);
        marketSnapshot = {
          symbol: ind.symbol,
          interval: ind.interval,
          source: ind.source,
          regime: ind.regime,
          summary: ind.summary,
          latest: ind.latest,
          warnings: ind.validation.warnings,
        };
      } catch {
        marketSnapshot = null;
      }

      const appSnapshot: Record<string, unknown> = {
        mode: 'PAPER/SHADOW ONLY (LIVE LOCKED)',
        timestamp: new Date().toISOString(),
        marketSnapshot,
        aiPortfolio: aiState.summary,
        aiRiskLimits: aiState.risk,
        aiEngineRuntime: aiState.engine,
        aiOpenPositions: aiState.positions.slice(0, 10),
        aiRecentTrades: aiState.trades.slice(0, 10),
        strategies: aiState.strategies.map((s) => ({
          id: s.id,
          name: s.config.name,
          status: s.status,
          symbol: s.config.symbol,
          timeframe: s.config.timeframe,
          direction: s.config.direction,
          lastBacktest: s.lastBacktestSummary ?? null,
        })),
        recentBacktests: aiState.backtests.slice(0, 5).map((b) => ({
          id: b.id,
          strategyName: b.strategyName,
          symbol: b.symbol,
          interval: b.interval,
          metrics: b.metrics,
        })),
        arbitrageStatus: {
          chainId: 42161,
          botRunning: botState.botRunning,
          scannerState: botState.scannerState,
          rpcSource: botState.activeRpcSource,
          lastBlock: botState.lastBlock,
          refEthPriceUsdc: botState.refEthPriceUsdc,
          validScanCount: botState.validScanCount,
          opportunityCount: botState.opportunityCount,
          paperTradesCount: Array.isArray(botState.paperTrades) ? botState.paperTrades.length : 0,
          latestRoutesSample: Array.isArray(botState.latestRows)
            ? botState.latestRows.slice(0, 5).map((r) => ({
                direction: r.directionLabel,
                sizeWeth: r.sizeWeth,
                netUsdc: r.netUsdc,
                status: r.status,
                reason: r.reason,
              }))
            : [],
          shadowSchedulerState: botState.shadowMeta?.schedulerState,
          shadowCycles: botState.shadowMeta?.schedulerCycles,
          shadowSimulationsCount: Array.isArray(botState.shadowSimulations)
            ? botState.shadowSimulations.length
            : 0,
          shadowLastSkipReason: botState.shadowMeta?.lastAutoSkipReason ?? null,
        },
      };

      const { answer, groundingNotes } = await askResearchAssistant(question, appSnapshot);
      const message = {
        id: `msg_${Date.now()}`,
        role: 'assistant' as const,
        content: answer,
        createdAt: new Date().toISOString(),
        groundingNotes,
      };
      aiStore.appendAssistantMessages(question, message);
      res.json({ ok: true, message, state: aiStore.getState() });
    } catch (err) {
      res.status(isGeminiConfigured() ? 502 : 503).json({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  // Mount Vite middleware in dev, static dist in production
  const isProd = process.env.NODE_ENV === 'production';
  if (!isProd) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req: Request, res: Response) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  const server = app.listen(PORT, '0.0.0.0', () => {
    console.log(`Arb Lab server running on http://0.0.0.0:${PORT}`);
    paperBot.resumeIfNeeded();
    aiStore.startScheduler();
    adaptiveStore.startScheduler();
    scalpStore.startScheduler();
    searchManager.recoverOnStartup();
  });

  const handleShutdown = () => {
    paperBot.shutdown();
    aiStore.stopScheduler();
    adaptiveStore.stopScheduler();
    scalpStore.stopScheduler();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 2000).unref();
  };
  process.on('SIGTERM', handleShutdown);
  process.on('SIGINT', handleShutdown);
}

startServer().catch((err) => {
  console.error('Failed to start Arb Lab server:', err);
  process.exit(1);
});
