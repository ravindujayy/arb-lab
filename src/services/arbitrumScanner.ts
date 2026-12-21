import { ethers } from 'ethers';
import {
  ADDRESSES,
  ARBITRUM_CHAIN_ID,
  ARBSYS_ABI,
  ARBSYS_ADDRESS,
  BALANCER_FEES_COLLECTOR_ABI,
  BALANCER_VAULT_ABI,
  ERC20_BALANCE_ABI,
  MULTICALL3_ABI,
  OWNABLE_ABI,
  QUOTER_V2_ABI,
  UNISWAP_V3_FACTORY_ABI,
  UNISWAP_V3_POOL_ABI,
  USDC_DECIMALS,
  WETH_DECIMALS,
} from '../constants.ts';
import type {
  ArbSettings,
  ConfidenceLevel,
  ContractInspectionResult,
  OpportunityStatus,
  PoolSnapshot,
  QuoteRow,
  RpcEndpointCheck,
  RpcTestResult,
  ScanSample,
} from '../types.ts';
import {
  classifyRpcError,
  normalizeRpcUrl,
  parseFeeTierList,
  parsePositiveNumberList,
} from '../utils/format.ts';

const multicallIface = new ethers.Interface(MULTICALL3_ABI);
const arbSysIface = new ethers.Interface(ARBSYS_ABI);
const quoterIface = new ethers.Interface(QUOTER_V2_ABI);
const factoryIface = new ethers.Interface(UNISWAP_V3_FACTORY_ABI);
const poolIface = new ethers.Interface(UNISWAP_V3_POOL_ABI);
const erc20Iface = new ethers.Interface(ERC20_BALANCE_ABI);
const balancerVaultIface = new ethers.Interface(BALANCER_VAULT_ABI);
const balancerFeesIface = new ethers.Interface(BALANCER_FEES_COLLECTOR_ABI);

export const STALE_QUOTE_THRESHOLD_MS = 30_000;
export const FRESH_QUOTE_THRESHOLD_MS = 10_000;
const WETH_LOWER = ADDRESSES.WETH.toLowerCase();
const USDC_LOWER = ADDRESSES.USDC.toLowerCase();

let cachedBalancerCollector: string | null = null;

interface MulticallResult {
  success: boolean;
  returnData: string;
}

function getBrowserProxyUrl(): string {
  if (typeof window !== 'undefined' && window.location?.origin) {
    return `${window.location.origin}/api/rpc`;
  }
  return 'http://127.0.0.1:3000/api/rpc';
}

export function createReadProvider(
  rpcUrl: string,
  useServerProxy = true
): ethers.JsonRpcProvider {
  const cleaned = normalizeRpcUrl(rpcUrl);
  const staticNetwork = ethers.Network.from({
    name: 'arbitrum-one',
    chainId: ARBITRUM_CHAIN_ID,
  });

  if (useServerProxy) {
    const req = new ethers.FetchRequest(getBrowserProxyUrl());
    req.timeout = 12_000;
    req.setHeader('Content-Type', 'application/json');
    if (cleaned) {
      if (!cleaned.startsWith('https://')) {
        throw new Error('Only HTTPS RPC URLs are accepted by the server proxy.');
      }
      req.setHeader('x-rpc-target', cleaned);
    }
    return new ethers.JsonRpcProvider(req, staticNetwork, {
      staticNetwork: true,
      batchMaxCount: 1,
    });
  }

  if (!cleaned) {
    throw new Error('RPC URL is empty. Enter an Arbitrum One HTTPS URL or enable the server proxy.');
  }
  let parsed: URL;
  try {
    parsed = new URL(cleaned);
  } catch {
    throw new Error('Invalid HTTPS RPC URL format.');
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error('RPC URL must start with https:// (or http:// for a local node).');
  }

  const req = new ethers.FetchRequest(parsed.toString());
  req.timeout = 12_000;
  return new ethers.JsonRpcProvider(req, staticNetwork, {
    staticNetwork: true,
    batchMaxCount: 1,
  });
}

/**
 * Explicitly calls eth_chainId and verifies the endpoint serves Arbitrum One (42161).
 */
export async function verifyChainId(provider: ethers.Provider): Promise<number> {
  const rawChainId = await (provider as ethers.JsonRpcApiProvider).send('eth_chainId', []);
  const chainId =
    typeof rawChainId === 'string' ? Number.parseInt(rawChainId, 16) : Number(rawChainId);
  if (!Number.isFinite(chainId)) {
    throw new Error('Invalid eth_chainId response from RPC endpoint.');
  }
  if (chainId !== ARBITRUM_CHAIN_ID) {
    throw new Error(
      `Connected RPC returned chain ID ${chainId}, expected Arbitrum One (${ARBITRUM_CHAIN_ID}).`
    );
  }
  return chainId;
}

/**
 * Tests the configured HTTPS RPC endpoint (via server proxy by default to avoid CORS)
 * and, if provided, the WebSocket endpoint. Returns real chain ID and block number.
 */
function inferHealthStatus(message: string): RpcEndpointCheck['healthStatus'] {
  const lower = message.toLowerCase();
  if (lower.includes('401') || lower.includes('403') || lower.includes('auth') || lower.includes('api key')) {
    return 'auth_error';
  }
  if (lower.includes('429') || lower.includes('rate limit')) {
    return 'rate_limited';
  }
  if (lower.includes('chain id') && lower.includes('expected')) {
    return 'chain_mismatch';
  }
  if (lower.includes('invalid') && (lower.includes('url') || lower.includes('https') || lower.includes('wss'))) {
    return 'config_error';
  }
  if (lower.includes('json') || lower.includes('decode') || lower.includes('pool verification')) {
    return 'invalid_response';
  }
  return 'network_error';
}

async function runPoolVerification(provider: ethers.Provider): Promise<NonNullable<RpcEndpointCheck['poolCheck']>> {
  const poolAddress = '0xC6962004f452bE9203591991D15f6b388e09E8D0';
  try {
    const pool = new ethers.Contract(poolAddress, UNISWAP_V3_POOL_ABI, provider);
    const [token0, token1, fee, slot0] = await Promise.all([
      pool.token0() as Promise<string>,
      pool.token1() as Promise<string>,
      pool.fee() as Promise<bigint>,
      pool.slot0() as Promise<[bigint, bigint]>,
    ]);
    const tokensOk =
      token0.toLowerCase() === WETH_LOWER &&
      token1.toLowerCase() === USDC_LOWER &&
      Number(fee) === 500;
    const sqrtPriceX96 = slot0[0];
    if (!tokensOk || !sqrtPriceX96 || sqrtPriceX96 <= 0n) {
      return {
        ok: false,
        address: poolAddress,
        feeTier: 500,
        verifiedTokens: tokensOk,
        spotPriceUsdc: null,
        error: 'Pool verification mismatch (unexpected token0/token1/fee or empty slot0).',
      };
    }
    const spotPriceUsdc = sqrtPriceX96ToUsdcPerWeth(sqrtPriceX96);
    return {
      ok: spotPriceUsdc !== null && spotPriceUsdc > 0,
      address: poolAddress,
      feeTier: 500,
      verifiedTokens: true,
      spotPriceUsdc,
      error: spotPriceUsdc !== null && spotPriceUsdc > 0 ? null : 'Invalid pool price decoded.',
    };
  } catch (err) {
    return {
      ok: false,
      address: poolAddress,
      feeTier: 500,
      verifiedTokens: false,
      spotPriceUsdc: null,
      error: classifyRpcError(err),
    };
  }
}

