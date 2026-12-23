import fs from 'node:fs';
import path from 'node:path';
import { ethers } from 'ethers';
import {
  ADDRESSES,
  ARB_NODE_INTERFACE_ABI,
  ARB_NODE_INTERFACE_ADDRESS,
  ARBITRUM_CHAIN_ID,
  EXECUTION_ROUTERS,
  SHADOW_SIM_ADDRESS,
  WETH_BALANCE_SLOT,
} from '../src/constants.ts';
import type {
  QuoteRow,
  ShadowConfig,
  ShadowFailureCategory,
  ShadowGasMethod,
  ShadowSimulationResult,
  ShadowSimulationStatus,
  VerifiedDexPool,
} from '../src/types.ts';

interface ShadowArtifact {
  contractName?: string;
  abi: ethers.InterfaceAbi;
  deployedBytecode: string;
}

interface RouterMapping {
  router: string;
  routerType: 0 | 1 | 2;
  fee: number;
}

export const DEFAULT_SHADOW_CONFIG: ShadowConfig = {
  autoEnabled: false,
  simulateTopWhenNoneProfitable: false,
  minIntervalMs: 30_000,
  maxSimulationsPerHour: 60,
  maxLoanWeth: 5,
  slippageTolerancePct: 0.05,
  gasSafetyMarginPct: 20,
  routeCooldownMs: 60_000,
  maxConcurrentSimulations: 1,
  maxRpcRequestsPerMinute: 40,
  maxRetries: 2,
};

let cachedArtifact: ShadowArtifact | null = null;
let cachedIface: ethers.Interface | null = null;
const nodeInterface = new ethers.Interface(ARB_NODE_INTERFACE_ABI);

function loadShadowArtifact(): { artifact: ShadowArtifact; iface: ethers.Interface } {
  if (cachedArtifact && cachedIface) {
    return { artifact: cachedArtifact, iface: cachedIface };
  }
  const artifactPath = path.resolve(process.cwd(), 'server/shadowArtifact.json');
  const raw = fs.readFileSync(artifactPath, 'utf8');
  const parsed = JSON.parse(raw) as ShadowArtifact;
  if (!parsed || typeof parsed.deployedBytecode !== 'string' || !parsed.abi) {
    throw new Error('Invalid server/shadowArtifact.json format.');
  }
  cachedArtifact = parsed;
  cachedIface = new ethers.Interface(parsed.abi);
  return { artifact: parsed, iface: cachedIface };
}

function redactSecretText(raw: string, rpcUrl: string): string {
  let clean = raw || '';
  if (rpcUrl) {
    try {
      const parsed = new URL(rpcUrl);
      clean = clean.split(rpcUrl).join('[REDACTED_URL]');
      if (parsed.pathname && parsed.pathname.length > 4) {
        clean = clean.split(parsed.pathname).join('/[REDACTED_PATH]');
      }
      const segs = parsed.pathname.split('/').filter(Boolean);
      for (const seg of segs) {
        if (seg.length >= 6 && seg !== 'rpc' && seg !== 'v2' && seg !== 'v3') {
          clean = clean.split(seg).join('[REDACTED]');
        }
      }
    } catch {
      // ignore URL parse error
    }
  }
  clean = clean.replace(/https?:\/\/\S+/gi, '[REDACTED_URL]');
  clean = clean.replace(/[A-Za-z0-9_-]{24,}/g, (match, offset: number, full: string) => {
    const prev2 = full.slice(Math.max(0, offset - 2), offset).toLowerCase();
    if (prev2 === '0x' || /^0x[0-9a-fA-F]+$/.test(match)) {
      return match;
    }
    if (/^[0-9a-fA-F]+$/.test(match) && match.length >= 40) {
      return match;
    }
    return '[REDACTED]';
  });
  return clean.replace(/\s+/g, ' ').trim().slice(0, 260);
}

function mapPoolToRouter(pool: VerifiedDexPool | undefined): RouterMapping | null {
  if (!pool) return null;
  if (pool.dex === 'Uniswap V3') {
    const fee = pool.feeBpsRaw;
    if (fee === null || !Number.isFinite(fee) || fee <= 0) return null;
    return {
      router: EXECUTION_ROUTERS.UNIV3_SWAP_ROUTER_02,
      routerType: 0,
      fee,
    };
  }
  if (pool.dex === 'SushiSwap V3') {
    const fee = pool.feeBpsRaw;
    if (fee === null || !Number.isFinite(fee) || fee <= 0) return null;
    return {
      router: EXECUTION_ROUTERS.SUSHIV3_SWAP_ROUTER,
      routerType: 1,
      fee,
    };
  }
  if (pool.dex === 'PancakeSwap V3') {
    const fee = pool.feeBpsRaw;
    if (fee === null || !Number.isFinite(fee) || fee <= 0) return null;
    return {
      router: EXECUTION_ROUTERS.PANCAKE_V3_SWAP_ROUTER,
      routerType: 1,
      fee,
    };
  }
  if (pool.dex === 'Camelot V3') {
    return {
      router: EXECUTION_ROUTERS.CAMELOT_V3_SWAP_ROUTER,
      routerType: 2,
      fee: 0,
    };
  }
  return null;
}

