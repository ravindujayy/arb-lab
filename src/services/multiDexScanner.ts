import { ethers } from 'ethers';
import {
  ADDRESSES,
  ALGEBRA_FACTORY_ABI,
  ALGEBRA_INTEGRAL_QUOTER_ABI,
  ALGEBRA_QUOTER_ABI,
  ALGEBRA_V2_POOL_ABI,
  ALGEBRA_V4_POOL_ABI,
  ARBITRUM_CHAIN_ID,
  ARBSYS_ABI,
  ARBSYS_ADDRESS,
  BALANCER_FEES_COLLECTOR_ABI,
  BALANCER_VAULT_ABI,
  CAMELOT_V2_POOL_ABI,
  CAMELOT_V2_ROUTER_ABI,
  DEX_REGISTRY,
  ERC20_BALANCE_ABI,
  MULTICALL3_ABI,
  QUOTER_V2_ABI,
  RAMSES_V2_FACTORY_ABI,
  RAMSES_V2_POOL_ABI,
  UNISWAP_V3_FACTORY_ABI,
  UNISWAP_V3_POOL_ABI,
  USDC_DECIMALS,
  V2_FACTORY_ABI,
  V2_POOL_ABI,
  WETH_DECIMALS,
} from '../constants.ts';
import type {
  ArbSettings,
  BlockConsistencyInfo,
  ConfidenceLevel,
  OpportunityStatus,
  PoolSnapshot,
  QuoteRow,
  ScanSample,
  VerifiedDexPool,
} from '../types.ts';
import { parsePositiveNumberList } from '../utils/format.ts';

// Minimum pool reserve thresholds to include a pool in executable cross-DEX arbitrage routing.
// Thin pools remain transparently visible in Market Discovery with exclusion reasons.
export const MIN_LIQUIDITY_WETH = 5;
export const MIN_LIQUIDITY_USDC = 10_000;
export const STALE_QUOTE_THRESHOLD_MS = 30_000;
export const FRESH_QUOTE_THRESHOLD_MS = 10_000;
// Arbitrum One produces ~4 L2 blocks/sec. Allow small drift between sequential leg multicalls,
// flag anything larger as inconsistent so stale legs are never combined as profitable.
export const MAX_LEG_BLOCK_DRIFT = 20;

const WETH_LOWER = ADDRESSES.WETH.toLowerCase();
const USDC_LOWER = ADDRESSES.USDC.toLowerCase();

const multicallIface = new ethers.Interface(MULTICALL3_ABI);
const arbSysIface = new ethers.Interface(ARBSYS_ABI);
const v3FactoryIface = new ethers.Interface(UNISWAP_V3_FACTORY_ABI);
const v3PoolIface = new ethers.Interface(UNISWAP_V3_POOL_ABI);
const v3QuoterIface = new ethers.Interface(QUOTER_V2_ABI);
const algebraFactoryIface = new ethers.Interface(ALGEBRA_FACTORY_ABI);
const algebraV2PoolIface = new ethers.Interface(ALGEBRA_V2_POOL_ABI);
const algebraV4PoolIface = new ethers.Interface(ALGEBRA_V4_POOL_ABI);
const algebraQuoterIface = new ethers.Interface(ALGEBRA_QUOTER_ABI);
const algebraIntegralQuoterIface = new ethers.Interface(ALGEBRA_INTEGRAL_QUOTER_ABI);
const v2FactoryIface = new ethers.Interface(V2_FACTORY_ABI);
const v2PoolIface = new ethers.Interface(V2_POOL_ABI);
const camelotV2PoolIface = new ethers.Interface(CAMELOT_V2_POOL_ABI);
const camelotV2RouterIface = new ethers.Interface(CAMELOT_V2_ROUTER_ABI);
const ramsesV2FactoryIface = new ethers.Interface(RAMSES_V2_FACTORY_ABI);
const ramsesV2PoolIface = new ethers.Interface(RAMSES_V2_POOL_ABI);
const erc20Iface = new ethers.Interface([
  ...ERC20_BALANCE_ABI,
  'function decimals() view returns (uint8)',
]);
const balancerFeesIface = new ethers.Interface(BALANCER_FEES_COLLECTOR_ABI);

interface MulticallResult {
  success: boolean;
  returnData: string;
}

let cachedBalancerCollector: string | null = null;
let cachedTokenDecimals: { weth: number; usdc: number } | null = null;

export function sqrtPriceX96ToUsdcPerWeth(
  sqrtPriceX96: bigint,
  token0IsWeth: boolean,
  wethDecimals = WETH_DECIMALS,
  usdcDecimals = USDC_DECIMALS
): number | null {
  if (sqrtPriceX96 <= 0n) return null;
  const sqrtP = Number(sqrtPriceX96) / 2 ** 96;
  const rawPrice = sqrtP * sqrtP;
  if (!Number.isFinite(rawPrice) || rawPrice <= 0) return null;
  const decimalScale = 10 ** (wethDecimals - usdcDecimals);
  const price = token0IsWeth ? rawPrice * decimalScale : (1 / rawPrice) * decimalScale;
  return Number.isFinite(price) && price > 0 ? price : null;
}