export async function testRpcConnection(settings: ArbSettings): Promise<RpcTestResult> {
  const cleanedHttp = normalizeRpcUrl(settings.rpcUrl);
  const cleanedWs = normalizeRpcUrl(settings.wsUrl);
  let httpCheck: RpcEndpointCheck;

  if (settings.useServerProxy) {
    const start = performance.now();
    try {
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
      };
      if (cleanedHttp) {
        headers['x-rpc-target'] = cleanedHttp;
      }
      const res = await fetch('/api/rpc/test', {
        method: 'POST',
        headers,
      });
      const data = (await res.json()) as Partial<RpcEndpointCheck>;
      const fallbackError = res.ok ? null : `HTTP ${res.status} from RPC proxy test.`;
      const errorMsg = data.error ?? fallbackError;
      httpCheck = {
        ok: Boolean(res.ok && data.ok),
        source: data.source ?? (cleanedHttp ? 'custom-https' : 'server-secret'),
        healthStatus:
          data.healthStatus ?? (res.ok && data.ok ? 'healthy' : inferHealthStatus(errorMsg ?? '')),
        chainId: typeof data.chainId === 'number' ? data.chainId : null,
        blockNumber: typeof data.blockNumber === 'number' ? data.blockNumber : null,
        poolCheck: data.poolCheck ?? null,
        upstreamHint: typeof data.upstreamHint === 'string' ? data.upstreamHint : null,
        secretDiagnostics: data.secretDiagnostics ?? null,
        latencyMs:
          typeof data.latencyMs === 'number'
            ? data.latencyMs
            : Math.round(performance.now() - start),
        error: errorMsg,
      };
    } catch (err) {
      const errorMsg = classifyRpcError(err);
      httpCheck = {
        ok: false,
        source: cleanedHttp ? 'custom-https' : 'server-secret',
        healthStatus: inferHealthStatus(errorMsg),
        chainId: null,
        blockNumber: null,
        poolCheck: null,
        upstreamHint: null,
        secretDiagnostics: null,
        latencyMs: Math.round(performance.now() - start),
        error: errorMsg,
      };
    }
  } else {
    const start = performance.now();
    let provider: ethers.JsonRpcProvider | null = null;
    try {
      provider = createReadProvider(cleanedHttp, false);
      const chainId = await verifyChainId(provider);
      const [blockNumber, poolCheck] = await Promise.all([
        provider.getBlockNumber(),
        runPoolVerification(provider),
      ]);
      httpCheck = {
        ok: poolCheck.ok,
        source: 'direct-https',
        healthStatus: poolCheck.ok ? 'healthy' : 'invalid_response',
        chainId,
        blockNumber,
        poolCheck,
        upstreamHint: null,
        secretDiagnostics: null,
        latencyMs: Math.round(performance.now() - start),
        error: poolCheck.ok ? null : poolCheck.error,
      };
    } catch (err) {
      const errorMsg = classifyRpcError(err);
      httpCheck = {
        ok: false,
        source: 'direct-https',
        healthStatus: inferHealthStatus(errorMsg),
        chainId: null,
        blockNumber: null,
        poolCheck: null,
        upstreamHint: null,
        secretDiagnostics: null,
        latencyMs: Math.round(performance.now() - start),
        error: errorMsg,
      };
    } finally {
      provider?.destroy();
    }
  }

  let wsCheck: RpcEndpointCheck | null = null;
  if (cleanedWs) {
    const start = performance.now();
    if (!cleanedWs.startsWith('wss://') && !cleanedWs.startsWith('ws://')) {
      wsCheck = {
        ok: false,
        source: 'websocket',
        healthStatus: 'config_error',
        chainId: null,
        blockNumber: null,
        poolCheck: null,
        latencyMs: 0,
        error: 'WebSocket URL must start with wss:// or ws://.',
      };
    } else {
      let wsProvider: ethers.WebSocketProvider | null = null;
      let timerId: number | undefined;
      try {
        const staticNetwork = ethers.Network.from({
          name: 'arbitrum-one',
          chainId: ARBITRUM_CHAIN_ID,
        });
        wsProvider = new ethers.WebSocketProvider(cleanedWs, staticNetwork);
        const timeoutPromise = new Promise<never>((_resolve, reject) => {
          timerId = window.setTimeout(
            () => reject(new Error('WebSocket connection timed out.')),
            8_000
          );
        });
        const chainId = await Promise.race([verifyChainId(wsProvider), timeoutPromise]);
        const [blockNumber, poolCheck] = await Promise.all([
          Promise.race([wsProvider.getBlockNumber(), timeoutPromise]),
          Promise.race([runPoolVerification(wsProvider), timeoutPromise]),
        ]);
        wsCheck = {
          ok: poolCheck.ok,
          source: 'websocket',
          healthStatus: poolCheck.ok ? 'healthy' : 'invalid_response',
          chainId,
          blockNumber,
          poolCheck,
          latencyMs: Math.round(performance.now() - start),
          error: poolCheck.ok ? null : poolCheck.error,
        };
      } catch (err) {
        const errorMsg = classifyRpcError(err);
        wsCheck = {
          ok: false,
          source: 'websocket',
          healthStatus: inferHealthStatus(errorMsg),
          chainId: null,
          blockNumber: null,
          poolCheck: null,
          latencyMs: Math.round(performance.now() - start),
          error: errorMsg,
        };
      } finally {
        if (timerId !== undefined) window.clearTimeout(timerId);
        if (wsProvider) {
          wsProvider.removeAllListeners();
          void wsProvider.destroy().catch(() => {
            // ignore
          });
        }
      }
    }
  }

  return { http: httpCheck, ws: wsCheck, testedAt: Date.now() };
}

function getMulticallContract(provider: ethers.Provider): ethers.Contract {
  return new ethers.Contract(ADDRESSES.MULTICALL3, MULTICALL3_ABI, provider);
}