export function isRouterSupportedForPool(pool: VerifiedDexPool | undefined): boolean {
  return mapPoolToRouter(pool) !== null;
}

function getShadowAddress(): string {
  return ethers.getAddress(SHADOW_SIM_ADDRESS);
}

function computeWethBalanceSlot(account: string): string {
  const coder = ethers.AbiCoder.defaultAbiCoder();
  return ethers.keccak256(
    coder.encode(['address', 'uint256'], [ethers.getAddress(account), WETH_BALANCE_SLOT])
  );
}

function extractRawRevertData(err: unknown): string | null {
  if (!err || typeof err !== 'object') return null;
  const e = err as Record<string, unknown>;
  const candidates = [
    e.data,
    (e.error as Record<string, unknown> | undefined)?.data,
    (e.info as Record<string, unknown> | undefined)?.error &&
      ((e.info as Record<string, unknown>).error as Record<string, unknown>).data,
    (e.info as Record<string, unknown> | undefined)?.data,
  ];
  for (const c of candidates) {
    if (typeof c === 'string' && c.startsWith('0x') && c.length >= 10) {
      return c;
    }
  }
  return null;
}

function decodeNestedRevertBytes(rawHex: string): string | null {
  if (!rawHex || rawHex === '0x' || rawHex.length < 10) return null;
  try {
    if (rawHex.startsWith('0x08c379a0')) {
      const coder = ethers.AbiCoder.defaultAbiCoder();
      const [msg] = coder.decode(['string'], '0x' + rawHex.slice(10));
      if (typeof msg === 'string' && msg.trim()) return msg.trim();
    }
    if (rawHex.startsWith('0x4e487b71')) {
      const coder = ethers.AbiCoder.defaultAbiCoder();
      const [code] = coder.decode(['uint256'], '0x' + rawHex.slice(10));
      return `Panic(${String(code)})`;
    }
  } catch {
    // fallback below
  }
  return rawHex.slice(0, 66);
}

function isTransientRpcError(err: unknown): boolean {
  const e = err as { name?: string; message?: string; shortMessage?: string; code?: string };
  const msg = `${e?.name ?? ''} ${e?.code ?? ''} ${e?.shortMessage ?? ''} ${e?.message ?? ''}`.toLowerCase();
  if (extractRawRevertData(err)) return false;
  return (
    msg.includes('timeout') ||
    msg.includes('timed out') ||
    msg.includes('econnreset') ||
    msg.includes('econnrefused') ||
    msg.includes('etimedout') ||
    msg.includes('enotfound') ||
    msg.includes('fetch failed') ||
    msg.includes('socket hang up') ||
    msg.includes('429') ||
    msg.includes('502') ||
    msg.includes('503') ||
    msg.includes('504') ||
    msg.includes('rate limit')
  );
}

interface DecodedRevert {
  errorName: string | null;
  category: ShadowFailureCategory;
  reason: string;
  args: string[];
}