function getMulticallContract(provider: ethers.Provider): ethers.Contract {
  return new ethers.Contract(ADDRESSES.MULTICALL3, MULTICALL3_ABI, provider);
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

async function ensureTokenDecimals(
  provider: ethers.Provider
): Promise<{ weth: number; usdc: number }> {
  if (cachedTokenDecimals) return cachedTokenDecimals;
  const mc = getMulticallContract(provider);
  const res: MulticallResult[] = await mc.aggregate3.staticCall([
    { target: ADDRESSES.WETH, allowFailure: true, callData: erc20Iface.encodeFunctionData('decimals', []) },
    { target: ADDRESSES.USDC, allowFailure: true, callData: erc20Iface.encodeFunctionData('decimals', []) },
  ]);
  const weth =
    res[0]?.success && res[0].returnData !== '0x'
      ? Number(erc20Iface.decodeFunctionResult('decimals', res[0].returnData)[0] as bigint)
      : WETH_DECIMALS;
  const usdc =
    res[1]?.success && res[1].returnData !== '0x'
      ? Number(erc20Iface.decodeFunctionResult('decimals', res[1].returnData)[0] as bigint)
      : USDC_DECIMALS;
  if (weth !== WETH_DECIMALS || usdc !== USDC_DECIMALS) {
    throw new Error(`Unexpected token decimals on Arbitrum One (WETH=${weth}, USDC=${usdc}).`);
  }
  cachedTokenDecimals = { weth, usdc };
  return cachedTokenDecimals;
}

async function hasContractCode(provider: ethers.Provider, address: string): Promise<boolean> {
  try {
    const code = await provider.getCode(address);
    return Boolean(code && code !== '0x' && code.length > 2);
  } catch {
    return false;
  }
}

function formatFeeBpsLabel(feeRaw: number | null, fallback = 'Dynamic'): string {
  if (feeRaw === null || !Number.isFinite(feeRaw)) return fallback;
  return `${(feeRaw / 10000).toFixed(feeRaw % 100 === 0 ? 2 : 3)}%`;
}

function buildQuoteCallData(
  pool: VerifiedDexPool,
  tokenIn: string,
  tokenOut: string,
  amountInWei: bigint
): { target: string; callData: string; mode: 'v3' | 'algebra-v2' | 'algebra-v4' | 'cam-v2' } | null {
  if (!pool.quoterAddress) return null;
  if (pool.protocolType === 'uniswap-v3') {
    return {
      target: pool.quoterAddress,
      mode: 'v3',
      callData: v3QuoterIface.encodeFunctionData('quoteExactInputSingle', [
        {
          tokenIn,
          tokenOut,
          amountIn: amountInWei,
          fee: pool.feeBpsRaw ?? 500,
          sqrtPriceLimitX96: 0n,
        },
      ]),
    };
  }
  if (pool.protocolType === 'algebra-v3') {
    if (pool.dex === DEX_REGISTRY.CAMELOT_V4.name) {
      return {
        target: pool.quoterAddress,
        mode: 'algebra-v4',
        callData: algebraIntegralQuoterIface.encodeFunctionData('quoteExactInputSingle', [
          {
            tokenIn,
            tokenOut,
            amountIn: amountInWei,
            sqrtPriceLimitX96: 0n,
          },
        ]),
      };
    }
    return {
      target: pool.quoterAddress,
      mode: 'algebra-v2',
      callData: algebraQuoterIface.encodeFunctionData('quoteExactInputSingle', [
        tokenIn,
        tokenOut,
        amountInWei,
        0n,
      ]),
    };
  }
  if (pool.dex === DEX_REGISTRY.CAMELOT_V2.name) {
    return {
      target: pool.quoterAddress,
      mode: 'cam-v2',
      callData: camelotV2RouterIface.encodeFunctionData('getAmountsOut', [
        amountInWei,
        [tokenIn, tokenOut],
      ]),
    };
  }
  return null;
}

function decodeQuoteResult(
  mode: 'v3' | 'algebra-v2' | 'algebra-v4' | 'cam-v2',
  res: MulticallResult | undefined
): { amountOut: bigint; ticksCrossed: number | null; gasEstimate: number | null; feeRaw: number | null } | null {
  if (!res?.success || !res.returnData || res.returnData === '0x') return null;
  try {
    if (mode === 'v3' || mode === 'algebra-v4') {
      const iface = mode === 'v3' ? v3QuoterIface : algebraIntegralQuoterIface;
      const decoded = iface.decodeFunctionResult('quoteExactInputSingle', res.returnData);
      const amountOut = decoded[0] as bigint;
      const ticksCrossed = Number(decoded[2] as bigint);
      const gasEstimate = Number(decoded[3] as bigint);
      if (amountOut <= 0n) return null;
      return {
        amountOut,
        ticksCrossed: Number.isFinite(ticksCrossed) ? ticksCrossed : null,
        gasEstimate: Number.isFinite(gasEstimate) && gasEstimate > 0 ? gasEstimate : null,
        feeRaw: null,
      };
    }
    if (mode === 'algebra-v2') {
      const decoded = algebraQuoterIface.decodeFunctionResult('quoteExactInputSingle', res.returnData);
      const amountOut = decoded[0] as bigint;
      const feeRaw = Number(decoded[1] as bigint);
      if (amountOut <= 0n) return null;
      return {
        amountOut,
        ticksCrossed: null,
        gasEstimate: null,
        feeRaw: Number.isFinite(feeRaw) ? feeRaw : null,
      };
    }
    const decoded = camelotV2RouterIface.decodeFunctionResult('getAmountsOut', res.returnData);
    const amounts = decoded[0] as bigint[];
    const amountOut = amounts[amounts.length - 1];
    if (!amountOut || amountOut <= 0n) return null;
    return { amountOut, ticksCrossed: null, gasEstimate: null, feeRaw: null };
  } catch {
    return null;
  }
}

export interface MultiDexDiscoveryResult {
  pools: VerifiedDexPool[];
  blockConsistency: BlockConsistencyInfo;
  checkedAt: number;
}

/**
 * Discovers and verifies candidate WETH/USDC pools on Arbitrum One (chainId 42161)
 * across Uniswap V3, Camelot (V3/V4/V2), SushiSwap (V3/V2), and Ramses (CL/V2 Legacy).
 * Never invents pool addresses, liquidity, or quotes.
 */
export async function discoverDexPools(
  provider: ethers.Provider
): Promise<MultiDexDiscoveryResult> {
  const checkedAt = Date.now();
  const mc = getMulticallContract(provider);
  const decimals = await ensureTokenDecimals(provider);

  // Verify quoter bytecode existence in parallel
  const [
    ethBlockNumber,
    uniQuoterOk,
    cam3QuoterOk,
    cam4QuoterOk,
    cam2RouterOk,
    sushi3QuoterOk,
    pancake3QuoterOk,
    ramsesQuoterOk,
  ] = await Promise.all([
    provider.getBlockNumber().catch(() => null),
    hasContractCode(provider, DEX_REGISTRY.UNISWAP_V3.quoter),
    hasContractCode(provider, DEX_REGISTRY.CAMELOT_V3.quoter),
    hasContractCode(provider, DEX_REGISTRY.CAMELOT_V4.quoter),
    hasContractCode(provider, DEX_REGISTRY.CAMELOT_V2.router),
    hasContractCode(provider, DEX_REGISTRY.SUSHISWAP_V3.quoter),
    hasContractCode(provider, DEX_REGISTRY.PANCAKESWAP_V3.quoter),
    hasContractCode(provider, DEX_REGISTRY.RAMSES_CL.quoter),
  ]);

  interface RawCandidate {
    dex: string;
    protocolType: VerifiedDexPool['protocolType'];
    factoryAddress: string;
    quoterAddress: string | null;
    feeHint: number | null;
    poolLabel: string;
    addressQuery: { target: string; callData: string; decode: (data: string) => string };
    v4Pool?: boolean;
    camelotV2?: boolean;
    ramsesV2?: boolean;
  }

  const rawCandidates: RawCandidate[] = [];

  for (const fee of DEX_REGISTRY.UNISWAP_V3.feeTiers) {
    rawCandidates.push({
      dex: DEX_REGISTRY.UNISWAP_V3.name,
      protocolType: 'uniswap-v3',
      factoryAddress: DEX_REGISTRY.UNISWAP_V3.factory,
      quoterAddress: uniQuoterOk ? DEX_REGISTRY.UNISWAP_V3.quoter : null,
      feeHint: fee,
      poolLabel: `UniV3 ${fee}`,
      addressQuery: {
        target: DEX_REGISTRY.UNISWAP_V3.factory,
        callData: v3FactoryIface.encodeFunctionData('getPool', [ADDRESSES.WETH, ADDRESSES.USDC, fee]),
        decode: (d) => v3FactoryIface.decodeFunctionResult('getPool', d)[0] as string,
      },
    });
  }

  rawCandidates.push({
    dex: DEX_REGISTRY.CAMELOT_V3.name,
    protocolType: 'algebra-v3',
    factoryAddress: DEX_REGISTRY.CAMELOT_V3.factory,
    quoterAddress: cam3QuoterOk ? DEX_REGISTRY.CAMELOT_V3.quoter : null,
    feeHint: null,
    poolLabel: 'Camelot V3',
    addressQuery: {
      target: DEX_REGISTRY.CAMELOT_V3.factory,
      callData: algebraFactoryIface.encodeFunctionData('poolByPair', [ADDRESSES.WETH, ADDRESSES.USDC]),
      decode: (d) => algebraFactoryIface.decodeFunctionResult('poolByPair', d)[0] as string,
    },
  });

  rawCandidates.push({
    dex: DEX_REGISTRY.CAMELOT_V4.name,
    protocolType: 'algebra-v3',
    factoryAddress: DEX_REGISTRY.CAMELOT_V4.factory,
    quoterAddress: cam4QuoterOk ? DEX_REGISTRY.CAMELOT_V4.quoter : null,
    feeHint: null,
    poolLabel: 'Camelot V4',
    v4Pool: true,
    addressQuery: {
      target: DEX_REGISTRY.CAMELOT_V4.factory,
      callData: algebraFactoryIface.encodeFunctionData('poolByPair', [ADDRESSES.WETH, ADDRESSES.USDC]),
      decode: (d) => algebraFactoryIface.decodeFunctionResult('poolByPair', d)[0] as string,
    },
  });

  rawCandidates.push({
    dex: DEX_REGISTRY.CAMELOT_V2.name,
    protocolType: 'v2',
    factoryAddress: DEX_REGISTRY.CAMELOT_V2.factory,
    quoterAddress: cam2RouterOk ? DEX_REGISTRY.CAMELOT_V2.router : null,
    feeHint: null,
    poolLabel: 'Camelot V2',
    camelotV2: true,
    addressQuery: {
      target: DEX_REGISTRY.CAMELOT_V2.factory,
      callData: v2FactoryIface.encodeFunctionData('getPair', [ADDRESSES.WETH, ADDRESSES.USDC]),
      decode: (d) => v2FactoryIface.decodeFunctionResult('getPair', d)[0] as string,
    },
  });

  for (const fee of DEX_REGISTRY.SUSHISWAP_V3.feeTiers) {
    rawCandidates.push({
      dex: DEX_REGISTRY.SUSHISWAP_V3.name,
      protocolType: 'uniswap-v3',
      factoryAddress: DEX_REGISTRY.SUSHISWAP_V3.factory,
      quoterAddress: sushi3QuoterOk ? DEX_REGISTRY.SUSHISWAP_V3.quoter : null,
      feeHint: fee,
      poolLabel: `SushiV3 ${fee}`,
      addressQuery: {
        target: DEX_REGISTRY.SUSHISWAP_V3.factory,
        callData: v3FactoryIface.encodeFunctionData('getPool', [ADDRESSES.WETH, ADDRESSES.USDC, fee]),
        decode: (d) => v3FactoryIface.decodeFunctionResult('getPool', d)[0] as string,
      },
    });
  }

  for (const fee of DEX_REGISTRY.PANCAKESWAP_V3.feeTiers) {
    rawCandidates.push({
      dex: DEX_REGISTRY.PANCAKESWAP_V3.name,
      protocolType: 'uniswap-v3',
      factoryAddress: DEX_REGISTRY.PANCAKESWAP_V3.factory,
      quoterAddress: pancake3QuoterOk ? DEX_REGISTRY.PANCAKESWAP_V3.quoter : null,
      feeHint: fee,
      poolLabel: `PancakeV3 ${fee}`,
      addressQuery: {
        target: DEX_REGISTRY.PANCAKESWAP_V3.factory,
        callData: v3FactoryIface.encodeFunctionData('getPool', [ADDRESSES.WETH, ADDRESSES.USDC, fee]),
        decode: (d) => v3FactoryIface.decodeFunctionResult('getPool', d)[0] as string,
      },
    });
  }

  rawCandidates.push({
    dex: DEX_REGISTRY.SUSHISWAP_V2.name,
    protocolType: 'v2',
    factoryAddress: DEX_REGISTRY.SUSHISWAP_V2.factory,
    quoterAddress: null,
    feeHint: 3000,
    poolLabel: 'SushiV2',
    addressQuery: {
      target: DEX_REGISTRY.SUSHISWAP_V2.factory,
      callData: v2FactoryIface.encodeFunctionData('getPair', [ADDRESSES.WETH, ADDRESSES.USDC]),
      decode: (d) => v2FactoryIface.decodeFunctionResult('getPair', d)[0] as string,
    },
  });

  for (const fee of DEX_REGISTRY.RAMSES_CL.feeTiers) {
    rawCandidates.push({
      dex: DEX_REGISTRY.RAMSES_CL.name,
      protocolType: 'uniswap-v3',
      factoryAddress: DEX_REGISTRY.RAMSES_CL.factory,
      quoterAddress: ramsesQuoterOk ? DEX_REGISTRY.RAMSES_CL.quoter : null,
      feeHint: fee,
      poolLabel: `RamsesCL ${fee}`,
      addressQuery: {
        target: DEX_REGISTRY.RAMSES_CL.factory,
        callData: v3FactoryIface.encodeFunctionData('getPool', [ADDRESSES.WETH, ADDRESSES.USDC, fee]),
        decode: (d) => v3FactoryIface.decodeFunctionResult('getPool', d)[0] as string,
      },
    });
  }

  rawCandidates.push({
    dex: DEX_REGISTRY.RAMSES_V2_LEGACY.name,
    protocolType: 'v2',
    factoryAddress: DEX_REGISTRY.RAMSES_V2_LEGACY.factory,
    quoterAddress: null,
    feeHint: null,
    poolLabel: 'Ramses V2',
    ramsesV2: true,
    addressQuery: {
      target: DEX_REGISTRY.RAMSES_V2_LEGACY.factory,
      callData: ramsesV2FactoryIface.encodeFunctionData('getPair', [ADDRESSES.WETH, ADDRESSES.USDC, false]),
      decode: (d) => ramsesV2FactoryIface.decodeFunctionResult('getPair', d)[0] as string,
    },
  });

  // Step 1: Resolve pool addresses + Arbitrum L2/L1 block metadata atomically
  const addrCalls = [
    { target: ARBSYS_ADDRESS, allowFailure: true, callData: arbSysIface.encodeFunctionData('arbBlockNumber', []) },
    { target: ADDRESSES.MULTICALL3, allowFailure: true, callData: multicallIface.encodeFunctionData('getBlockNumber', []) },
    { target: ADDRESSES.MULTICALL3, allowFailure: true, callData: multicallIface.encodeFunctionData('getCurrentBlockTimestamp', []) },
    ...rawCandidates.map((c) => ({
      target: c.addressQuery.target,
      allowFailure: true,
      callData: c.addressQuery.callData,
    })),
  ];

  const addrRes: MulticallResult[] = await mc.aggregate3.staticCall(addrCalls);
  const l2Block =
    addrRes[0]?.success && addrRes[0].returnData !== '0x'
      ? Number(arbSysIface.decodeFunctionResult('arbBlockNumber', addrRes[0].returnData)[0] as bigint)
      : 0;
  const l1Block =
    addrRes[1]?.success && addrRes[1].returnData !== '0x'
      ? Number(multicallIface.decodeFunctionResult('getBlockNumber', addrRes[1].returnData)[0] as bigint)
      : null;
  const blockTimestamp =
    addrRes[2]?.success && addrRes[2].returnData !== '0x'
      ? Number(multicallIface.decodeFunctionResult('getCurrentBlockTimestamp', addrRes[2].returnData)[0] as bigint)
      : 0;

  const deployed: Array<{ meta: RawCandidate; poolAddress: string }> = [];
  rawCandidates.forEach((meta, idx) => {
    const r = addrRes[3 + idx];
    if (!r?.success || !r.returnData || r.returnData === '0x') return;
    try {
      const addr = meta.addressQuery.decode(r.returnData);
      if (addr && ethers.isAddress(addr) && addr !== ethers.ZeroAddress) {
        deployed.push({ meta, poolAddress: addr });
      }
    } catch {
      // Ignore undeployed pool
    }
  });

  // Step 2: Inspect token0, token1, liquidity/reserves, price/fee, and WETH/USDC balances
  const inspectCalls = deployed.flatMap((d) => {
    const p = d.poolAddress;
    if (d.meta.protocolType === 'uniswap-v3') {
      return [
        { target: p, allowFailure: true, callData: v3PoolIface.encodeFunctionData('token0', []) },
        { target: p, allowFailure: true, callData: v3PoolIface.encodeFunctionData('token1', []) },
        { target: p, allowFailure: true, callData: v3PoolIface.encodeFunctionData('liquidity', []) },
        { target: p, allowFailure: true, callData: v3PoolIface.encodeFunctionData('slot0', []) },
        { target: p, allowFailure: true, callData: v3PoolIface.encodeFunctionData('fee', []) },
        { target: ADDRESSES.WETH, allowFailure: true, callData: erc20Iface.encodeFunctionData('balanceOf', [p]) },
        { target: ADDRESSES.USDC, allowFailure: true, callData: erc20Iface.encodeFunctionData('balanceOf', [p]) },
      ];
    }
    if (d.meta.protocolType === 'algebra-v3') {
      const iface = d.meta.v4Pool ? algebraV4PoolIface : algebraV2PoolIface;
      return [
        { target: p, allowFailure: true, callData: iface.encodeFunctionData('token0', []) },
        { target: p, allowFailure: true, callData: iface.encodeFunctionData('token1', []) },
        { target: p, allowFailure: true, callData: iface.encodeFunctionData('liquidity', []) },
        { target: p, allowFailure: true, callData: iface.encodeFunctionData('globalState', []) },
        { target: p, allowFailure: true, callData: '0x' },
        { target: ADDRESSES.WETH, allowFailure: true, callData: erc20Iface.encodeFunctionData('balanceOf', [p]) },
        { target: ADDRESSES.USDC, allowFailure: true, callData: erc20Iface.encodeFunctionData('balanceOf', [p]) },
      ];
    }
    const v2Iface = d.meta.camelotV2
      ? camelotV2PoolIface
      : d.meta.ramsesV2
        ? ramsesV2PoolIface
        : v2PoolIface;
    return [
      { target: p, allowFailure: true, callData: v2Iface.encodeFunctionData('token0', []) },
      { target: p, allowFailure: true, callData: v2Iface.encodeFunctionData('token1', []) },
      { target: p, allowFailure: true, callData: v2Iface.encodeFunctionData('getReserves', []) },
      { target: p, allowFailure: true, callData: '0x' },
      { target: p, allowFailure: true, callData: '0x' },
      { target: ADDRESSES.WETH, allowFailure: true, callData: erc20Iface.encodeFunctionData('balanceOf', [p]) },
      { target: ADDRESSES.USDC, allowFailure: true, callData: erc20Iface.encodeFunctionData('balanceOf', [p]) },
    ];
  });

  const inspectRes: MulticallResult[] =
    inspectCalls.length > 0 ? await mc.aggregate3.staticCall(inspectCalls) : [];

  const pools: VerifiedDexPool[] = [];
  deployed.forEach((d, i) => {
    const b = i * 7;
    const t0R = inspectRes[b];
    const t1R = inspectRes[b + 1];
    const liqR = inspectRes[b + 2];
    const stateR = inspectRes[b + 3];
    const feeR = inspectRes[b + 4];
    const wbR = inspectRes[b + 5];
    const ubR = inspectRes[b + 6];

    let token0 = '';
    let token1 = '';
    let token0IsWeth = true;
    let liquidity: string | null = null;
    let spotPriceUsdc: number | null = null;
    let feeBpsRaw: number | null = d.meta.feeHint;
    let wethBalance: number | null = null;
    let usdcBalance: number | null = null;

    if (t0R?.success && t0R.returnData !== '0x') {
      try {
        token0 = v3PoolIface.decodeFunctionResult('token0', t0R.returnData)[0] as string;
      } catch {
        token0 = '';
      }
    }
    if (t1R?.success && t1R.returnData !== '0x') {
      try {
        token1 = v3PoolIface.decodeFunctionResult('token1', t1R.returnData)[0] as string;
      } catch {
        token1 = '';
      }
    }
    const tokensVerified =
      (token0.toLowerCase() === WETH_LOWER && token1.toLowerCase() === USDC_LOWER) ||
      (token0.toLowerCase() === USDC_LOWER && token1.toLowerCase() === WETH_LOWER);
    token0IsWeth = token0.toLowerCase() === WETH_LOWER;

    if (wbR?.success && wbR.returnData !== '0x') {
      try {
        wethBalance = Number(
          ethers.formatUnits(erc20Iface.decodeFunctionResult('balanceOf', wbR.returnData)[0] as bigint, decimals.weth)
        );
      } catch {
        wethBalance = null;
      }
    }
    if (ubR?.success && ubR.returnData !== '0x') {
      try {
        usdcBalance = Number(
          ethers.formatUnits(erc20Iface.decodeFunctionResult('balanceOf', ubR.returnData)[0] as bigint, decimals.usdc)
        );
      } catch {
        usdcBalance = null;
      }
    }

    if (d.meta.protocolType === 'uniswap-v3') {
      if (liqR?.success && liqR.returnData !== '0x') {
        try {
          liquidity = (v3PoolIface.decodeFunctionResult('liquidity', liqR.returnData)[0] as bigint).toString();
        } catch {
          liquidity = null;
        }
      }
      if (stateR?.success && stateR.returnData !== '0x') {
        try {
          const s0 = v3PoolIface.decodeFunctionResult('slot0', stateR.returnData);
          spotPriceUsdc = sqrtPriceX96ToUsdcPerWeth(s0[0] as bigint, token0IsWeth, decimals.weth, decimals.usdc);
        } catch {
          spotPriceUsdc = null;
        }
      }
      if (feeR?.success && feeR.returnData !== '0x') {
        try {
          feeBpsRaw = Number(v3PoolIface.decodeFunctionResult('fee', feeR.returnData)[0] as bigint);
        } catch {
          // keep hint
        }
      }
    } else if (d.meta.protocolType === 'algebra-v3') {
      const iface = d.meta.v4Pool ? algebraV4PoolIface : algebraV2PoolIface;
      if (liqR?.success && liqR.returnData !== '0x') {
        try {
          liquidity = (iface.decodeFunctionResult('liquidity', liqR.returnData)[0] as bigint).toString();
        } catch {
          liquidity = null;
        }
      }
      if (stateR?.success && stateR.returnData !== '0x') {
        try {
          const gs = iface.decodeFunctionResult('globalState', stateR.returnData);
          spotPriceUsdc = sqrtPriceX96ToUsdcPerWeth(gs[0] as bigint, token0IsWeth, decimals.weth, decimals.usdc);
          feeBpsRaw = Number(gs[2] as bigint);
        } catch {
          spotPriceUsdc = null;
        }
      }
    } else {
      const iface = d.meta.camelotV2
        ? camelotV2PoolIface
        : d.meta.ramsesV2
          ? ramsesV2PoolIface
          : v2PoolIface;
      if (liqR?.success && liqR.returnData !== '0x') {
        try {
          const res = iface.decodeFunctionResult('getReserves', liqR.returnData);
          const r0 = res[0] as bigint;
          const r1 = res[1] as bigint;
          const wRes = Number(ethers.formatUnits(token0IsWeth ? r0 : r1, decimals.weth));
          const uRes = Number(ethers.formatUnits(token0IsWeth ? r1 : r0, decimals.usdc));
          liquidity = `${r0.toString()}`;
          if (wRes > 0 && uRes > 0) {
            spotPriceUsdc = uRes / wRes;
          }
          if (d.meta.camelotV2) {
            feeBpsRaw = Number(res[2] as bigint) * 10; // Camelot V2 stores fee / 100000 -> normalize to 1/1e6
          }
        } catch {
          liquidity = null;
        }
      }
    }

    const id = `${d.meta.dex.toLowerCase().replace(/\s+/g, '-')}:${feeBpsRaw ?? 'dyn'}:${d.poolAddress.slice(0, 8)}`;
    const feeLabel =
      d.meta.protocolType === 'algebra-v3'
        ? `${formatFeeBpsLabel(feeBpsRaw)} (dyn)`
        : d.meta.dex === DEX_REGISTRY.SUSHISWAP_V2.name
          ? '0.30%'
          : d.meta.camelotV2
            ? `${formatFeeBpsLabel(feeBpsRaw)} (dir)`
            : formatFeeBpsLabel(feeBpsRaw);

    pools.push({
      id,
      chainId: ARBITRUM_CHAIN_ID,
      dex: d.meta.dex,
      protocolType: d.meta.protocolType,
      poolLabel: d.meta.poolLabel,
      factoryAddress: d.meta.factoryAddress,
      poolAddress: d.poolAddress,
      quoterAddress: d.meta.quoterAddress,
      feeLabel,
      feeBpsRaw,
      token0,
      token1,
      token0Decimals: tokensVerified ? (token0IsWeth ? decimals.weth : decimals.usdc) : null,
      token1Decimals: tokensVerified ? (token0IsWeth ? decimals.usdc : decimals.weth) : null,
      token0IsWeth,
      liquidity,
      wethBalance,
      usdcBalance,
      spotPriceUsdc,
      quoteWethToUsdcOk: false,
      quoteUsdcToWethOk: false,
      quoteSampleUsdcOut: null,
      quoteSampleWethOut: null,
      quoteStatus: d.meta.quoterAddress ? 'failed' : 'no-quoter',
      quoteError: d.meta.quoterAddress
        ? null
        : d.meta.dex === DEX_REGISTRY.RAMSES_CL.name
          ? 'Documented Ramses QuoterV2 has no deployed bytecode on Arbitrum One'
          : 'No standalone quoter contract configured for this V2 factory',
      included: false,
      exclusionReason: null,
      blockNumber: l2Block,
      checkedAt,
    });
  });

  // Step 3: Execute live bidirectional quote verification on liquid candidates (plus Camelot V4 / V2 checks)
  const testWethIn = ethers.parseUnits('1', decimals.weth);
  const testUsdcIn = ethers.parseUnits('1500', decimals.usdc);
  const quoteSpecs: Array<{
    poolIdx: number;
    dir: 'sell' | 'buy';
    mode: 'v3' | 'algebra-v2' | 'algebra-v4' | 'cam-v2';
    target: string;
    callData: string;
  }> = [];

  pools.forEach((pool, poolIdx) => {
    if (!pool.quoterAddress) return;
    // Skip zero-balance dust pools to keep discovery fast & RPC-polite
    if ((pool.wethBalance ?? 0) < 0.05 || (pool.usdcBalance ?? 0) < 50) {
      pool.quoteStatus = 'failed';
      pool.quoteError = 'Skipped quote probe (dust balance)';
      return;
    }
    const q1 = buildQuoteCallData(pool, ADDRESSES.WETH, ADDRESSES.USDC, testWethIn);
    const q2 = buildQuoteCallData(pool, ADDRESSES.USDC, ADDRESSES.WETH, testUsdcIn);
    if (q1) quoteSpecs.push({ poolIdx, dir: 'sell', ...q1 });
    if (q2) quoteSpecs.push({ poolIdx, dir: 'buy', ...q2 });
  });

  const quoteRes: MulticallResult[] =
    quoteSpecs.length > 0 ? await mc.aggregate3.staticCall(quoteSpecs.map((s) => ({
      target: s.target,
      allowFailure: true,
      callData: s.callData,
    }))) : [];

  quoteSpecs.forEach((spec, idx) => {
    const pool = pools[spec.poolIdx];
    const decoded = decodeQuoteResult(spec.mode, quoteRes[idx]);
    if (!decoded) return;
    if (spec.dir === 'sell') {
      pool.quoteWethToUsdcOk = true;
      pool.quoteSampleUsdcOut = Number(ethers.formatUnits(decoded.amountOut, decimals.usdc));
    } else {
      pool.quoteUsdcToWethOk = true;
      pool.quoteSampleWethOut = Number(ethers.formatUnits(decoded.amountOut, decimals.weth));
    }
  });

  // Finalize inclusion / exclusion status honestly
  for (const pool of pools) {
    const tokensOk =
      (pool.token0.toLowerCase() === WETH_LOWER && pool.token1.toLowerCase() === USDC_LOWER) ||
      (pool.token0.toLowerCase() === USDC_LOWER && pool.token1.toLowerCase() === WETH_LOWER);
    const liquidEnough =
      (pool.wethBalance ?? 0) >= MIN_LIQUIDITY_WETH &&
      (pool.usdcBalance ?? 0) >= MIN_LIQUIDITY_USDC &&
      pool.liquidity !== null &&
      pool.liquidity !== '0';

    if (pool.quoterAddress) {
      if (pool.quoteWethToUsdcOk && pool.quoteUsdcToWethOk) {
        pool.quoteStatus = 'verified';
        pool.quoteError = null;
      } else if (pool.quoteWethToUsdcOk || pool.quoteUsdcToWethOk) {
        pool.quoteStatus = 'partial';
        pool.quoteError = !pool.quoteWethToUsdcOk
          ? 'WETH -> USDC quote reverted'
          : 'USDC -> WETH quote reverted';
      } else if (!pool.quoteError) {
        pool.quoteStatus = 'failed';
        pool.quoteError = 'Bidirectional quote simulation reverted';
      }
    }

    if (!tokensOk) {
      pool.included = false;
      pool.exclusionReason = 'Token pair verification failed';
    } else if (!pool.quoterAddress) {
      pool.included = false;
      pool.exclusionReason = !liquidEnough
        ? `Insufficient liquidity (${(pool.wethBalance ?? 0).toFixed(2)} WETH / $${Math.round(pool.usdcBalance ?? 0).toLocaleString('en-US')} USDC) & no verified quoter`
        : pool.quoteError || 'No verified on-chain quoter';
    } else if (!liquidEnough) {
      pool.included = false;
      pool.exclusionReason = `Below min liquidity (${MIN_LIQUIDITY_WETH} WETH & $${MIN_LIQUIDITY_USDC.toLocaleString('en-US')} USDC)`;
    } else if (pool.quoteStatus !== 'verified') {
      pool.included = false;
      pool.exclusionReason = pool.quoteError || 'Unreliable quote data';
    } else {
      pool.included = true;
      pool.exclusionReason = null;
    }
  }

  // Sort: included first, then by USDC balance descending
  pools.sort((a, b) => {
    if (a.included !== b.included) return a.included ? -1 : 1;
    return (b.usdcBalance ?? 0) - (a.usdcBalance ?? 0);
  });

  const blockDiff =
    ethBlockNumber !== null && l2Block > 0 ? Math.abs(l2Block - ethBlockNumber) : null;
  const consistent = l2Block > 0 && (blockDiff === null || blockDiff <= MAX_LEG_BLOCK_DRIFT);

  return {
    pools,
    checkedAt,
    blockConsistency: {
      l2BlockNumber: l2Block,
      ethBlockNumber,
      l1BlockNumber: l1Block,
      blockTimestamp,
      blockDiff,
      consistent,
      note: consistent
        ? 'ArbSys L2 block matches eth_blockNumber (Multicall3 block.number shown as L1 reference).'
        : `L2 block drift detected (${blockDiff ?? '?'} blocks between ArbSys and eth_blockNumber).`,
    },
  };
}

/**
 * Executes a real-time multi-DEX arbitrage scan across all INCLUDED verified pools
 * (e.g. Uniswap V3 500, Uniswap V3 3000, SushiSwap V3 500, Camelot V3 Algebra)
 * for all cross-DEX & cross-tier directions and all configured trade sizes.
 */
const SHADOW_GAS_MEASUREMENT_TTL_MS = 5 * 60_000;

export interface RouteGasMeasurementEntry {
  estimatedGasWithMargin: number;
  updatedAt: number;
  blockNumber: number;
}

export function resolveRouteGasEstimate(params: {
  configuredGasUnits: number;
  sizeWeth: number;
  sellPoolLabel: string;
  buyPoolLabel: string;
  leg1GasEstimate: number | null;
  leg2GasEstimate: number | null;
  lastMeasuredGasByRoute: Record<string, RouteGasMeasurementEntry>;
  gasPriceWei: bigint | null;
  nowMs: number;
}): {
  routeGasUnitsUsed: number;
  routeGasCostWeth: number | null;
  gasSource: NonNullable<QuoteRow['gasSource']>;
  shadowMeasurementIsFresh: boolean;
} {
  const {
    configuredGasUnits,
    sizeWeth,
    sellPoolLabel,
    buyPoolLabel,
    leg1GasEstimate,
    leg2GasEstimate,
    lastMeasuredGasByRoute,
    gasPriceWei,
    nowMs,
  } = params;

  const quoterLeg1 =
    leg1GasEstimate !== null && Number.isFinite(leg1GasEstimate) && leg1GasEstimate > 0
      ? leg1GasEstimate
      : null;
  const quoterLeg2 =
    leg2GasEstimate !== null && Number.isFinite(leg2GasEstimate) && leg2GasEstimate > 0
      ? leg2GasEstimate
      : null;
  const quoterGasUnitsUsed = Math.round((quoterLeg1 ?? 0) + (quoterLeg2 ?? 0));

  const routeMeasurementKey = `${sizeWeth}:${sellPoolLabel}->${buyPoolLabel}`;
  const shadowGasMeasurement = lastMeasuredGasByRoute[routeMeasurementKey];
  const measurementAgeMs = shadowGasMeasurement ? nowMs - shadowGasMeasurement.updatedAt : -1;
  const shadowMeasurementIsFresh = Boolean(
    shadowGasMeasurement &&
      Number.isFinite(shadowGasMeasurement.estimatedGasWithMargin) &&
      shadowGasMeasurement.estimatedGasWithMargin > 0 &&
      Number.isFinite(shadowGasMeasurement.updatedAt) &&
      shadowGasMeasurement.updatedAt > 0 &&
      measurementAgeMs >= 0 &&
      measurementAgeMs <= SHADOW_GAS_MEASUREMENT_TTL_MS
  );
  const shadowMeasuredGasUnitsUsed = shadowMeasurementIsFresh
    ? Math.ceil(shadowGasMeasurement!.estimatedGasWithMargin)
    : 0;

  // Shadow's buffered full-tx estimate already includes Arbitrum L1 gas; never add L1 again.
  const routeGasUnitsUsed = Math.max(
    configuredGasUnits,
    quoterGasUnitsUsed,
    shadowMeasuredGasUnitsUsed
  );

  let gasSource: NonNullable<QuoteRow['gasSource']>;
  if (
    shadowMeasurementIsFresh &&
    shadowMeasuredGasUnitsUsed > 0 &&
    shadowMeasuredGasUnitsUsed >= configuredGasUnits &&
    shadowMeasuredGasUnitsUsed >= quoterGasUnitsUsed
  ) {
    gasSource = 'shadow-measured';
  } else if (quoterGasUnitsUsed > 0 && quoterGasUnitsUsed >= configuredGasUnits) {
    gasSource =
      quoterLeg1 !== null && quoterLeg2 !== null ? 'quoter-measured' : 'mixed';
  } else {
    gasSource = 'configured-estimate';
  }

  const routeGasCostWeth =
    gasPriceWei !== null && gasPriceWei > 0n
      ? Number(ethers.formatUnits(gasPriceWei * BigInt(routeGasUnitsUsed), WETH_DECIMALS))
      : null;

  return { routeGasUnitsUsed, routeGasCostWeth, gasSource, shadowMeasurementIsFresh };
}

export interface RouteProfitabilityInput {
  sizeWeth: number;
  usdcOut: number;
  wethOut: number;
  sellFeeRaw: number;
  buyFeeRaw: number;
  spotLeg1: number | null;
  spotLeg2: number | null;
  refEthPriceUsdc: number | null;
  routeGasCostWeth: number | null;
  flashLoanFeeWeth: number | null;
  slippageBufferWeth: number;
}

export interface RouteProfitabilityResult {
  sellPriceUsdc: number;
  buyPriceUsdc: number | null;
  effectiveRefPrice: number;
  grossWeth: number;
  grossUsdc: number;
  uniTradingFeesUsdc: number;
  spreadBeforeUniFeesUsdc: number;
  priceImpactPctLeg1: number | null;
  priceImpactPctLeg2: number | null;
  flashLoanFeeUsdc: number | null;
  gasCostUsdc: number | null;
  slippageBufferUsdc: number | null;
  buffersTotalWeth: number | null;
  totalEstimatedCostsUsdc: number | null;
  netWeth: number | null;
  netUsdc: number | null;
  netProfitPct: number | null;
  allCostsKnown: boolean;
}

/**
 * Pure route profitability calculation.
 * Quoted outputs (usdcOut, wethOut) already include DEX swap fees and price impact.
 * uniTradingFeesUsdc and spreadBeforeUniFeesUsdc are informational only and are NEVER
 * deducted again from grossUsdc, keeping grossUsdc - totalEstimatedCostsUsdc === netUsdc exact.
 */
export function computeRouteProfitability(
  input: RouteProfitabilityInput
): RouteProfitabilityResult {
  const {
    sizeWeth,
    usdcOut,
    wethOut,
    sellFeeRaw,
    buyFeeRaw,
    spotLeg1,
    spotLeg2,
    refEthPriceUsdc,
    routeGasCostWeth,
    flashLoanFeeWeth,
    slippageBufferWeth,
  } = input;

  const sellPriceUsdc = sizeWeth > 0 ? usdcOut / sizeWeth : 0;
  const buyPriceUsdc = wethOut > 0 ? usdcOut / wethOut : null;
  const effectiveRefPrice = refEthPriceUsdc ?? sellPriceUsdc;

  const grossWeth = wethOut - sizeWeth;
  const grossUsdc = grossWeth * effectiveRefPrice;

  const feeLeg1Usdc = sizeWeth * effectiveRefPrice * (sellFeeRaw / 1_000_000);
  const feeLeg2Usdc = usdcOut * (buyFeeRaw / 1_000_000);
  const uniTradingFeesUsdc = feeLeg1Usdc + feeLeg2Usdc;
  const spreadBeforeUniFeesUsdc = grossUsdc + uniTradingFeesUsdc;

  const priceImpactPctLeg1 =
    spotLeg1 && spotLeg1 > 0 ? ((spotLeg1 - sellPriceUsdc) / spotLeg1) * 100 : null;
  const priceImpactPctLeg2 =
    spotLeg2 && spotLeg2 > 0 && buyPriceUsdc !== null
      ? ((buyPriceUsdc - spotLeg2) / spotLeg2) * 100
      : null;

  const flashLoanFeeUsdc =
    flashLoanFeeWeth !== null && refEthPriceUsdc !== null
      ? flashLoanFeeWeth * refEthPriceUsdc
      : null;
  const gasCostUsdc =
    routeGasCostWeth !== null && refEthPriceUsdc !== null
      ? routeGasCostWeth * refEthPriceUsdc
      : null;
  const slippageBufferUsdc =
    refEthPriceUsdc !== null ? slippageBufferWeth * refEthPriceUsdc : null;

  const allCostsKnown =
    routeGasCostWeth !== null &&
    gasCostUsdc !== null &&
    flashLoanFeeWeth !== null &&
    flashLoanFeeUsdc !== null &&
    slippageBufferUsdc !== null &&
    refEthPriceUsdc !== null;

  const buffersTotalWeth =
    flashLoanFeeWeth !== null ? flashLoanFeeWeth + slippageBufferWeth : null;

  const totalEstimatedCostsUsdc = allCostsKnown
    ? flashLoanFeeUsdc + gasCostUsdc + slippageBufferUsdc
    : null;
  const netWeth =
    routeGasCostWeth !== null && flashLoanFeeWeth !== null
      ? grossWeth - flashLoanFeeWeth - routeGasCostWeth - slippageBufferWeth
      : null;
  const netUsdc =
    netWeth !== null && refEthPriceUsdc !== null ? netWeth * refEthPriceUsdc : null;
  const netProfitPct =
    netUsdc !== null && refEthPriceUsdc !== null && sizeWeth > 0
      ? (netUsdc / (sizeWeth * refEthPriceUsdc)) * 100
      : null;

  return {
    sellPriceUsdc,
    buyPriceUsdc,
    effectiveRefPrice,
    grossWeth,
    grossUsdc,
    uniTradingFeesUsdc,
    spreadBeforeUniFeesUsdc,
    priceImpactPctLeg1,
    priceImpactPctLeg2,
    flashLoanFeeUsdc,
    gasCostUsdc,
    slippageBufferUsdc,
    buffersTotalWeth,
    totalEstimatedCostsUsdc,
    netWeth,
    netUsdc,
    netProfitPct,
    allCostsKnown,
  };
}

export async function runMultiDexArbScan(params: {
  provider: ethers.Provider;
  settings: ArbSettings;
  discoveredPools: VerifiedDexPool[];
  trigger: string;
  lastMeasuredGasByRoute?: Record<string, RouteGasMeasurementEntry>;
}): Promise<ScanSample> {
  const { provider, settings, discoveredPools, trigger, lastMeasuredGasByRoute = {} } = params;
  const tradeSizes = parsePositiveNumberList(settings.tradeSizesText);
  if (tradeSizes.length === 0) {
    throw new Error('Configure at least one positive trade size in Settings.');
  }

  const activePools = discoveredPools.filter((p) => p.included && p.quoterAddress);
  if (activePools.length < 2) {
    throw new Error(
      `Need at least 2 verified liquid pools for cross-DEX arbitrage (found ${activePools.length}).`
    );
  }

  const scanStart = performance.now();
  const mc = getMulticallContract(provider);

  const [collectorAddr, feeData, ethBlockBefore] = await Promise.all([
    ensureBalancerCollector(provider),
    provider.getFeeData().catch(() => null),
    provider.getBlockNumber().catch(() => null),
  ]);

  // Build Leg 1 requests (WETH -> USDC) for every (sizeWeth, poolA)
  interface Leg1Req {
    sizeWeth: number;
    sizeWei: bigint;
    poolIdx: number;
    mode: 'v3' | 'algebra-v2' | 'algebra-v4' | 'cam-v2';
    target: string;
    callData: string;
  }
  const leg1Requests: Leg1Req[] = [];
  for (const sizeWeth of tradeSizes) {
    const sizeWei = ethers.parseUnits(sizeWeth.toString(), WETH_DECIMALS);
    activePools.forEach((pool, poolIdx) => {
      const spec = buildQuoteCallData(pool, ADDRESSES.WETH, ADDRESSES.USDC, sizeWei);
      if (spec) {
        leg1Requests.push({ sizeWeth, sizeWei, poolIdx, ...spec });
      }
    });
  }

  const hasCollector = Boolean(collectorAddr);
  const poolStart = hasCollector ? 5 : 4;
  const leg1Start = poolStart + activePools.length * 4;

  // Batch 1: atomic L2 block (ArbSys), L1 ref block (Multicall3), timestamp, basefee, Balancer fee, pool states, Leg 1 quotes
  const batch1Calls = [
    { target: ARBSYS_ADDRESS, allowFailure: true, callData: arbSysIface.encodeFunctionData('arbBlockNumber', []) },
    { target: ADDRESSES.MULTICALL3, allowFailure: true, callData: multicallIface.encodeFunctionData('getBlockNumber', []) },
    { target: ADDRESSES.MULTICALL3, allowFailure: true, callData: multicallIface.encodeFunctionData('getCurrentBlockTimestamp', []) },
    { target: ADDRESSES.MULTICALL3, allowFailure: true, callData: multicallIface.encodeFunctionData('getBasefee', []) },
    ...(hasCollector && collectorAddr
      ? [{ target: collectorAddr, allowFailure: true, callData: balancerFeesIface.encodeFunctionData('getFlashLoanFeePercentage', []) }]
      : []),
    ...activePools.flatMap((p) => {
      const stateCall =
        p.protocolType === 'algebra-v3'
          ? {
              target: p.poolAddress,
              allowFailure: true,
              callData: (p.dex === DEX_REGISTRY.CAMELOT_V4.name ? algebraV4PoolIface : algebraV2PoolIface).encodeFunctionData('globalState', []),
            }
          : {
              target: p.poolAddress,
              allowFailure: true,
              callData: v3PoolIface.encodeFunctionData('slot0', []),
            };
      return [
        stateCall,
        { target: p.poolAddress, allowFailure: true, callData: v3PoolIface.encodeFunctionData('liquidity', []) },
        { target: ADDRESSES.WETH, allowFailure: true, callData: erc20Iface.encodeFunctionData('balanceOf', [p.poolAddress]) },
        { target: ADDRESSES.USDC, allowFailure: true, callData: erc20Iface.encodeFunctionData('balanceOf', [p.poolAddress]) },
      ];
    }),
    ...leg1Requests.map((req) => ({
      target: req.target,
      allowFailure: true,
      callData: req.callData,
    })),
  ];

  const batch1Raw: MulticallResult[] = await mc.aggregate3.staticCall(batch1Calls);

  const l2BlockNumber =
    batch1Raw[0]?.success && batch1Raw[0].returnData !== '0x'
      ? Number(arbSysIface.decodeFunctionResult('arbBlockNumber', batch1Raw[0].returnData)[0] as bigint)
      : 0;
  const l1BlockNumber =
    batch1Raw[1]?.success && batch1Raw[1].returnData !== '0x'
      ? Number(multicallIface.decodeFunctionResult('getBlockNumber', batch1Raw[1].returnData)[0] as bigint)
      : null;
  if (l2BlockNumber <= 0) {
    throw new Error('RPC did not return a valid Arbitrum One L2 block number from ArbSys.');
  }

  const blockTimestamp =
    batch1Raw[2]?.success && batch1Raw[2].returnData !== '0x'
      ? Number(multicallIface.decodeFunctionResult('getCurrentBlockTimestamp', batch1Raw[2].returnData)[0] as bigint)
      : 0;
  const baseFeeWei =
    batch1Raw[3]?.success && batch1Raw[3].returnData !== '0x'
      ? (multicallIface.decodeFunctionResult('getBasefee', batch1Raw[3].returnData)[0] as bigint)
      : null;

  let onChainBalancerFeePct: number | null = null;
  if (hasCollector && batch1Raw[4]?.success && batch1Raw[4].returnData !== '0x') {
    try {
      const feeRaw = balancerFeesIface.decodeFunctionResult('getFlashLoanFeePercentage', batch1Raw[4].returnData)[0] as bigint;
      const pct = Number(ethers.formatUnits(feeRaw, 16));
      if (Number.isFinite(pct) && pct >= 0) onChainBalancerFeePct = pct;
    } catch {
      onChainBalancerFeePct = null;
    }
  }

  const effectiveFlashFeePct: number | null =
    settings.flashLoanFeePct > 0 ? settings.flashLoanFeePct : onChainBalancerFeePct;
  const flashLoanFeeSource: QuoteRow['flashLoanFeeSource'] =
    settings.flashLoanFeePct > 0
      ? 'override'
      : onChainBalancerFeePct !== null
        ? 'on-chain'
        : 'unknown';

  // Decode live pool states and refresh spotPrice/liquidity/balances in a snapshot copy
  const spotByPoolIdx = new Map<number, number | null>();
  const dynamicFeeByPoolIdx = new Map<number, number | null>();
  const updatedActivePools: VerifiedDexPool[] = activePools.map((p, idx) => {
    const base = poolStart + idx * 4;
    const stateRes = batch1Raw[base];
    const liqRes = batch1Raw[base + 1];
    const wbRes = batch1Raw[base + 2];
    const ubRes = batch1Raw[base + 3];

    let spotPriceUsdc = p.spotPriceUsdc;
    let feeBpsRaw = p.feeBpsRaw;
    let liquidity = p.liquidity;
    let wethBalance = p.wethBalance;
    let usdcBalance = p.usdcBalance;

    if (stateRes?.success && stateRes.returnData !== '0x') {
      try {
        if (p.protocolType === 'algebra-v3') {
          const iface = p.dex === DEX_REGISTRY.CAMELOT_V4.name ? algebraV4PoolIface : algebraV2PoolIface;
          const gs = iface.decodeFunctionResult('globalState', stateRes.returnData);
          spotPriceUsdc = sqrtPriceX96ToUsdcPerWeth(gs[0] as bigint, p.token0IsWeth);
          feeBpsRaw = Number(gs[2] as bigint);
        } else {
          const s0 = v3PoolIface.decodeFunctionResult('slot0', stateRes.returnData);
          spotPriceUsdc = sqrtPriceX96ToUsdcPerWeth(s0[0] as bigint, p.token0IsWeth);
        }
      } catch {
        // Keep previous spot
      }
    }
    if (liqRes?.success && liqRes.returnData !== '0x') {
      try {
        liquidity = (v3PoolIface.decodeFunctionResult('liquidity', liqRes.returnData)[0] as bigint).toString();
      } catch {
        // Keep previous
      }
    }
    if (wbRes?.success && wbRes.returnData !== '0x') {
      try {
        wethBalance = Number(
          ethers.formatUnits(erc20Iface.decodeFunctionResult('balanceOf', wbRes.returnData)[0] as bigint, WETH_DECIMALS)
        );
      } catch {
        // Keep previous
      }
    }
    if (ubRes?.success && ubRes.returnData !== '0x') {
      try {
        usdcBalance = Number(
          ethers.formatUnits(erc20Iface.decodeFunctionResult('balanceOf', ubRes.returnData)[0] as bigint, USDC_DECIMALS)
        );
      } catch {
        // Keep previous
      }
    }

    spotByPoolIdx.set(idx, spotPriceUsdc);
    dynamicFeeByPoolIdx.set(idx, feeBpsRaw);

    return {
      ...p,
      spotPriceUsdc,
      feeBpsRaw,
      feeLabel: p.protocolType === 'algebra-v3' ? `${formatFeeBpsLabel(feeBpsRaw)} (dyn)` : formatFeeBpsLabel(feeBpsRaw),
      liquidity,
      wethBalance,
      usdcBalance,
      blockNumber: l2BlockNumber,
      checkedAt: Date.now(),
    };
  });

  // Backward-compatible PoolSnapshot list (Uniswap V3 primary pools + other included pools)
  const poolSnapshots: PoolSnapshot[] = updatedActivePools
    .filter((p) => p.dex === DEX_REGISTRY.UNISWAP_V3.name)
    .map((p) => ({
      feeTier: p.feeBpsRaw ?? 0,
      address: p.poolAddress,
      verified: true,
      spotPriceUsdc: p.spotPriceUsdc,
      tick: null,
      liquidity: p.liquidity,
      wethBalance: p.wethBalance,
      usdcBalance: p.usdcBalance,
    }));

  // Reference ETH/USDC price from the verified pool with the deepest USDC balance
  let refEthPriceUsdc: number | null = null;
  let bestUsdcDepth = -1;
  for (const p of updatedActivePools) {
    if (p.spotPriceUsdc !== null && (p.usdcBalance ?? 0) > bestUsdcDepth) {
      bestUsdcDepth = p.usdcBalance ?? 0;
      refEthPriceUsdc = p.spotPriceUsdc;
    }
  }

  // Gas cost (UNKNOWN if unavailable)
  const gasPriceWei = feeData?.gasPrice ?? feeData?.maxFeePerGas ?? baseFeeWei ?? null;
  const gasPriceGwei =
    gasPriceWei !== null && gasPriceWei > 0n
      ? Number(ethers.formatUnits(gasPriceWei, 'gwei'))
      : null;
  const gasUnitsUsed = Math.max(0, Math.round(settings.gasUnits));
  const gasCostWeth =
    gasPriceWei !== null && gasPriceWei > 0n
      ? Number(ethers.formatUnits(gasPriceWei * BigInt(gasUnitsUsed), WETH_DECIMALS))
      : null;

  // Decode Leg 1 quotes
  const leg1Outputs = new Map<
    string,
    { amountOut: bigint; ticksCrossed: number | null; gasEstimate: number | null; feeRaw: number | null }
  >();
  leg1Requests.forEach((req, idx) => {
    const decoded = decodeQuoteResult(req.mode, batch1Raw[leg1Start + idx]);
    if (decoded) {
      leg1Outputs.set(`${req.sizeWeth}:${req.poolIdx}`, decoded);
      if (decoded.feeRaw !== null) {
        dynamicFeeByPoolIdx.set(req.poolIdx, decoded.feeRaw);
      }
    }
  });

  // Batch 2: ArbSys block consistency check + Leg 2 (USDC -> WETH) across ALL different pools (cross-DEX & cross-tier!)
  interface Leg2Req {
    sizeWeth: number;
    sellIdx: number;
    buyIdx: number;
    mode: 'v3' | 'algebra-v2' | 'algebra-v4' | 'cam-v2';
    target: string;
    callData: string;
  }
  const leg2Requests: Leg2Req[] = [];
  for (const sizeWeth of tradeSizes) {
    for (let sellIdx = 0; sellIdx < updatedActivePools.length; sellIdx++) {
      const leg1 = leg1Outputs.get(`${sizeWeth}:${sellIdx}`);
      if (!leg1) continue;
      for (let buyIdx = 0; buyIdx < updatedActivePools.length; buyIdx++) {
        if (sellIdx === buyIdx) continue;
        const spec = buildQuoteCallData(
          updatedActivePools[buyIdx],
          ADDRESSES.USDC,
          ADDRESSES.WETH,
          leg1.amountOut
        );
        if (spec) {
          leg2Requests.push({ sizeWeth, sellIdx, buyIdx, ...spec });
        }
      }
    }
  }

  let l2BlockLeg2: number | null = l2BlockNumber;
  const leg2Outputs = new Map<
    string,
    { amountOut: bigint; ticksCrossed: number | null; gasEstimate: number | null; feeRaw: number | null }
  >();

  if (leg2Requests.length > 0) {
    const batch2Calls = [
      { target: ARBSYS_ADDRESS, allowFailure: true, callData: arbSysIface.encodeFunctionData('arbBlockNumber', []) },
      ...leg2Requests.map((req) => ({
        target: req.target,
        allowFailure: true,
        callData: req.callData,
      })),
    ];
    const batch2Raw: MulticallResult[] = await mc.aggregate3.staticCall(batch2Calls);
    if (batch2Raw[0]?.success && batch2Raw[0].returnData !== '0x') {
      l2BlockLeg2 = Number(
        arbSysIface.decodeFunctionResult('arbBlockNumber', batch2Raw[0].returnData)[0] as bigint
      );
    }
    leg2Requests.forEach((req, idx) => {
      const decoded = decodeQuoteResult(req.mode, batch2Raw[1 + idx]);
      if (decoded) {
        leg2Outputs.set(`${req.sizeWeth}:${req.sellIdx}:${req.buyIdx}`, decoded);
        if (decoded.feeRaw !== null) {
          dynamicFeeByPoolIdx.set(req.buyIdx, decoded.feeRaw);
        }
      }
    });
  }

  const legBlockDiff =
    l2BlockLeg2 !== null && l2BlockNumber > 0 ? Math.abs(l2BlockLeg2 - l2BlockNumber) : null;
  const blockConsistent =
    l2BlockNumber > 0 && (legBlockDiff === null || legBlockDiff <= MAX_LEG_BLOCK_DRIFT);

  const blockConsistency: BlockConsistencyInfo = {
    l2BlockNumber,
    l2BlockLeg2,
    ethBlockNumber: ethBlockBefore,
    l1BlockNumber,
    blockTimestamp,
    blockDiff: legBlockDiff,
    consistent: blockConsistent,
    note: blockConsistent
      ? legBlockDiff === 0
        ? 'Leg 1 & Leg 2 quoted on identical Arbitrum L2 block.'
        : `L2 block delta between Leg 1 & Leg 2: ${legBlockDiff ?? 0} block${legBlockDiff === 1 ? '' : 's'} (within ${MAX_LEG_BLOCK_DRIFT}-block window).`
      : `Inconsistent snapshot: ${legBlockDiff} L2 blocks between Leg 1 & Leg 2 — excluded from profitable classification.`,
  };

  // Update discoveredPools array with latest live stats for active pools
  const activeByAddr = new Map(
    updatedActivePools.map((p) => [p.poolAddress.toLowerCase(), p])
  );
  const refreshedDiscoveredPools = discoveredPools.map(
    (p) => activeByAddr.get(p.poolAddress.toLowerCase()) ?? p
  );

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

    for (let sellIdx = 0; sellIdx < updatedActivePools.length; sellIdx++) {
      const sellPool = updatedActivePools[sellIdx];
      for (let buyIdx = 0; buyIdx < updatedActivePools.length; buyIdx++) {
        if (sellIdx === buyIdx) continue;
        const buyPool = updatedActivePools[buyIdx];

        const leg1 = leg1Outputs.get(`${sizeWeth}:${sellIdx}`);
        const leg2 = leg2Outputs.get(`${sizeWeth}:${sellIdx}:${buyIdx}`);

        // Prefer exact per-leg dynamic fees (e.g., Algebra/Camelot V3) over pool-level cache
        const sellFeeRaw = leg1?.feeRaw ?? dynamicFeeByPoolIdx.get(sellIdx) ?? sellPool.feeBpsRaw ?? 0;
        const buyFeeRaw = leg2?.feeRaw ?? dynamicFeeByPoolIdx.get(buyIdx) ?? buyPool.feeBpsRaw ?? 0;
        const isCrossDex = sellPool.dex !== buyPool.dex;
        const directionLabel = `Buy ${buyPool.poolLabel} → Sell ${sellPool.poolLabel}`;
        const rowId = `${now}-${l2BlockNumber}-${sizeWeth}-${sellPool.id}-${buyPool.id}`;

        const flashLoanFeeWeth =
          effectiveFlashFeePct !== null ? sizeWeth * (effectiveFlashFeePct / 100) : null;
        const flashLoanFeeUsdc =
          flashLoanFeeWeth !== null && refEthPriceUsdc !== null
            ? flashLoanFeeWeth * refEthPriceUsdc
            : null;
        const slippageBufferUsdc =
          refEthPriceUsdc !== null ? slippageBufferWeth * refEthPriceUsdc : null;

        const {
          routeGasUnitsUsed,
          routeGasCostWeth,
          gasSource: resolvedGasSource,
        } = resolveRouteGasEstimate({
          configuredGasUnits: gasUnitsUsed,
          sizeWeth,
          sellPoolLabel: sellPool.poolLabel,
          buyPoolLabel: buyPool.poolLabel,
          leg1GasEstimate: leg1?.gasEstimate ?? null,
          leg2GasEstimate: leg2?.gasEstimate ?? null,
          lastMeasuredGasByRoute,
          gasPriceWei,
          nowMs: now,
        });
        const routeGasCostUsdc =
          routeGasCostWeth !== null && refEthPriceUsdc !== null
            ? routeGasCostWeth * refEthPriceUsdc
            : null;

        if (!leg1 || !leg2) {
          rows.push({
            id: rowId,
            timestamp: now,
            blockNumber: l2BlockNumber,
            blockTimestamp,
            l1BlockNumber,
            blockConsistent,
            sizeWeth,
            tierA: sellFeeRaw,
            tierB: buyFeeRaw,
            buyPoolFee: buyFeeRaw,
            sellPoolFee: sellFeeRaw,
            sellDex: sellPool.dex,
            buyDex: buyPool.dex,
            sellPoolLabel: sellPool.poolLabel,
            buyPoolLabel: buyPool.poolLabel,
            sellPoolAddress: sellPool.poolAddress,
            buyPoolAddress: buyPool.poolAddress,
            isCrossDex,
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
            gasCostWeth: routeGasCostWeth,
            gasCostUsdc: routeGasCostUsdc,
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
            gasUnitsUsed: routeGasUnitsUsed,
            gasSource: resolvedGasSource,
            scanLatencyMs,
            quoteAgeMs,
            confidence: 'Unavailable',
            confidenceNote: 'On-chain quote reverted or insufficient pool liquidity',
            status: 'INSUFFICIENT DATA',
            reason: !leg1
              ? `Leg 1 quote (${sellPool.poolLabel}) reverted`
              : `Leg 2 quote (${buyPool.poolLabel}) reverted`,
            trigger,
          });
          continue;
        }

        const usdcOut = Number(ethers.formatUnits(leg1.amountOut, USDC_DECIMALS));
        const wethOut = Number(ethers.formatUnits(leg2.amountOut, WETH_DECIMALS));
        const {
          sellPriceUsdc,
          buyPriceUsdc,
          grossWeth,
          grossUsdc,
          uniTradingFeesUsdc,
          spreadBeforeUniFeesUsdc,
          priceImpactPctLeg1,
          priceImpactPctLeg2,
          buffersTotalWeth,
          totalEstimatedCostsUsdc,
          netWeth,
          netUsdc,
          netProfitPct,
          allCostsKnown,
        } = computeRouteProfitability({
          sizeWeth,
          usdcOut,
          wethOut,
          sellFeeRaw,
          buyFeeRaw,
          spotLeg1: spotByPoolIdx.get(sellIdx) ?? null,
          spotLeg2: spotByPoolIdx.get(buyIdx) ?? null,
          refEthPriceUsdc,
          routeGasCostWeth,
          flashLoanFeeWeth,
          slippageBufferWeth,
        });

        const gasSource: QuoteRow['gasSource'] = resolvedGasSource;

        if (netWeth !== null && (bestNetWeth === null || netWeth > bestNetWeth)) {
          bestNetWeth = netWeth;
          bestNetUsdc = netUsdc;
          optimalSizeWeth = sizeWeth;
        }

        const maxTicks = Math.max(leg1.ticksCrossed ?? 0, leg2.ticksCrossed ?? 0);
        let confidence: ConfidenceLevel = 'High';
        let confidenceNote = isCrossDex
          ? 'Cross-DEX verified pools · live quoters & on-chain fees'
          : 'Verified pools · live QuoterV2 & on-chain fees';

        if (!allCostsKnown || isStale || !blockConsistent) {
          confidence = 'Low';
          confidenceNote = !blockConsistent
            ? `Block drift ${legBlockDiff} L2 blocks between Leg 1 & Leg 2`
            : isStale
              ? `Quote age ${(quoteAgeMs / 1000).toFixed(1)}s exceeds freshness window`
              : 'One or more cost inputs returned UNKNOWN';
        } else if (quoteAgeMs > FRESH_QUOTE_THRESHOLD_MS || maxTicks >= 3) {
          confidence = 'Medium';
          confidenceNote =
            maxTicks >= 3
              ? `Higher price impact (${maxTicks} ticks crossed)`
              : `Quote age ${(quoteAgeMs / 1000).toFixed(1)}s`;
        } else if (legBlockDiff !== null && legBlockDiff > 4) {
          confidence = 'Medium';
          confidenceNote = `Leg 1/2 spanned ${legBlockDiff} L2 blocks (~${(legBlockDiff * 0.25).toFixed(1)}s)`;
        } else if (flashLoanFeeSource === 'override') {
          confidence = 'Medium';
          confidenceNote = 'Using manual flash-loan fee override';
        }

        const threshold = settings.minNetProfitWeth + settings.uncertaintyBufferWeth;
        const repayRequiredWeth = sizeWeth + (flashLoanFeeWeth ?? 0);
        let status: OpportunityStatus = 'NOT PROFITABLE';
        let reason: string | undefined;

        if (isStale) {
          status = 'INSUFFICIENT DATA';
          reason = `Stale quote (${(quoteAgeMs / 1000).toFixed(1)}s old)`;
        } else if (!blockConsistent) {
          status = 'INSUFFICIENT DATA';
          reason = `Inconsistent L2 block snapshot (drift: ${legBlockDiff} blocks)`;
        } else if (!allCostsKnown || netWeth === null || netUsdc === null) {
          status = 'INSUFFICIENT DATA';
          const missing: string[] = [];
          if (routeGasCostWeth === null) missing.push('gas price');
          if (flashLoanFeeWeth === null) missing.push('Balancer flash-loan fee');
          if (refEthPriceUsdc === null) missing.push('reference ETH/USDC price');
          reason = `UNKNOWN cost input: ${missing.join(', ')}`;
        } else if (wethOut < repayRequiredWeth) {
          status = 'NOT PROFITABLE';
          reason = `Flash-loan repayment shortfall (${wethOut.toFixed(6)} < ${repayRequiredWeth.toFixed(6)} WETH)`;
        } else if (netWeth > threshold && netWeth > 0 && netUsdc > 0) {
          status = 'PROFITABLE (ESTIMATED)';
          hadOpportunity = true;
        } else if (netWeth <= 0 || netUsdc <= 0) {
          status = 'NOT PROFITABLE';
          reason = `Negative net after costs (${netWeth.toFixed(6)} WETH)`;
        }

        rows.push({
          id: rowId,
          timestamp: now,
          blockNumber: l2BlockNumber,
          blockTimestamp,
          l1BlockNumber,
          blockConsistent,
          sizeWeth,
          tierA: sellFeeRaw,
          tierB: buyFeeRaw,
          buyPoolFee: buyFeeRaw,
          sellPoolFee: sellFeeRaw,
          sellDex: sellPool.dex,
          buyDex: buyPool.dex,
          sellPoolLabel: sellPool.poolLabel,
          buyPoolLabel: buyPool.poolLabel,
          sellPoolAddress: sellPool.poolAddress,
          buyPoolAddress: buyPool.poolAddress,
          isCrossDex,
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
          gasCostWeth: routeGasCostWeth,
          gasCostUsdc: routeGasCostUsdc,
          slippageBufferWeth,
          slippageBufferUsdc,
          buffersTotalWeth,
          totalEstimatedCostsUsdc,
          netWeth,
          netUsdc,
          netProfitPct,
          ticksCrossedLeg1: leg1.ticksCrossed,
          ticksCrossedLeg2: leg2.ticksCrossed,
          quoterGasLeg1: leg1.gasEstimate,
          quoterGasLeg2: leg2.gasEstimate,
          gasUnitsUsed: routeGasUnitsUsed,
          gasSource,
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
    blockNumber: l2BlockNumber,
    l1BlockNumber,
    blockConsistency,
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
    discoveredPools: refreshedDiscoveredPools,
    rows,
    trigger,
  };
}

/**
 * Re-quotes a specific cross-DEX (or same-DEX) pool pair immediately via on-chain quoters
 * before confirming any auto paper trade.
 */
export async function requoteMultiDexRoute(params: {
  provider: ethers.Provider;
  settings: ArbSettings;
  sizeWeth: number;
  sellPool: VerifiedDexPool;
  buyPool: VerifiedDexPool;
  lastMeasuredGasByRoute?: Record<string, RouteGasMeasurementEntry>;
}): Promise<{
  blockNumber: number;
  netWeth: number | null;
  gasCostWeth: number;
  requoteLatencyMs: number;
  error?: string;
}> {
  const { provider, settings, sizeWeth, sellPool, buyPool, lastMeasuredGasByRoute = {} } = params;
  const start = performance.now();
  const mc = getMulticallContract(provider);
  const sizeWei = ethers.parseUnits(sizeWeth.toString(), WETH_DECIMALS);

  const q1 = buildQuoteCallData(sellPool, ADDRESSES.WETH, ADDRESSES.USDC, sizeWei);
  if (!q1) {
    return {
      blockNumber: 0,
      netWeth: null,
      gasCostWeth: 0,
      requoteLatencyMs: Math.round(performance.now() - start),
      error: `Missing quoter for sell pool (${sellPool.poolLabel})`,
    };
  }

  const [collectorAddr, feeData] = await Promise.all([
    ensureBalancerCollector(provider),
    provider.getFeeData().catch(() => null),
  ]);

  const b1: MulticallResult[] = await mc.aggregate3.staticCall([
    { target: ARBSYS_ADDRESS, allowFailure: true, callData: arbSysIface.encodeFunctionData('arbBlockNumber', []) },
    { target: ADDRESSES.MULTICALL3, allowFailure: true, callData: multicallIface.encodeFunctionData('getBasefee', []) },
    { target: q1.target, allowFailure: true, callData: q1.callData },
    ...(collectorAddr
      ? [{ target: collectorAddr, allowFailure: true, callData: balancerFeesIface.encodeFunctionData('getFlashLoanFeePercentage', []) }]
      : []),
  ]);

  const blockNumber =
    b1[0]?.success && b1[0].returnData !== '0x'
      ? Number(arbSysIface.decodeFunctionResult('arbBlockNumber', b1[0].returnData)[0] as bigint)
      : 0;
  const baseFeeWei =
    b1[1]?.success && b1[1].returnData !== '0x'
      ? (multicallIface.decodeFunctionResult('getBasefee', b1[1].returnData)[0] as bigint)
      : null;

  let onChainFlashFeePct: number | null = null;
  if (collectorAddr && b1[3]?.success && b1[3].returnData !== '0x') {
    try {
      const feeRaw = balancerFeesIface.decodeFunctionResult('getFlashLoanFeePercentage', b1[3].returnData)[0] as bigint;
      const pct = Number(ethers.formatUnits(feeRaw, 16));
      if (Number.isFinite(pct) && pct >= 0) onChainFlashFeePct = pct;
    } catch {
      onChainFlashFeePct = null;
    }
  }
  const effectiveFlashFeePct =
    settings.flashLoanFeePct > 0 ? settings.flashLoanFeePct : onChainFlashFeePct;

  const gasPriceWei = feeData?.gasPrice ?? feeData?.maxFeePerGas ?? baseFeeWei ?? 0n;
  const configuredGasUnits = Math.max(0, Math.round(settings.gasUnits));
  let gasCostWeth = Number(
    ethers.formatUnits(gasPriceWei * BigInt(configuredGasUnits), WETH_DECIMALS)
  );

  const leg1 = decodeQuoteResult(q1.mode, b1[2]);
  if (!leg1) {
    return {
      blockNumber,
      netWeth: null,
      gasCostWeth,
      requoteLatencyMs: Math.round(performance.now() - start),
      error: `Leg 1 re-quote (${sellPool.poolLabel}) reverted`,
    };
  }

  const q2 = buildQuoteCallData(buyPool, ADDRESSES.USDC, ADDRESSES.WETH, leg1.amountOut);
  if (!q2) {
    return {
      blockNumber,
      netWeth: null,
      gasCostWeth,
      requoteLatencyMs: Math.round(performance.now() - start),
      error: `Missing quoter for buy pool (${buyPool.poolLabel})`,
    };
  }

  const b2: MulticallResult[] = await mc.aggregate3.staticCall([
    { target: ARBSYS_ADDRESS, allowFailure: true, callData: arbSysIface.encodeFunctionData('arbBlockNumber', []) },
    { target: q2.target, allowFailure: true, callData: q2.callData },
  ]);
  const l2Block2 =
    b2[0]?.success && b2[0].returnData !== '0x'
      ? Number(arbSysIface.decodeFunctionResult('arbBlockNumber', b2[0].returnData)[0] as bigint)
      : blockNumber;
  if (Math.abs(l2Block2 - blockNumber) > MAX_LEG_BLOCK_DRIFT) {
    return {
      blockNumber: l2Block2,
      netWeth: null,
      gasCostWeth,
      requoteLatencyMs: Math.round(performance.now() - start),
      error: `Block drift (${Math.abs(l2Block2 - blockNumber)} blocks) during re-quote`,
    };
  }

  const leg2 = decodeQuoteResult(q2.mode, b2[1]);
  if (!leg2) {
    return {
      blockNumber: l2Block2,
      netWeth: null,
      gasCostWeth,
      requoteLatencyMs: Math.round(performance.now() - start),
      error: `Leg 2 re-quote (${buyPool.poolLabel}) reverted`,
    };
  }

  const wethOut = Number(ethers.formatUnits(leg2.amountOut, WETH_DECIMALS));
  const { routeGasCostWeth } = resolveRouteGasEstimate({
    configuredGasUnits,
    sizeWeth,
    sellPoolLabel: sellPool.poolLabel,
    buyPoolLabel: buyPool.poolLabel,
    leg1GasEstimate: leg1.gasEstimate,
    leg2GasEstimate: leg2.gasEstimate,
    lastMeasuredGasByRoute,
    gasPriceWei: gasPriceWei > 0n ? gasPriceWei : null,
    nowMs: Date.now(),
  });
  gasCostWeth = routeGasCostWeth ?? 0;
  const grossWeth = wethOut - sizeWeth;
  const flashLoanFeeWeth =
    effectiveFlashFeePct !== null ? sizeWeth * (effectiveFlashFeePct / 100) : null;
  const slippageBufferWeth = sizeWeth * (Math.max(0, settings.slippageBufferPct) / 100);
  const netWeth =
    routeGasCostWeth !== null && flashLoanFeeWeth !== null
      ? grossWeth - flashLoanFeeWeth - routeGasCostWeth - slippageBufferWeth
      : null;

  return {
    blockNumber: l2Block2,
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