/**
 * Resolves real Uniswap V3 WETH/USDC pool addresses via Multicall3 and verifies on-chain
 * that token0(), token1(), and fee() match Arbitrum One WETH, USDC, and requested tier.
 */
export async function resolvePools(
  provider: ethers.Provider,
  feeTiers: number[]
): Promise<Map<number, string | null>> {
  const map = new Map<number, string | null>();
  if (feeTiers.length === 0) return map;

  const calls = feeTiers.map((fee) => ({
    target: ADDRESSES.UNISWAP_V3_FACTORY,
    allowFailure: true,
    callData: factoryIface.encodeFunctionData('getPool', [ADDRESSES.WETH, ADDRESSES.USDC, fee]),
  }));

  const multicall = getMulticallContract(provider);
  const results: MulticallResult[] = await multicall.aggregate3.staticCall(calls);

  const candidates: Array<{ fee: number; addr: string }> = [];
  feeTiers.forEach((fee, i) => {
    const res = results[i];
    if (!res?.success || !res.returnData || res.returnData === '0x') {
      map.set(fee, null);
      return;
    }
    try {
      const decoded = factoryIface.decodeFunctionResult('getPool', res.returnData);
      const poolAddr = decoded[0] as string;
      if (poolAddr && poolAddr !== ethers.ZeroAddress) {
        candidates.push({ fee, addr: poolAddr });
      } else {
        map.set(fee, null);
      }
    } catch {
      map.set(fee, null);
    }
  });

  if (candidates.length === 0) return map;

  // Verify token0, token1, and fee on-chain for each candidate pool
  const verifyCalls = candidates.flatMap((c) => [
    { target: c.addr, allowFailure: true, callData: poolIface.encodeFunctionData('token0', []) },
    { target: c.addr, allowFailure: true, callData: poolIface.encodeFunctionData('token1', []) },
    { target: c.addr, allowFailure: true, callData: poolIface.encodeFunctionData('fee', []) },
  ]);

  const verifyResults: MulticallResult[] = await multicall.aggregate3.staticCall(verifyCalls);

  candidates.forEach((c, idx) => {
    const r0 = verifyResults[idx * 3];
    const r1 = verifyResults[idx * 3 + 1];
    const r2 = verifyResults[idx * 3 + 2];

    if (!r0?.success || !r1?.success || !r2?.success) {
      map.set(c.fee, null);
      return;
    }

    try {
      const t0 = (poolIface.decodeFunctionResult('token0', r0.returnData)[0] as string).toLowerCase();
      const t1 = (poolIface.decodeFunctionResult('token1', r1.returnData)[0] as string).toLowerCase();
      const feeOnChain = Number(poolIface.decodeFunctionResult('fee', r2.returnData)[0] as bigint);
      const tokensMatch =
        (t0 === WETH_LOWER && t1 === USDC_LOWER) || (t0 === USDC_LOWER && t1 === WETH_LOWER);

      if (tokensMatch && feeOnChain === c.fee) {
        map.set(c.fee, c.addr);
      } else {
        map.set(c.fee, null);
      }
    } catch {
      map.set(c.fee, null);
    }
  });

  return map;
}

function sqrtPriceX96ToUsdcPerWeth(sqrtPriceX96: bigint, token0IsWeth = true): number | null {
  if (sqrtPriceX96 <= 0n) return null;
  // On Arbitrum One, token0 is WETH (18 decimals) and token1 is native USDC (6 decimals).
  // price(token1 per token0) = (sqrtPriceX96 / 2^96)^2
  const sqrtP = Number(sqrtPriceX96) / 2 ** 96;
  const rawPrice = sqrtP * sqrtP;
  if (!Number.isFinite(rawPrice) || rawPrice <= 0) return null;
  const price = token0IsWeth
    ? rawPrice * 10 ** (WETH_DECIMALS - USDC_DECIMALS)
    : (1 / rawPrice) * 10 ** (WETH_DECIMALS - USDC_DECIMALS);
  return Number.isFinite(price) && price > 0 ? price : null;
}