function classifyAndDecodeRevert(err: unknown, iface: ethers.Interface, rpcUrl: string): DecodedRevert {
  const raw = extractRawRevertData(err);
  if (raw) {
    try {
      const parsed = iface.parseError(raw);
      if (parsed) {
        const name = parsed.name;
        const args = parsed.args.map((a) => String(a));
        if (name === 'InsufficientRepayment') {
          const rec = BigInt(args[0] || '0');
          const req = BigInt(args[1] || '0');
          const diff = req - rec;
          return {
            errorName: name,
            category: 'INSUFFICIENT_REPAYMENT',
            reason: `InsufficientRepayment: returned ${ethers.formatEther(rec)} WETH, needed ${ethers.formatEther(req)} WETH (short by ${ethers.formatEther(diff)} WETH)`,
            args,
          };
        }
        if (name === 'BelowMinProfit') {
          return {
            errorName: name,
            category: 'BELOW_MIN_PROFIT',
            reason: `BelowMinProfit: delta ${ethers.formatEther(BigInt(args[0] || '0'))} WETH < min ${ethers.formatEther(BigInt(args[1] || '0'))} WETH`,
            args,
          };
        }
        if (name === 'InsufficientBalanceForVaultRepay') {
          return {
            errorName: name,
            category: 'INSUFFICIENT_REPAYMENT',
            reason: `InsufficientBalanceForVaultRepay: available ${ethers.formatEther(BigInt(args[0] || '0'))} WETH < required ${ethers.formatEther(BigInt(args[1] || '0'))} WETH`,
            args,
          };
        }
        if (name === 'Swap1Failed' || name === 'Swap2Failed') {
          const nested = decodeNestedRevertBytes(args[0] || '');
          const legLabel = name === 'Swap1Failed' ? 'Swap 1' : 'Swap 2';
          const lower = (nested || '').toLowerCase();
          let cat: ShadowFailureCategory = 'SWAP_FAILURE';
          if (lower.includes('too little received') || lower.includes('slippage') || lower.includes('as')) {
            cat = 'SLIPPAGE_FAILURE';
          } else if (lower.includes('liquidity') || lower.includes('l ')) {
            cat = 'INSUFFICIENT_LIQUIDITY';
          }
          return {
            errorName: name,
            category: cat,
            reason: `${legLabel} reverted: ${nested || 'unknown reason'}`,
            args,
          };
        }
        if (name === 'FlashLoanFailed') {
          const nested = decodeNestedRevertBytes(args[0] || '');
          return {
            errorName: name,
            category: 'FLASH_LOAN_FAILURE',
            reason: `Balancer Vault flash loan failed: ${nested || 'unknown'}`,
            args,
          };
        }
        if (name === 'UnsupportedRouterType') {
          return {
            errorName: name,
            category: 'UNSUPPORTED_DEX',
            reason: `Unsupported router type (${args[0]})`,
            args,
          };
        }
        if (name === 'Error') {
          const msg = args[0] || 'execution reverted';
          const upper = msg.toUpperCase();
          if (upper.includes('BAL#')) {
            return {
              errorName: 'Error',
              category: 'FLASH_LOAN_FAILURE',
              reason: upper.includes('BAL#528')
                ? 'Balancer V2 Vault flash loan failed (BAL#528: insufficient Vault WETH balance for requested loan).'
                : `Balancer V2 Vault reverted: ${msg}`,
              args,
            };
          }
          return {
            errorName: 'Error',
            category: msg.toLowerCase().includes('too little') ? 'SLIPPAGE_FAILURE' : 'TRANSACTION_REVERT',
            reason: msg,
            args,
          };
        }
        return {
          errorName: name,
          category: 'TRANSACTION_REVERT',
          reason: `${name}(${args.join(', ')})`,
          args,
        };
      }
    } catch {
      // Fall through to generic Error(string) decode
    }

    const decoded = decodeNestedRevertBytes(raw);
    if (decoded) {
      const upper = decoded.toUpperCase();
      let cat: ShadowFailureCategory = 'TRANSACTION_REVERT';
      if (upper.includes('BAL#')) cat = 'FLASH_LOAN_FAILURE';
      else if (upper.includes('TOO LITTLE RECEIVED')) cat = 'SLIPPAGE_FAILURE';
      else if (upper.includes('LIQUIDITY')) cat = 'INSUFFICIENT_LIQUIDITY';
      return {
        errorName: null,
        category: cat,
        reason: upper.includes('BAL#528')
          ? 'Balancer V2 Vault flash loan failed (BAL#528: insufficient Vault WETH balance).'
          : decoded,
        args: [],
      };
    }
  }

  const e = err as { shortMessage?: string; message?: string; name?: string; error?: { message?: string } };
  const rawMsg = e?.error?.message || e?.shortMessage || e?.message || String(err);
  const safeMsg = redactSecretText(rawMsg, rpcUrl);
  const lower = safeMsg.toLowerCase();

  let category: ShadowFailureCategory = 'TRANSACTION_REVERT';
  if (
    e?.name === 'AbortError' ||
    lower.includes('timeout') ||
    lower.includes('timed out') ||
    lower.includes('fetch failed') ||
    lower.includes('econnreset') ||
    lower.includes('econnrefused') ||
    lower.includes('enotfound')
  ) {
    category = 'RPC_TIMEOUT';
  } else if (lower.includes('missing trie node') || lower.includes('historical state') || lower.includes('old block')) {
    category = 'STALE_BLOCK';
  } else if (lower.includes('bal#528') || lower.includes('flash loan')) {
    category = 'FLASH_LOAN_FAILURE';
  } else if (lower.includes('too little received')) {
    category = 'SLIPPAGE_FAILURE';
  } else if (lower.includes('insufficient liquidity')) {
    category = 'INSUFFICIENT_LIQUIDITY';
  } else if (lower.includes('gas')) {
    category = 'GAS_ESTIMATION_FAILURE';
  }

  return {
    errorName: null,
    category,
    reason: safeMsg || 'Simulation reverted without revert data.',
    args: [],
  };
}