async function ensureBalancerCollector(provider: ethers.Provider): Promise<string | null> {
  if (cachedBalancerCollector) return cachedBalancerCollector;
  try {
    const vault = new ethers.Contract(ADDRESSES.BALANCER_VAULT, BALANCER_VAULT_ABI, provider);
    const collector = (await vault.getProtocolFeesCollector()) as string;
    if (collector && ethers.isAddress(collector) && collector !== ethers.ZeroAddress) {
      cachedBalancerCollector = collector;
      return collector;
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Executes a real-time, batched Arbitrum One WETH/USDC arbitrage scan:
 * - Reads live pool slot0, active liquidity, WETH/USDC token balances
 * - Reads live Balancer V2 flash-loan fee percentage
 * - Quotes both directions across all configured trade sizes via QuoterV2 (Multicall3)
 * - Computes complete net profit reconciliation in both WETH and USDC
 */
export async function runArbScan(params: {
  provider: ethers.Provider;
  settings: ArbSettings;
  poolMap: Map<number, string | null>;
  trigger: string;
}): Promise<ScanSample> {
  const { provider, settings, poolMap, trigger } = params;
  const tradeSizes = parsePositiveNumberList(settings.tradeSizesText);
  const feeTiers = parseFeeTierList(settings.feeTiersText);

  if (tradeSizes.length === 0) {
    throw new Error('Configure at least one positive trade size in Settings.');
  }
  if (feeTiers.length < 2) {
    throw new Error('Configure at least two different Uniswap V3 fee tiers (e.g., 500, 3000).');
  }

  const scanStart = performance.now();
  const multicall = getMulticallContract(provider);

  const verifiedPools = feeTiers
    .map((fee) => ({ fee, address: poolMap.get(fee) ?? null }))
    .filter((entry): entry is { fee: number; address: string } => Boolean(entry.address));

  // Fetch Balancer fee collector address once and cache it (concurrent with feeData)
  const [collectorAddr, feeData] = await Promise.all([
    ensureBalancerCollector(provider),
    provider.getFeeData().catch(() => null),
  ]);

  // Build Leg 1 requests (unique (size, tierA) pairs with an existing verified pool)
  interface Leg1Request {
    sizeWeth: number;
    sizeWei: bigint;
    tierA: number;
  }
  const leg1Requests: Leg1Request[] = [];
  for (const sizeWeth of tradeSizes) {
    const sizeWei = ethers.parseUnits(sizeWeth.toString(), WETH_DECIMALS);
    for (const tierA of feeTiers) {
      if (poolMap.get(tierA)) {
        leg1Requests.push({ sizeWeth, sizeWei, tierA });
      }
    }
  }

  // Batch 1 layout:
  // [0]: ArbSys.arbBlockNumber() (true Arbitrum One L2 block number)
  // [1]: Multicall3.getBlockNumber() (estimated Ethereum L1 block number on Arbitrum Nitro)
  // [2]: blockTimestamp
  // [3]: basefee
  // [4]: Balancer flashLoanFeePercentage (optional if collector resolved)
  // [poolStart .. poolStart + verifiedPools.length*4 - 1]: slot0, liquidity, wethBal, usdcBal per pool
  // [leg1Start .. end]: QuoterV2 Leg 1 quotes (WETH -> USDC)
  const hasCollector = Boolean(collectorAddr);
  const poolStart = hasCollector ? 5 : 4;
  const leg1Start = poolStart + verifiedPools.length * 4;

  const batch1Calls = [
    {
      target: ARBSYS_ADDRESS,
      allowFailure: true,
      callData: arbSysIface.encodeFunctionData('arbBlockNumber', []),
    },
    {
      target: ADDRESSES.MULTICALL3,
      allowFailure: true,
      callData: multicallIface.encodeFunctionData('getBlockNumber', []),
    },
    {
      target: ADDRESSES.MULTICALL3,
      allowFailure: true,
      callData: multicallIface.encodeFunctionData('getCurrentBlockTimestamp', []),
    },
    {
      target: ADDRESSES.MULTICALL3,
      allowFailure: true,
      callData: multicallIface.encodeFunctionData('getBasefee', []),
    },
    ...(hasCollector && collectorAddr
      ? [
          {
            target: collectorAddr,
            allowFailure: true,
            callData: balancerFeesIface.encodeFunctionData('getFlashLoanFeePercentage', []),
          },
        ]
      : []),
    ...verifiedPools.flatMap((p) => [
      {
        target: p.address,
        allowFailure: true,
        callData: poolIface.encodeFunctionData('slot0', []),
      },
      {
        target: p.address,
        allowFailure: true,
        callData: poolIface.encodeFunctionData('liquidity', []),
      },
      {
        target: ADDRESSES.WETH,
        allowFailure: true,
        callData: erc20Iface.encodeFunctionData('balanceOf', [p.address]),
      },
      {
        target: ADDRESSES.USDC,
        allowFailure: true,
        callData: erc20Iface.encodeFunctionData('balanceOf', [p.address]),
      },
    ]),
    ...leg1Requests.map((req) => ({
      target: ADDRESSES.QUOTER_V2,
      allowFailure: true,
      callData: quoterIface.encodeFunctionData('quoteExactInputSingle', [
        {
          tokenIn: ADDRESSES.WETH,
          tokenOut: ADDRESSES.USDC,
          amountIn: req.sizeWei,
          fee: req.tierA,
          sqrtPriceLimitX96: 0n,
        },
      ]),
    })),
  ];

  const batch1Raw: MulticallResult[] = await multicall.aggregate3.staticCall(batch1Calls);

  // Block metadata (L2 block via ArbSys; L1 reference block via Multicall3)
  let blockNumber = 0;
  let l1BlockNumber: number | null = null;
  let blockTimestamp = 0;
  let baseFeeWei: bigint | null = null;

  if (batch1Raw[0]?.success && batch1Raw[0].returnData !== '0x') {
    blockNumber = Number(
      arbSysIface.decodeFunctionResult('arbBlockNumber', batch1Raw[0].returnData)[0] as bigint
    );
  }
  if (batch1Raw[1]?.success && batch1Raw[1].returnData !== '0x') {
    l1BlockNumber = Number(
      multicallIface.decodeFunctionResult('getBlockNumber', batch1Raw[1].returnData)[0] as bigint
    );
  }
  if (blockNumber <= 0) {
    throw new Error('RPC did not return a valid Arbitrum One L2 block number from ArbSys.');
  }
  if (batch1Raw[2]?.success && batch1Raw[2].returnData !== '0x') {
    blockTimestamp = Number(
      multicallIface.decodeFunctionResult(
        'getCurrentBlockTimestamp',
        batch1Raw[2].returnData
      )[0] as bigint
    );
  }
  if (batch1Raw[3]?.success && batch1Raw[3].returnData !== '0x') {
    baseFeeWei = multicallIface.decodeFunctionResult(
      'getBasefee',
      batch1Raw[3].returnData
    )[0] as bigint;
  }

  // Balancer V2 on-chain flash-loan fee percentage (1e18 = 100%, so 1e16 = 1%)
  let onChainBalancerFeePct: number | null = null;
  if (hasCollector && batch1Raw[4]?.success && batch1Raw[4].returnData !== '0x') {
    try {
      const feeRaw = balancerFeesIface.decodeFunctionResult(
        'getFlashLoanFeePercentage',
        batch1Raw[4].returnData
      )[0] as bigint;
      const pct = Number(ethers.formatUnits(feeRaw, 16));
      if (Number.isFinite(pct) && pct >= 0) {
        onChainBalancerFeePct = pct;
      }
    } catch {
      onChainBalancerFeePct = null;
    }
  }

  // Use explicit user override if > 0; otherwise strictly use live on-chain Balancer fee
  const effectiveFlashFeePct: number | null =
    settings.flashLoanFeePct > 0 ? settings.flashLoanFeePct : onChainBalancerFeePct;
  const flashLoanFeeSource: QuoteRow['flashLoanFeeSource'] =
    settings.flashLoanFeePct > 0
      ? 'override'
      : onChainBalancerFeePct !== null
        ? 'on-chain'
        : 'unknown';

  // Decode pool snapshots (slot0 spot price, tick, liquidity, WETH/USDC balances)
  const poolSnapshots: PoolSnapshot[] = verifiedPools.map((p, idx) => {
    const base = poolStart + idx * 4;
    const slot0Res = batch1Raw[base];
    const liqRes = batch1Raw[base + 1];
    const wethRes = batch1Raw[base + 2];
    const usdcRes = batch1Raw[base + 3];

    let spotPriceUsdc: number | null = null;
    let tick: number | null = null;
    let liquidity: string | null = null;
    let wethBalance: number | null = null;
    let usdcBalance: number | null = null;

    if (slot0Res?.success && slot0Res.returnData !== '0x') {
      try {
        const s0 = poolIface.decodeFunctionResult('slot0', slot0Res.returnData);
        spotPriceUsdc = sqrtPriceX96ToUsdcPerWeth(s0[0] as bigint);
        tick = Number(s0[1] as bigint);
      } catch {
        spotPriceUsdc = null;
      }
    }
    if (liqRes?.success && liqRes.returnData !== '0x') {
      try {
        const liq = poolIface.decodeFunctionResult('liquidity', liqRes.returnData)[0] as bigint;
        liquidity = liq.toString();
      } catch {
        liquidity = null;
      }
    }
    if (wethRes?.success && wethRes.returnData !== '0x') {
      try {
        const bal = erc20Iface.decodeFunctionResult('balanceOf', wethRes.returnData)[0] as bigint;
        wethBalance = Number(ethers.formatUnits(bal, WETH_DECIMALS));
      } catch {
        wethBalance = null;
      }
    }
    if (usdcRes?.success && usdcRes.returnData !== '0x') {
      try {
        const bal = erc20Iface.decodeFunctionResult('balanceOf', usdcRes.returnData)[0] as bigint;
        usdcBalance = Number(ethers.formatUnits(bal, USDC_DECIMALS));
      } catch {
        usdcBalance = null;
      }
    }

    return {
      feeTier: p.fee,
      address: p.address,
      verified: true,
      spotPriceUsdc,
      tick,
      liquidity,
      wethBalance,
      usdcBalance,
    };
  });

  // Include missing pools clearly so UI shows them honestly
  for (const fee of feeTiers) {
    if (!poolMap.get(fee)) {
      poolSnapshots.push({
        feeTier: fee,
        address: '',
        verified: false,
        spotPriceUsdc: null,
        tick: null,
        liquidity: null,
        wethBalance: null,
        usdcBalance: null,
        error: 'Pool not deployed or failed verification on Arbitrum One',
      });
    }
  }
  poolSnapshots.sort((a, b) => a.feeTier - b.feeTier);

  // Reference ETH/USDC price from the verified pool with highest active liquidity
  let refEthPriceUsdc: number | null = null;
  let bestPoolLiq = -1n;
  for (const snap of poolSnapshots) {
    if (snap.spotPriceUsdc !== null && snap.liquidity) {
      const l = BigInt(snap.liquidity);
      if (l > bestPoolLiq) {
        bestPoolLiq = l;
        refEthPriceUsdc = snap.spotPriceUsdc;
      }
    }
  }

  // Gas cost (UNKNOWN if unavailable — never pretend gas is 0!)
  const gasPriceWei = feeData?.gasPrice ?? feeData?.maxFeePerGas ?? baseFeeWei ?? null;
  const gasPriceGwei =
    gasPriceWei !== null && gasPriceWei > 0n
      ? Number(ethers.formatUnits(gasPriceWei, 'gwei'))
      : null;
  const gasCostWeth =
    gasPriceWei !== null && gasPriceWei > 0n
      ? Number(
          ethers.formatUnits(
            gasPriceWei * BigInt(Math.max(0, Math.round(settings.gasUnits))),
            WETH_DECIMALS
          )
        )
      : null;

  // Decode Leg 1 quotes (WETH -> USDC) + initializedTicksCrossed + gasEstimate
  const leg1Outputs = new Map<
    string,
    { amountOut: bigint; ticksCrossed: number; gasEstimate: number }
  >();
  leg1Requests.forEach((req, idx) => {
    const res = batch1Raw[leg1Start + idx];
    if (!res?.success || !res.returnData || res.returnData === '0x') return;
    try {
      const decoded = quoterIface.decodeFunctionResult('quoteExactInputSingle', res.returnData);
      const amountOut = decoded[0] as bigint;
      const ticksCrossed = Number(decoded[2] as bigint);
      const gasEstimate = Number(decoded[3] as bigint);
      if (amountOut > 0n) {
        leg1Outputs.set(`${req.sizeWeth}:${req.tierA}`, {
          amountOut,
          ticksCrossed,
          gasEstimate: Number.isFinite(gasEstimate) ? gasEstimate : 0,
        });
      }
    } catch {
      // Leave absent so route marks INSUFFICIENT DATA
    }
  });

  // Batch 2: Exact Leg 2 quotes (USDC -> WETH) using exact Leg 1 output
  interface Leg2Request {
    sizeWeth: number;
    tierA: number;
    tierB: number;
    usdcInWei: bigint;
  }
  const leg2Requests: Leg2Request[] = [];
  for (const sizeWeth of tradeSizes) {
    for (const tierA of feeTiers) {
      const leg1 = leg1Outputs.get(`${sizeWeth}:${tierA}`);
      if (!leg1) continue;
      for (const tierB of feeTiers) {
        if (tierA === tierB) continue;
        if (!poolMap.get(tierB)) continue;
        leg2Requests.push({ sizeWeth, tierA, tierB, usdcInWei: leg1.amountOut });
      }
    }
  }

  const leg2Outputs = new Map<
    string,
    { amountOut: bigint; ticksCrossed: number; gasEstimate: number }
  >();
  if (leg2Requests.length > 0) {
    const leg2Calls = leg2Requests.map((req) => ({
      target: ADDRESSES.QUOTER_V2,
      allowFailure: true,
      callData: quoterIface.encodeFunctionData('quoteExactInputSingle', [
        {
          tokenIn: ADDRESSES.USDC,
          tokenOut: ADDRESSES.WETH,
          amountIn: req.usdcInWei,
          fee: req.tierB,
          sqrtPriceLimitX96: 0n,
        },
      ]),
    }));

    const batch2Raw: MulticallResult[] = await multicall.aggregate3.staticCall(leg2Calls);
    leg2Requests.forEach((req, idx) => {
      const res = batch2Raw[idx];
      if (!res?.success || !res.returnData || res.returnData === '0x') return;
      try {
        const decoded = quoterIface.decodeFunctionResult('quoteExactInputSingle', res.returnData);
        const amountOut = decoded[0] as bigint;
        const ticksCrossed = Number(decoded[2] as bigint);
        const gasEstimate = Number(decoded[3] as bigint);
        if (amountOut > 0n) {
          leg2Outputs.set(`${req.sizeWeth}:${req.tierA}:${req.tierB}`, {
            amountOut,
            ticksCrossed,
            gasEstimate: Number.isFinite(gasEstimate) ? gasEstimate : 0,
          });
        }
      } catch {
        // Leave absent
      }
    });
  }

  const spotByFee = new Map<number, number | null>();
  for (const snap of poolSnapshots) {
    spotByFee.set(snap.feeTier, snap.spotPriceUsdc);
  }
  const gasUnitsUsed = Math.max(0, Math.round(settings.gasUnits));

  const now = Date.now();
  const scanLatencyMs = Math.max(1, Math.round(performance.now() - scanStart));
  const quoteAgeMs =
    blockTimestamp > 0 ? Math.max(0, now - blockTimestamp * 1000) : STALE_QUOTE_THRESHOLD_MS + 1;
  const isStale = blockTimestamp <= 0 || quoteAgeMs > STALE_QUOTE_THRESHOLD_MS;

  const rows: QuoteRow[] = [];
  let hadOpportunity = false;
  let bestNetWeth: number | null = null;
  let bestNetUsdc: number | null = null;
  let optimalSizeWeth: number | null = null;

  for (const sizeWeth of tradeSizes) {
    const slippageBufferWeth = sizeWeth * (Math.max(0, settings.slippageBufferPct) / 100);

    for (const tierA of feeTiers) {
      for (const tierB of feeTiers) {
        if (tierA === tierB) continue;

        // Flash loan swaps WETH -> USDC on sellPool (tierA), then USDC -> WETH on buyPool (tierB)
        const sellPoolFee = tierA;
        const buyPoolFee = tierB;
        const directionLabel = `Buy WETH on ${buyPoolFee} → Sell WETH on ${sellPoolFee}`;
        const rowId = `${now}-${blockNumber}-${sizeWeth}-${tierA}-${tierB}`;

        const hasPoolA = Boolean(poolMap.get(tierA));
        const hasPoolB = Boolean(poolMap.get(tierB));

        const flashLoanFeeWeth =
          effectiveFlashFeePct !== null ? sizeWeth * (effectiveFlashFeePct / 100) : null;
        const flashLoanFeeUsdc =
          flashLoanFeeWeth !== null && refEthPriceUsdc !== null
            ? flashLoanFeeWeth * refEthPriceUsdc
            : null;
        const gasCostUsdc =
          gasCostWeth !== null && refEthPriceUsdc !== null ? gasCostWeth * refEthPriceUsdc : null;
        const slippageBufferUsdc =
          refEthPriceUsdc !== null ? slippageBufferWeth * refEthPriceUsdc : null;

        if (!hasPoolA || !hasPoolB) {
          rows.push({
            id: rowId,
            timestamp: now,
            blockNumber,
            blockTimestamp,
            sizeWeth,
            tierA,
            tierB,
            buyPoolFee,
            sellPoolFee,
            directionLabel,
            usdcOut: null,
            wethOut: null,
            refEthPriceUsdc,
            buyPriceUsdc: null,
            sellPriceUsdc: null,
            grossWeth: null,
            grossUsdc: null,
            spreadBeforeUniFeesUsdc: null,
            uniTradingFeesUsdc: null,
            flashLoanFeePct: effectiveFlashFeePct,
            flashLoanFeeSource,
            flashLoanFeeWeth,
            flashLoanFeeUsdc,
            gasPriceGwei,
            gasCostWeth,
            gasCostUsdc,
            slippageBufferWeth,
            slippageBufferUsdc,
            buffersTotalWeth:
              flashLoanFeeWeth !== null ? flashLoanFeeWeth + slippageBufferWeth : null,
            totalEstimatedCostsUsdc: null,
            netWeth: null,
            netUsdc: null,
            netProfitPct: null,
            ticksCrossedLeg1: null,
            ticksCrossedLeg2: null,
            scanLatencyMs,
            quoteAgeMs,
            confidence: 'Unavailable',
            confidenceNote: 'Missing or unverified Arbitrum One pool',
            status: 'INSUFFICIENT DATA',
            reason: `Pool ${!hasPoolA ? tierA : tierB} not deployed or failed token verification`,
            trigger,
          });
          continue;
        }

        const leg1 = leg1Outputs.get(`${sizeWeth}:${tierA}`);
        const leg2 = leg2Outputs.get(`${sizeWeth}:${tierA}:${tierB}`);

        if (!leg1 || !leg2) {
          rows.push({
            id: rowId,
            timestamp: now,
            blockNumber,
            blockTimestamp,
            sizeWeth,
            tierA,
            tierB,
            buyPoolFee,
            sellPoolFee,
            directionLabel,
            usdcOut: leg1 ? Number(ethers.formatUnits(leg1.amountOut, USDC_DECIMALS)) : null,
            wethOut: null,
            refEthPriceUsdc,
            buyPriceUsdc: null,
            sellPriceUsdc: leg1
              ? Number(ethers.formatUnits(leg1.amountOut, USDC_DECIMALS)) / sizeWeth
              : null,
            grossWeth: null,
            grossUsdc: null,
            spreadBeforeUniFeesUsdc: null,
            uniTradingFeesUsdc: null,
            flashLoanFeePct: effectiveFlashFeePct,
            flashLoanFeeSource,
            flashLoanFeeWeth,
            flashLoanFeeUsdc,
            gasPriceGwei,
            gasCostWeth,
            gasCostUsdc,
            slippageBufferWeth,
            slippageBufferUsdc,
            buffersTotalWeth:
              flashLoanFeeWeth !== null ? flashLoanFeeWeth + slippageBufferWeth : null,
            totalEstimatedCostsUsdc: null,
            netWeth: null,
            netUsdc: null,
            netProfitPct: null,
            ticksCrossedLeg1: leg1?.ticksCrossed ?? null,
            ticksCrossedLeg2: null,
            scanLatencyMs,
            quoteAgeMs,
            confidence: 'Unavailable',
            confidenceNote: 'QuoterV2 swap simulation reverted or zero liquidity',
            status: 'INSUFFICIENT DATA',
            reason: !leg1
              ? `Leg 1 quote (${sellPoolFee}) reverted or insufficient liquidity`
              : `Leg 2 quote (${buyPoolFee}) reverted or insufficient liquidity`,
            trigger,
          });
          continue;
        }

        const usdcOut = Number(ethers.formatUnits(leg1.amountOut, USDC_DECIMALS));
        const wethOut = Number(ethers.formatUnits(leg2.amountOut, WETH_DECIMALS));
        const sellPriceUsdc = usdcOut / sizeWeth;
        const buyPriceUsdc = wethOut > 0 ? usdcOut / wethOut : null;
        const effectiveRefPrice = refEthPriceUsdc ?? sellPriceUsdc;

        // QuoterV2 already deducts Uniswap V3 pool fees & real tick price impact!
        const grossWeth = wethOut - sizeWeth;
        const grossUsdc = grossWeth * effectiveRefPrice;

        // Uniswap V3 deducts fee/1e6 from each leg's amountIn (informational only; already embedded in QuoterV2 output)
        const uniFeeLeg1Usdc = sizeWeth * effectiveRefPrice * (sellPoolFee / 1_000_000);
        const uniFeeLeg2Usdc = usdcOut * (buyPoolFee / 1_000_000);
        const uniTradingFeesUsdc = uniFeeLeg1Usdc + uniFeeLeg2Usdc;
        const spreadBeforeUniFeesUsdc = grossUsdc + uniTradingFeesUsdc;

        // Price impact vs each pool's live spot price (positive = worse than spot due to fee + slippage)
        const spotLeg1 = spotByFee.get(sellPoolFee) ?? null;
        const spotLeg2 = spotByFee.get(buyPoolFee) ?? null;
        const priceImpactPctLeg1 =
          spotLeg1 && spotLeg1 > 0 ? ((spotLeg1 - sellPriceUsdc) / spotLeg1) * 100 : null;
        const priceImpactPctLeg2 =
          spotLeg2 && spotLeg2 > 0 && buyPriceUsdc !== null
            ? ((buyPriceUsdc - spotLeg2) / spotLeg2) * 100
            : null;

        const allCostsKnown =
          gasCostWeth !== null &&
          gasCostUsdc !== null &&
          flashLoanFeeWeth !== null &&
          flashLoanFeeUsdc !== null &&
          slippageBufferUsdc !== null &&
          refEthPriceUsdc !== null;

        const buffersTotalWeth =
          flashLoanFeeWeth !== null ? flashLoanFeeWeth + slippageBufferWeth : null;

        // Post-quote explicit costs ONLY so grossUsdc - totalEstimatedCostsUsdc === netUsdc exactly.
        // Embedded Uniswap V3 pool fees are already inside QuoterV2 outputs and are NOT deducted again.
        const totalEstimatedCostsUsdc = allCostsKnown
          ? flashLoanFeeUsdc + gasCostUsdc + slippageBufferUsdc
          : null;

        const netWeth =
          gasCostWeth !== null && flashLoanFeeWeth !== null
            ? grossWeth - flashLoanFeeWeth - gasCostWeth - slippageBufferWeth
            : null;
        const netUsdc =
          netWeth !== null && refEthPriceUsdc !== null ? netWeth * refEthPriceUsdc : null;
        const netProfitPct =
          netUsdc !== null && refEthPriceUsdc !== null && sizeWeth > 0
            ? (netUsdc / (sizeWeth * refEthPriceUsdc)) * 100
            : null;

        // Track optimal trade size (highest estimated net profit; never assumes largest is best)
        if (netWeth !== null && (bestNetWeth === null || netWeth > bestNetWeth)) {
          bestNetWeth = netWeth;
          bestNetUsdc = netUsdc;
          optimalSizeWeth = sizeWeth;
        }

        // Confidence / data quality scoring
        const maxTicks = Math.max(leg1.ticksCrossed, leg2.ticksCrossed);
        let confidence: ConfidenceLevel = 'High';
        let confidenceNote = 'Verified pools · live QuoterV2 & on-chain fees';

        if (!allCostsKnown || isStale) {
          confidence = 'Low';
          confidenceNote = isStale
            ? `Quote age ${(quoteAgeMs / 1000).toFixed(1)}s exceeds freshness window`
            : 'One or more cost inputs returned UNKNOWN';
        } else if (quoteAgeMs > FRESH_QUOTE_THRESHOLD_MS || maxTicks >= 3) {
          confidence = 'Medium';
          confidenceNote =
            maxTicks >= 3
              ? `Higher price impact (${maxTicks} ticks crossed)`
              : `Quote age ${(quoteAgeMs / 1000).toFixed(1)}s`;
        } else if (flashLoanFeeSource === 'override') {
          confidence = 'Medium';
          confidenceNote = 'Using manual flash-loan fee override';
        }

        const threshold = settings.minNetProfitWeth + settings.uncertaintyBufferWeth;
        let status: OpportunityStatus = 'NOT PROFITABLE';
        let reason: string | undefined;

        if (isStale) {
          status = 'INSUFFICIENT DATA';
          reason = `Stale quote (${(quoteAgeMs / 1000).toFixed(1)}s old)`;
        } else if (!allCostsKnown || netWeth === null) {
          status = 'INSUFFICIENT DATA';
          const missing: string[] = [];
          if (gasCostWeth === null) missing.push('gas price');
          if (flashLoanFeeWeth === null) missing.push('Balancer flash-loan fee');
          if (refEthPriceUsdc === null) missing.push('reference ETH/USDC price');
          reason = `UNKNOWN cost input: ${missing.join(', ')}`;
        } else if (netWeth > threshold) {
          status = 'PROFITABLE (ESTIMATED)';
          hadOpportunity = true;
        }

        rows.push({
          id: rowId,
          timestamp: now,
          blockNumber,
          blockTimestamp,
          sizeWeth,
          tierA,
          tierB,
          buyPoolFee,
          sellPoolFee,
          directionLabel,
          usdcOut,
          wethOut,
          refEthPriceUsdc,
          buyPriceUsdc,
          sellPriceUsdc,
          grossWeth,
          grossUsdc,
          spreadBeforeUniFeesUsdc,
          uniTradingFeesUsdc,
          flashLoanFeePct: effectiveFlashFeePct,
          flashLoanFeeSource,
          flashLoanFeeWeth,
          flashLoanFeeUsdc,
          gasPriceGwei,
          gasCostWeth,
          gasCostUsdc,
          slippageBufferWeth,
          slippageBufferUsdc,
          buffersTotalWeth,
          totalEstimatedCostsUsdc,
          netWeth,
          netUsdc,
          netProfitPct,
          ticksCrossedLeg1: leg1.ticksCrossed,
          ticksCrossedLeg2: leg2.ticksCrossed,
          quoterGasLeg1: leg1.gasEstimate || null,
          quoterGasLeg2: leg2.gasEstimate || null,
          gasUnitsUsed,
          priceImpactPctLeg1,
          priceImpactPctLeg2,
          scanLatencyMs,
          quoteAgeMs,
          confidence,
          confidenceNote,
          status,
          reason,
          trigger,
        });
      }
    }
  }

  return {
    timestamp: now,
    blockNumber,
    l1BlockNumber,
    scanLatencyMs,
    quoteAgeMs,
    gasPriceGwei,
    gasCostWeth,
    refEthPriceUsdc,
    balancerFeePct: effectiveFlashFeePct,
    hadOpportunity,
    bestNetWeth,
    bestNetUsdc,
    optimalSizeWeth,
    poolSnapshots,
    rows,
    trigger,
  };
}

/**
 * Re-quotes a single route for Paper Trading delayed execution simulation.
 */
export async function requoteSingleRoute(params: {
  provider: ethers.Provider;
  settings: ArbSettings;
  sizeWeth: number;
  tierA: number;
  tierB: number;
}): Promise<{
  blockNumber: number;
  netWeth: number | null;
  gasCostWeth: number;
  requoteLatencyMs: number;
  error?: string;
}> {
  const { provider, settings, sizeWeth, tierA, tierB } = params;
  const start = performance.now();
  const multicall = getMulticallContract(provider);
  const sizeWei = ethers.parseUnits(sizeWeth.toString(), WETH_DECIMALS);

  const [collectorAddr, feeData] = await Promise.all([
    ensureBalancerCollector(provider),
    provider.getFeeData().catch(() => null),
  ]);

  const batch1Calls = [
    {
      target: ARBSYS_ADDRESS,
      allowFailure: true,
      callData: arbSysIface.encodeFunctionData('arbBlockNumber', []),
    },
    {
      target: ADDRESSES.MULTICALL3,
      allowFailure: true,
      callData: multicallIface.encodeFunctionData('getBasefee', []),
    },
    {
      target: ADDRESSES.QUOTER_V2,
      allowFailure: true,
      callData: quoterIface.encodeFunctionData('quoteExactInputSingle', [
        {
          tokenIn: ADDRESSES.WETH,
          tokenOut: ADDRESSES.USDC,
          amountIn: sizeWei,
          fee: tierA,
          sqrtPriceLimitX96: 0n,
        },
      ]),
    },
    ...(collectorAddr
      ? [
          {
            target: collectorAddr,
            allowFailure: true,
            callData: balancerFeesIface.encodeFunctionData('getFlashLoanFeePercentage', []),
          },
        ]
      : []),
  ];

  const batch1: MulticallResult[] = await multicall.aggregate3.staticCall(batch1Calls);

  let blockNumber = 0;
  let baseFeeWei: bigint | null = null;
  if (batch1[0]?.success && batch1[0].returnData !== '0x') {
    blockNumber = Number(
      arbSysIface.decodeFunctionResult('arbBlockNumber', batch1[0].returnData)[0] as bigint
    );
  }
  if (batch1[1]?.success && batch1[1].returnData !== '0x') {
    baseFeeWei = multicallIface.decodeFunctionResult('getBasefee', batch1[1].returnData)[0] as bigint;
  }

  let onChainFlashFeePct: number | null = null;
  if (collectorAddr && batch1[3]?.success && batch1[3].returnData !== '0x') {
    try {
      const feeRaw = balancerFeesIface.decodeFunctionResult(
        'getFlashLoanFeePercentage',
        batch1[3].returnData
      )[0] as bigint;
      const pct = Number(ethers.formatUnits(feeRaw, 16));
      if (Number.isFinite(pct) && pct >= 0) {
        onChainFlashFeePct = pct;
      }
    } catch {
      onChainFlashFeePct = null;
    }
  }

  const effectiveFlashFeePct: number | null =
    settings.flashLoanFeePct > 0 ? settings.flashLoanFeePct : onChainFlashFeePct;

  const gasPriceWei = feeData?.gasPrice ?? feeData?.maxFeePerGas ?? baseFeeWei ?? 0n;
  const gasCostWeth = Number(
    ethers.formatUnits(gasPriceWei * BigInt(Math.max(0, Math.round(settings.gasUnits))), WETH_DECIMALS)
  );

  if (!batch1[2]?.success || batch1[2].returnData === '0x') {
    return {
      blockNumber,
      netWeth: null,
      gasCostWeth,
      requoteLatencyMs: Math.round(performance.now() - start),
      error: 'Leg 1 re-quote reverted',
    };
  }

  const usdcOutWei = quoterIface.decodeFunctionResult('quoteExactInputSingle', batch1[2].returnData)[0] as bigint;

  const batch2: MulticallResult[] = await multicall.aggregate3.staticCall([
    {
      target: ADDRESSES.QUOTER_V2,
      allowFailure: true,
      callData: quoterIface.encodeFunctionData('quoteExactInputSingle', [
        {
          tokenIn: ADDRESSES.USDC,
          tokenOut: ADDRESSES.WETH,
          amountIn: usdcOutWei,
          fee: tierB,
          sqrtPriceLimitX96: 0n,
        },
      ]),
    },
  ]);

  if (!batch2[0]?.success || batch2[0].returnData === '0x') {
    return {
      blockNumber,
      netWeth: null,
      gasCostWeth,
      requoteLatencyMs: Math.round(performance.now() - start),
      error: 'Leg 2 re-quote reverted',
    };
  }

  const wethOutWei = quoterIface.decodeFunctionResult('quoteExactInputSingle', batch2[0].returnData)[0] as bigint;
  const wethOut = Number(ethers.formatUnits(wethOutWei, WETH_DECIMALS));
  const grossWeth = wethOut - sizeWeth;
  const flashLoanFeeWeth =
    effectiveFlashFeePct !== null ? sizeWeth * (effectiveFlashFeePct / 100) : null;
  const slippageBufferWeth = sizeWeth * (Math.max(0, settings.slippageBufferPct) / 100);
  const netWeth =
    gasPriceWei > 0n && flashLoanFeeWeth !== null
      ? grossWeth - flashLoanFeeWeth - gasCostWeth - slippageBufferWeth
      : null;

  return {
    blockNumber,
    netWeth,
    gasCostWeth,
    requoteLatencyMs: Math.round(performance.now() - start),
    error:
      gasPriceWei <= 0n
        ? 'Gas price unavailable on re-quote'
        : flashLoanFeeWeth === null
          ? 'Balancer flash-loan fee unavailable on re-quote'
          : undefined,
  };
}

/**
 * Strictly read-only contract check for Tab 4 (never requests wallet signing or broadcasts).
 */
export async function inspectContractReadOnly(
  rpcUrl: string,
  contractAddress: string,
  useServerProxy = true
): Promise<ContractInspectionResult> {
  const checkedAt = Date.now();
  if (!ethers.isAddress(contractAddress.trim())) {
    return {
      address: contractAddress,
      chainId: null,
      ownerAddress: null,
      bytecodePresent: null,
      error: 'Enter a valid 0x Ethereum address.',
      checkedAt,
    };
  }

  let provider: ethers.JsonRpcProvider | null = null;
  try {
    provider = createReadProvider(rpcUrl, useServerProxy);
    const chainId = await verifyChainId(provider);
    const code = await provider.getCode(contractAddress.trim());
    const bytecodePresent = Boolean(code && code !== '0x');

    if (!bytecodePresent) {
      return {
        address: contractAddress.trim(),
        chainId,
        ownerAddress: null,
        bytecodePresent: false,
        error: 'No contract bytecode found at this address on Arbitrum One.',
        checkedAt,
      };
    }

    const contract = new ethers.Contract(contractAddress.trim(), OWNABLE_ABI, provider);
    const ownerAddress = (await contract.owner()) as string;

    return {
      address: contractAddress.trim(),
      chainId,
      ownerAddress,
      bytecodePresent: true,
      error: null,
      checkedAt,
    };
  } catch (err) {
    return {
      address: contractAddress.trim(),
      chainId: null,
      ownerAddress: null,
      bytecodePresent: null,
      error: classifyRpcError(err),
      checkedAt,
    };
  } finally {
    provider?.destroy();
  }
}