function createPinnedProvider(rpcUrl: string): ethers.JsonRpcProvider {
  const staticNet = ethers.Network.from({
    name: 'arbitrum-one',
    chainId: ARBITRUM_CHAIN_ID,
  });
  const req = new ethers.FetchRequest(rpcUrl);
  req.timeout = 15_000;
  req.setHeader('Content-Type', 'application/json');
  return new ethers.JsonRpcProvider(req, staticNet, {
    staticNetwork: true,
    batchMaxCount: 1,
  });
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

export interface RunShadowSimParams {
  rpcUrl: string;
  routeRow: QuoteRow;
  sellPool: VerifiedDexPool | undefined;
  buyPool: VerifiedDexPool | undefined;
  shadowConfig: ShadowConfig;
  trigger: 'manual' | 'auto' | 'deliberate-test';
  pinnedBlockNumber?: number;
  isDeliberateTest?: boolean;
  testType?: 'slippage' | 'flashloan' | 'strict-repay' | 'rpc-failure';
  onRpcRequest?: () => void;
  overrides?: {
    loanAmountWei?: bigint;
    minUsdcOutWei?: bigint;
    minWethOutWei?: bigint;
    minProfitWei?: bigint;
    enforceStrictOnly?: boolean;
  };
}

export async function runShadowSimulation(params: RunShadowSimParams): Promise<ShadowSimulationResult> {
  const startedAt = Date.now();
  const { artifact, iface } = loadShadowArtifact();
  const shadowAddr = getShadowAddress();
  const wethSlot = computeWethBalanceSlot(shadowAddr);

  const row = params.routeRow;
  const sellRouter = mapPoolToRouter(params.sellPool);
  const buyRouter = mapPoolToRouter(params.buyPool);

  let rpcRequestsUsed = 0;
  let retryCount = 0;

  const baseId = `shd-${startedAt}-${Math.random().toString(36).slice(2, 7)}`;
  const sizeWeth = params.overrides?.loanAmountWei
    ? Number(ethers.formatEther(params.overrides.loanAmountWei))
    : row.sizeWeth;

  const baseResult: ShadowSimulationResult = {
    id: baseId,
    timestamp: startedAt,
    chainId: ARBITRUM_CHAIN_ID,
    l2BlockNumber: params.pinnedBlockNumber ?? row.blockNumber ?? 0,
    l2BlockTimestamp: row.blockTimestamp || null,
    quoteBlockNumber: row.blockNumber ?? 0,
    blockAgeAtSim: null,
    borrowSource: 'Balancer V2 Vault',
    borrowedWeth: sizeWeth,
    flashLoanFeeWeth: 0,
    flashLoanFeeUsdc: null,
    leg1UsdcOut: null,
    leg2WethOut: null,
    finalWethBalance: null,
    repayAmountWeth: null,
    remainingWeth: null,
    postRepayWethBalance: null,
    bufferWethInjected: 0,
    buyDex: row.buyDex ?? params.buyPool?.dex ?? `UniV3 ${row.buyPoolFee}`,
    sellDex: row.sellDex ?? params.sellPool?.dex ?? `UniV3 ${row.sellPoolFee}`,
    buyPoolLabel: row.buyPoolLabel ?? params.buyPool?.poolLabel ?? `Fee ${row.buyPoolFee}`,
    sellPoolLabel: row.sellPoolLabel ?? params.sellPool?.poolLabel ?? `Fee ${row.sellPoolFee}`,
    buyPoolAddress: row.buyPoolAddress ?? params.buyPool?.poolAddress ?? '',
    sellPoolAddress: row.sellPoolAddress ?? params.sellPool?.poolAddress ?? '',
    router1Address: sellRouter?.router ?? null,
    router2Address: buyRouter?.router ?? null,
    sizeWeth,
    refEthPriceUsdc: row.refEthPriceUsdc,
    scannerEstimatedGrossUsdc: row.grossUsdc,
    scannerEstimatedCostsUsdc: row.totalEstimatedCostsUsdc,
    scannerEstimatedNetUsdc: row.netUsdc,
    scannerEstimatedGasUnits: row.gasUnitsUsed ?? null,
    quoteToSimDiffUsdc: null,
    forkGrossUsdc: null,
    forkGasUsed: null,
    measuredGasUsed: null,
    gasSafetyMarginPct: params.shadowConfig.gasSafetyMarginPct,
    estimatedGasWithMargin: null,
    gasEstimateErrorPct: null,
    gasMethod: 'unavailable',
    gasPriceGwei: row.gasPriceGwei,
    l1GasComponent: null,
    l2ExecutionGas: null,
    l1BaseFeeGwei: null,
    l1DataFeeWeth: null,
    l1DataFeeUsdc: null,
    l1FeeSource: 'unavailable',
    forkGasCostWeth: null,
    forkGasCostUsdc: null,
    bufferedGasCostWeth: null,
    bufferedGasCostUsdc: null,
    otherExecutionCostsUsdc: 0,
    slippageCostUsdc: null,
    forkNetWeth: null,
    forkNetUsdc: null,
    forkNetPct: null,
    scannerVsForkDiffUsdc: null,
    strictTxSucceeded: false,
    simulationStatus: 'FAILED',
    failureCategory: 'NONE',
    revertReason: null,
    txLatencyMs: 0,
    retryCount: 0,
    rpcRequestsUsed: 0,
    isDeliberateTest: params.isDeliberateTest,
    testType: params.testType,
    trigger: params.trigger,
  };

  if (!sellRouter || !buyRouter) {
    return {
      ...baseResult,
      simulationStatus: 'FAILED',
      failureCategory: 'UNSUPPORTED_DEX',
      revertReason: `Execution router mapping unavailable for ${baseResult.sellDex} -> ${baseResult.buyDex}. Currently supported on Arbitrum One: Uniswap V3, SushiSwap V3, and Camelot V3.`,
      txLatencyMs: Date.now() - startedAt,
    };
  }

  if (!params.isDeliberateTest && sizeWeth > params.shadowConfig.maxLoanWeth) {
    return {
      ...baseResult,
      simulationStatus: 'FAILED',
      failureCategory: 'FLASH_LOAN_FAILURE',
      revertReason: `Requested loan (${sizeWeth} WETH) exceeds configured maxLoanWeth (${params.shadowConfig.maxLoanWeth} WETH).`,
      txLatencyMs: Date.now() - startedAt,
    };
  }

  const provider = createPinnedProvider(params.rpcUrl);
  const maxRetries = Math.max(0, Math.min(5, Math.round(params.shadowConfig.maxRetries)));

  const sendWithRetry = async (method: string, rpcParams: unknown[]): Promise<unknown> => {
    let attempt = 0;
    while (true) {
      rpcRequestsUsed += 1;
      params.onRpcRequest?.();
      try {
        return await provider.send(method, rpcParams);
      } catch (err) {
        if (attempt < maxRetries && isTransientRpcError(err)) {
          attempt += 1;
          retryCount += 1;
          await sleep(400 * Math.pow(2, attempt - 1));
          continue;
        }
        throw err;
      }
    }
  };

  try {
    // 1. Verify chain ID === 42161 & fetch pinned L2 block + current L2 gas price
    const [chainHex, blockHex, gasPriceHex] = await Promise.all([
      sendWithRetry('eth_chainId', []),
      params.pinnedBlockNumber
        ? Promise.resolve(ethers.toQuantity(params.pinnedBlockNumber))
        : sendWithRetry('eth_blockNumber', []),
      sendWithRetry('eth_gasPrice', []),
    ]);

    const chainId = Number.parseInt(String(chainHex), 16);
    if (chainId !== ARBITRUM_CHAIN_ID) {
      return {
        ...baseResult,
        chainId: Number.isFinite(chainId) ? chainId : 0,
        simulationStatus: 'FAILED',
        failureCategory: 'TRANSACTION_REVERT',
        revertReason: `Chain mismatch: expected Arbitrum One (42161), got ${chainId}.`,
        txLatencyMs: Date.now() - startedAt,
        retryCount,
        rpcRequestsUsed,
      };
    }

    const pinnedBlock = Number.parseInt(String(blockHex), 16);
    if (!Number.isFinite(pinnedBlock) || pinnedBlock <= 0) {
      return {
        ...baseResult,
        simulationStatus: 'FAILED',
        failureCategory: 'STALE_BLOCK',
        revertReason: 'Could not determine a valid Arbitrum L2 block number for pinning.',
        txLatencyMs: Date.now() - startedAt,
        retryCount,
        rpcRequestsUsed,
      };
    }

    const pinnedHex = ethers.toQuantity(pinnedBlock);
    const gasPriceWei = BigInt(String(gasPriceHex || '0x0'));
    if (gasPriceWei <= 0n) {
      return {
        ...baseResult,
        chainId,
        l2BlockNumber: pinnedBlock,
        blockAgeAtSim: row.blockNumber > 0 ? Math.max(0, pinnedBlock - row.blockNumber) : null,
        simulationStatus: 'FAILED',
        failureCategory: 'GAS_ESTIMATION_FAILURE',
        revertReason: 'RPC returned invalid/zero gas price; refusing to prove profitability without gas data.',
        txLatencyMs: Date.now() - startedAt,
        retryCount,
        rpcRequestsUsed,
      };
    }

    const gasPriceGwei = Number(ethers.formatUnits(gasPriceWei, 'gwei'));
    const blockAgeAtSim = row.blockNumber > 0 ? Math.max(0, pinnedBlock - row.blockNumber) : null;

    const loanAmountWei = params.overrides?.loanAmountWei ?? ethers.parseEther(sizeWeth.toString());
    const minUsdcOutWei = params.overrides?.minUsdcOutWei ?? 0n;
    const minWethOutWei = params.overrides?.minWethOutWei ?? 0n;
    const minProfitWei = params.overrides?.minProfitWei ?? 0n;

    const strictCallData = iface.encodeFunctionData('simulate', [
      {
        loanAmount: loanAmountWei,
        router1: sellRouter.router,
        routerType1: sellRouter.routerType,
        fee1: sellRouter.fee,
        minUsdcOut: minUsdcOutWei,
        router2: buyRouter.router,
        routerType2: buyRouter.routerType,
        fee2: buyRouter.fee,
        minWethOut: minWethOutWei,
        minProfit: minProfitWei,
        enforceStrictProfit: true,
      },
    ]);

    const strictStateOverride: Record<string, unknown> = {
      [shadowAddr]: { code: artifact.deployedBytecode },
    };

    // Best-effort block timestamp
    let blockTimestamp: number | null = baseResult.l2BlockTimestamp;
    try {
      const blk = (await sendWithRetry('eth_getBlockByNumber', [pinnedHex, false])) as {
        timestamp?: string;
      } | null;
      if (blk?.timestamp) {
        blockTimestamp = Number.parseInt(blk.timestamp, 16);
      }
    } catch {
      // keep fallback timestamp
    }

    // Best-effort Arbitrum Nitro L1 data-posting fee estimate via NodeInterface precompile (0x...00C8)
    // Note: eth_estimateGas on Arbitrum Nitro already includes gasEstimateForL1 inside total gasEstimate;
    // we display l1GasComponent & l1DataFee separately for transparency WITHOUT double-counting.
    let l1GasComponent: number | null = null;
    let l1BaseFeeGwei: number | null = null;
    let l1FeeSource: 'node-interface' | 'unavailable' = 'unavailable';
    try {
      const niData = nodeInterface.encodeFunctionData('gasEstimateL1Component', [
        shadowAddr,
        false,
        strictCallData,
      ]);
      const niRaw = (await sendWithRetry('eth_call', [
        { to: ARB_NODE_INTERFACE_ADDRESS, data: niData },
        pinnedHex,
      ])) as string;
      if (niRaw && niRaw !== '0x') {
        const decodedNi = nodeInterface.decodeFunctionResult('gasEstimateL1Component', niRaw);
        const l1Gas = Number(decodedNi.gasEstimateForL1 as bigint);
        const l1Base = BigInt(decodedNi.l1BaseFeeEstimate as bigint);
        if (Number.isFinite(l1Gas) && l1Gas >= 0) {
          l1GasComponent = l1Gas;
          l1BaseFeeGwei = Number(ethers.formatUnits(l1Base, 'gwei'));
          l1FeeSource = 'node-interface';
        }
      }
    } catch {
      l1FeeSource = 'unavailable';
    }

    const refPrice = row.refEthPriceUsdc;

    // 2. STEP A: STRICT unfunded simulation (0 WETH buffer, enforceStrictProfit = true)
    let strictResultDecoded: ethers.Result | null = null;
    let strictRevert: DecodedRevert | null = null;

    try {
      const rawReturn = (await sendWithRetry('eth_call', [
        { to: shadowAddr, data: strictCallData, gas: '0x4C4B40' },
        pinnedHex,
        strictStateOverride,
      ])) as string;
      strictResultDecoded = iface.decodeFunctionResult('simulate', rawReturn)[0] as ethers.Result;
    } catch (err) {
      strictRevert = classifyAndDecodeRevert(err, iface, params.rpcUrl);
    }

    // Build complete reconciled economics from decoded SimResult + dynamic full-tx eth_estimateGas
    const buildEconomics = async (
      decoded: ethers.Result,
      callDataForGas: string,
      overrideForGas: Record<string, unknown>,
      strictPassed: boolean,
      bufferInjectedWeth: number,
      failureCategory: ShadowFailureCategory,
      revertReason: string | null
    ): Promise<ShadowSimulationResult> => {
      const borrowedWeth = Number(ethers.formatEther(decoded.borrowedWeth as bigint));
      const flashLoanFeeWeth = Number(ethers.formatEther(decoded.flashLoanFee as bigint));
      const leg1UsdcOut = Number(ethers.formatUnits(decoded.leg1UsdcOut as bigint, 6));
      const leg2WethOut = Number(ethers.formatEther(decoded.leg2WethOut as bigint));
      const finalWethBalance = Number(ethers.formatEther(decoded.finalWethBalance as bigint));
      const repayAmountWeth = Number(ethers.formatEther(decoded.repayAmount as bigint));
      const remainingWeth = Number(ethers.formatEther(decoded.netWethDelta as bigint));
      const postRepayWethBalance = Number(ethers.formatEther(decoded.postRepayWethBalance as bigint));

      let measuredGasUsed: number | null = null;
      let gasMethod: ShadowGasMethod = 'unavailable';
      let gasErrNote: string | null = null;

      try {
        const gHex = (await sendWithRetry('eth_estimateGas', [
          { to: shadowAddr, data: callDataForGas },
          pinnedHex,
          overrideForGas,
        ])) as string;
        const gVal = Number(BigInt(gHex));
        if (Number.isFinite(gVal) && gVal > 0) {
          measuredGasUsed = gVal;
          gasMethod = strictPassed ? 'full-tx-strict-estimateGas' : 'full-tx-buffered-estimateGas';
        }
      } catch (ge) {
        const gDecoded = classifyAndDecodeRevert(ge, iface, params.rpcUrl);
        gasErrNote = `Gas estimation failed: ${gDecoded.reason}`;
      }

      const marginPct = Math.max(0, params.shadowConfig.gasSafetyMarginPct);
      const estimatedGasWithMargin =
        measuredGasUsed !== null ? Math.ceil(measuredGasUsed * (1 + marginPct / 100)) : null;

      // Exact Arbitrum Nitro breakdown (L1 component is already inside measuredGasUsed — never double-counted)
      const l2ExecutionGas =
        measuredGasUsed !== null && l1GasComponent !== null
          ? Math.max(0, measuredGasUsed - l1GasComponent)
          : null;
      const l1DataFeeWeth =
        l1GasComponent !== null
          ? Number(ethers.formatEther(BigInt(Math.round(l1GasComponent)) * gasPriceWei))
          : null;
      const l1DataFeeUsdc =
        l1DataFeeWeth !== null && refPrice !== null ? l1DataFeeWeth * refPrice : null;

      const forkGasCostWeth =
        measuredGasUsed !== null
          ? Number(ethers.formatEther(BigInt(Math.round(measuredGasUsed)) * gasPriceWei))
          : null;
      const forkGasCostUsdc =
        forkGasCostWeth !== null && refPrice !== null ? forkGasCostWeth * refPrice : null;

      // Profitability gate uses SAFETY-MARGINED gas cost (never the old fixed 600,000 estimate)
      const bufferedGasCostWeth =
        estimatedGasWithMargin !== null
          ? Number(ethers.formatEther(BigInt(Math.round(estimatedGasWithMargin)) * gasPriceWei))
          : null;
      const bufferedGasCostUsdc =
        bufferedGasCostWeth !== null && refPrice !== null ? bufferedGasCostWeth * refPrice : null;

      const gasEstimateErrorPct =
        measuredGasUsed !== null && row.gasUnitsUsed && row.gasUnitsUsed > 0
          ? ((measuredGasUsed - row.gasUnitsUsed) / row.gasUnitsUsed) * 100
          : null;

      const flashLoanFeeUsdc = refPrice !== null ? flashLoanFeeWeth * refPrice : null;
      const forkGrossUsdc = refPrice !== null ? remainingWeth * refPrice : null;
      const quoteToSimDiffUsdc =
        forkGrossUsdc !== null && row.grossUsdc !== null ? forkGrossUsdc - row.grossUsdc : null;

      const slippageWeth = borrowedWeth * (params.shadowConfig.slippageTolerancePct / 100);
      const slippageCostUsdc = refPrice !== null ? slippageWeth * refPrice : null;
      const otherExecutionCostsUsdc = 0;

      const forkNetWeth =
        bufferedGasCostWeth !== null ? remainingWeth - bufferedGasCostWeth - slippageWeth : null;
      const forkNetUsdc =
        forkNetWeth !== null && refPrice !== null ? forkNetWeth * refPrice - otherExecutionCostsUsdc : null;
      const forkNetPct =
        forkNetWeth !== null && borrowedWeth > 0 ? (forkNetWeth / borrowedWeth) * 100 : null;
      const scannerVsForkDiffUsdc =
        forkNetUsdc !== null && row.netUsdc !== null ? forkNetUsdc - row.netUsdc : null;

      let simulationStatus: ShadowSimulationStatus;
      let finalFailureCat: ShadowFailureCategory = failureCategory;
      let finalRevertReason: string | null = revertReason;

      // Fail safely if gas estimation failed — never mark profitable without measured gas
      if (measuredGasUsed === null || bufferedGasCostWeth === null) {
        simulationStatus = 'FAILED';
        finalFailureCat = 'GAS_ESTIMATION_FAILURE';
        finalRevertReason = gasErrNote ?? 'Dynamic eth_estimateGas unavailable.';
      } else if (!strictPassed) {
        simulationStatus = 'SIMULATED_UNPROFITABLE';
      } else if (forkNetWeth !== null && forkNetWeth > 0) {
        simulationStatus = 'SIMULATED_PROFITABLE';
        finalFailureCat = 'NONE';
        finalRevertReason = null;
      } else {
        simulationStatus = 'SIMULATED_UNPROFITABLE';
        finalFailureCat = 'INSUFFICIENT_REPAYMENT';
        finalRevertReason =
          'Strict atomic flash-loan swap repaid the Vault, but net profit after safety-margined gas & slippage reserve was non-positive.';
      }

      return {
        ...baseResult,
        chainId,
        l2BlockNumber: pinnedBlock,
        l2BlockTimestamp: blockTimestamp,
        blockAgeAtSim,
        borrowedWeth,
        flashLoanFeeWeth,
        flashLoanFeeUsdc,
        leg1UsdcOut,
        leg2WethOut,
        finalWethBalance,
        repayAmountWeth,
        remainingWeth,
        postRepayWethBalance,
        bufferWethInjected: bufferInjectedWeth,
        quoteToSimDiffUsdc,
        forkGrossUsdc,
        forkGasUsed: measuredGasUsed,
        measuredGasUsed,
        gasSafetyMarginPct: marginPct,
        estimatedGasWithMargin,
        gasEstimateErrorPct,
        gasMethod,
        gasPriceGwei,
        l1GasComponent,
        l2ExecutionGas,
        l1BaseFeeGwei,
        l1DataFeeWeth,
        l1DataFeeUsdc,
        l1FeeSource,
        forkGasCostWeth,
        forkGasCostUsdc,
        bufferedGasCostWeth,
        bufferedGasCostUsdc,
        otherExecutionCostsUsdc,
        slippageCostUsdc,
        forkNetWeth,
        forkNetUsdc,
        forkNetPct,
        scannerVsForkDiffUsdc,
        strictTxSucceeded: strictPassed,
        simulationStatus,
        failureCategory: finalFailureCat,
        revertReason: finalRevertReason,
        txLatencyMs: Date.now() - startedAt,
        retryCount,
        rpcRequestsUsed,
      };
    };

    if (strictResultDecoded) {
      return await buildEconomics(
        strictResultDecoded,
        strictCallData,
        strictStateOverride,
        true,
        0,
        'NONE',
        null
      );
    }

    // 3. STEP B: Buffered trace when Step A reverted purely on repayment/profit floor
    const canTraceBuffered =
      !params.overrides?.enforceStrictOnly &&
      (strictRevert?.category === 'INSUFFICIENT_REPAYMENT' ||
        strictRevert?.category === 'BELOW_MIN_PROFIT');

    if (canTraceBuffered) {
      const bufferWethNum = Math.max(1, Math.ceil(sizeWeth * 0.5));
      const bufferWei = ethers.parseEther(bufferWethNum.toString());
      const bufferedCallData = iface.encodeFunctionData('simulate', [
        {
          loanAmount: loanAmountWei,
          router1: sellRouter.router,
          routerType1: sellRouter.routerType,
          fee1: sellRouter.fee,
          minUsdcOut: minUsdcOutWei,
          router2: buyRouter.router,
          routerType2: buyRouter.routerType,
          fee2: buyRouter.fee,
          minWethOut: minWethOutWei,
          minProfit: 0n,
          enforceStrictProfit: false,
        },
      ]);
      const bufferedStateOverride: Record<string, unknown> = {
        [shadowAddr]: { code: artifact.deployedBytecode },
        [ADDRESSES.WETH]: {
          stateDiff: {
            [wethSlot]: ethers.toBeHex(bufferWei, 32),
          },
        },
      };

      try {
        const rawBuf = (await sendWithRetry('eth_call', [
          { to: shadowAddr, data: bufferedCallData, gas: '0x4C4B40' },
          pinnedHex,
          bufferedStateOverride,
        ])) as string;
        const decodedBuf = iface.decodeFunctionResult('simulate', rawBuf)[0] as ethers.Result;
        return await buildEconomics(
          decodedBuf,
          bufferedCallData,
          bufferedStateOverride,
          false,
          bufferWethNum,
          strictRevert?.category ?? 'INSUFFICIENT_REPAYMENT',
          strictRevert?.reason ?? 'Strict atomic repayment failed.'
        );
      } catch (bufErr) {
        const bufDecoded = classifyAndDecodeRevert(bufErr, iface, params.rpcUrl);
        return {
          ...baseResult,
          chainId,
          l2BlockNumber: pinnedBlock,
          l2BlockTimestamp: blockTimestamp,
          blockAgeAtSim,
          gasPriceGwei,
          l1GasComponent,
          l1BaseFeeGwei,
          l1FeeSource,
          strictTxSucceeded: false,
          simulationStatus: 'REVERTED',
          failureCategory: bufDecoded.category,
          revertReason: bufDecoded.reason,
          txLatencyMs: Date.now() - startedAt,
          retryCount,
          rpcRequestsUsed,
        };
      }
    }

    // Hard revert (flash loan failure, slippage failure, liquidity failure, etc.)
    return {
      ...baseResult,
      chainId,
      l2BlockNumber: pinnedBlock,
      l2BlockTimestamp: blockTimestamp,
      blockAgeAtSim,
      gasPriceGwei,
      l1GasComponent,
      l1BaseFeeGwei,
      l1FeeSource,
      strictTxSucceeded: false,
      simulationStatus: 'REVERTED',
      failureCategory: strictRevert?.category ?? 'TRANSACTION_REVERT',
      revertReason: strictRevert?.reason ?? 'Atomic flash-loan transaction reverted.',
      txLatencyMs: Date.now() - startedAt,
      retryCount,
      rpcRequestsUsed,
    };
  } catch (err) {
    const decoded = classifyAndDecodeRevert(err, iface, params.rpcUrl);
    return {
      ...baseResult,
      simulationStatus: 'FAILED',
      failureCategory: decoded.category,
      revertReason: decoded.reason,
      txLatencyMs: Date.now() - startedAt,
      retryCount,
      rpcRequestsUsed,
    };
  } finally {
    try {
      provider.destroy();
    } catch {
      // ignore
    }
  }
}

export async function runDeliberateFailureTest(params: {
  rpcUrl: string;
  routeRow: QuoteRow;
  sellPool: VerifiedDexPool | undefined;
  buyPool: VerifiedDexPool | undefined;
  shadowConfig: ShadowConfig;
  testType: 'slippage' | 'flashloan' | 'strict-repay' | 'rpc-failure';
  onRpcRequest?: () => void;
}): Promise<ShadowSimulationResult> {
  if (params.testType === 'rpc-failure') {
    // Deliberately point at an unreachable closed localhost port to verify safe RPC timeout/failure handling
    return runShadowSimulation({
      ...params,
      rpcUrl: 'http://127.0.0.1:1',
      shadowConfig: { ...params.shadowConfig, maxRetries: 1 },
      trigger: 'deliberate-test',
      isDeliberateTest: true,
      testType: 'rpc-failure',
    });
  }
  if (params.testType === 'slippage') {
    return runShadowSimulation({
      ...params,
      trigger: 'deliberate-test',
      isDeliberateTest: true,
      testType: 'slippage',
      overrides: {
        minUsdcOutWei: 1_000_000n * 1_000_000n,
        enforceStrictOnly: true,
      },
    });
  }
  if (params.testType === 'flashloan') {
    return runShadowSimulation({
      ...params,
      trigger: 'deliberate-test',
      isDeliberateTest: true,
      testType: 'flashloan',
      overrides: {
        loanAmountWei: ethers.parseEther('500'),
        enforceStrictOnly: true,
      },
    });
  }
  return runShadowSimulation({
    ...params,
    trigger: 'deliberate-test',
    isDeliberateTest: true,
    testType: 'strict-repay',
    overrides: {
      enforceStrictOnly: true,
    },
  });
}
