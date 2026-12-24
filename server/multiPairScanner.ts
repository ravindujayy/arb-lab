import { ethers } from 'ethers';
import {
  ADDRESSES,
  ALGEBRA_FACTORY_ABI,
  ALGEBRA_QUOTER_ABI,
  ARBITRUM_CHAIN_ID,
  ARBSYS_ABI,
  ARBSYS_ADDRESS,
  BALANCER_FEES_COLLECTOR_ABI,
  BALANCER_VAULT_ABI,
  DEX_REGISTRY,
  ERC20_BALANCE_ABI,
  MULTICALL3_ABI,
  QUOTER_V2_ABI,
  UNISWAP_V3_FACTORY_ABI,
  WETH_DECIMALS,
} from '../src/constants.ts';

export interface MultiPairQuoteRow {
  pair: string;
  quoteSymbol: string;
  quoteAddress: string;
  sizeWeth: number;
  sellPoolLabel: string;
  buyPoolLabel: string;
  sellFeePct: number;
  buyFeePct: number;
  roundTripFeePct: number;
  sellLiquidityWeth: number;
  buyLiquidityWeth: number;
  grossWeth: number;
  grossPct: number;
  grossUsd: number | null;
  gasCostUsd: number | null;
  flashFeeUsd: number | null;
  netBeforeBufferUsd: number | null;
  netAfterBufferUsd: number | null;
  shadowEligible: boolean;
  blockNumber: number;
  status: 'PROFITABLE (ESTIMATED)' | 'NOT PROFITABLE';
}

export interface MultiPairPairSummary {
  pair: string;
  quoteSymbol: string;
  quoteAddress: string;
  liquidPoolsCount: number;
  routesEvaluated: number;
  bestRoute: MultiPairQuoteRow | null;
  shadowEligible: boolean;
}

export interface MultiPairScanResponse {
  ok: boolean;
  checkedAt: number;
  blockNumber: number;
  scanLatencyMs: number;
  gasPriceGwei: number | null;
  balancerFeePct: number | null;
  refEthPriceUsdc: number | null;
  rpcSource: 'server-secret' | 'public-default';
  slippageBufferPct: number;
  pairs: MultiPairPairSummary[];
  topRoutes: MultiPairQuoteRow[];
  error?: string;
}

interface PairDef {
  pair: string;
  quoteSymbol: string;
  quoteAddress: string;
  shadowEligible: boolean;
}

const TARGET_PAIRS: PairDef[] = [
  { pair: 'WETH/wstETH', quoteSymbol: 'wstETH', quoteAddress: '0x5979D7b546E38E414F7E9822514be443A4800529', shadowEligible: false },
  { pair: 'WETH/WBTC', quoteSymbol: 'WBTC', quoteAddress: '0x2f2a2543B76A4166549F7aaB2e75Bef0aefC5B0f', shadowEligible: false },
  { pair: 'WETH/USDT', quoteSymbol: 'USDT', quoteAddress: '0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9', shadowEligible: false },
  { pair: 'WETH/USDC', quoteSymbol: 'USDC', quoteAddress: ADDRESSES.USDC, shadowEligible: true },
];

const V3_DEXS = [
  { name: 'UniV3', factory: DEX_REGISTRY.UNISWAP_V3.factory, quoter: DEX_REGISTRY.UNISWAP_V3.quoter, fees: [100, 500, 3000] },
  { name: 'PancakeV3', factory: DEX_REGISTRY.PANCAKESWAP_V3.factory, quoter: DEX_REGISTRY.PANCAKESWAP_V3.quoter, fees: [100, 500, 2500] },
  { name: 'SushiV3', factory: DEX_REGISTRY.SUSHISWAP_V3.factory, quoter: DEX_REGISTRY.SUSHISWAP_V3.quoter, fees: [100, 500, 3000] },
];

const SCAN_SIZES_WETH = [0.05, 0.1, 0.25, 0.5];
const MIN_LIQ_WETH = 5;
const GAS_UNITS_ESTIMATE = 600_000;
const CACHE_TTL_MS = 4_000;
const DISCOVERY_TTL_MS = 120_000;
const SLIPPAGE_BUFFER_PCT = 0.05;

const mcIface = new ethers.Interface(MULTICALL3_ABI);
const arbSysIface = new ethers.Interface(ARBSYS_ABI);
const fIface = new ethers.Interface(UNISWAP_V3_FACTORY_ABI);
const afIface = new ethers.Interface(ALGEBRA_FACTORY_ABI);
const qIface = new ethers.Interface(QUOTER_V2_ABI);
const aqIface = new ethers.Interface(ALGEBRA_QUOTER_ABI);
const eIface = new ethers.Interface(ERC20_BALANCE_ABI);
const balFeesIface = new ethers.Interface(BALANCER_FEES_COLLECTOR_ABI);

interface DiscoveredMultiPool {
  pair: PairDef;
  label: string;
  mode: 'v3' | 'alg';
  quoter: string;
  fee: number;
  addr: string;
  wethBal: number;
}

interface McCall {
  target: string;
  allowFailure: boolean;
  callData: string;
}

interface McResult {
  success: boolean;
  returnData: string;
}

async function aggregateChunked(
  mc: ethers.Contract,
  calls: McCall[],
  chunkSize = 18
): Promise<McResult[]> {
  if (calls.length === 0) return [];
  const results: McResult[] = [];
  for (let i = 0; i < calls.length; i += chunkSize) {
    const slice = calls.slice(i, i + chunkSize);
    try {
      const out = (await mc.aggregate3.staticCall(slice)) as McResult[];
      for (const r of out) results.push(r);
    } catch {
      // Public RPC eth_call gas caps can reject multi-quoter chunks; retry with smaller slices (size 4)
      for (let j = 0; j < slice.length; j += 4) {
        const sub = slice.slice(j, j + 4);
        try {
          const out = (await mc.aggregate3.staticCall(sub)) as McResult[];
          for (const r of out) results.push(r);
        } catch {
          for (let k = 0; k < sub.length; k++) {
            results.push({ success: false, returnData: '0x' });
          }
        }
      }
    }
  }
  return results;
}

let cachedPools: DiscoveredMultiPool[] = [];
let cachedPoolsAt = 0;
let cachedCollector: string | null = null;
let lastScanCache: MultiPairScanResponse | null = null;
let lastScanUrl: string | null = null;
let activeProvider: ethers.JsonRpcProvider | null = null;
let activeProviderUrl: string | null = null;

function getProvider(rpcUrl: string): ethers.JsonRpcProvider {
  if (!activeProvider || activeProviderUrl !== rpcUrl) {
    if (activeProvider) {
      try {
        activeProvider.destroy();
      } catch {
        // ignore
      }
    }
    const net = ethers.Network.from({ name: 'arbitrum-one', chainId: ARBITRUM_CHAIN_ID });
    const req = new ethers.FetchRequest(rpcUrl);
    req.timeout = 12_000;
    req.setHeader('Content-Type', 'application/json');
    activeProvider = new ethers.JsonRpcProvider(req, net, { staticNetwork: true, batchMaxCount: 1 });
    activeProviderUrl = rpcUrl;
    cachedPools = [];
    cachedPoolsAt = 0;
  }
  return activeProvider;
}

async function discoverPools(provider: ethers.JsonRpcProvider): Promise<DiscoveredMultiPool[]> {
  if (cachedPools.length > 0 && Date.now() - cachedPoolsAt < DISCOVERY_TTL_MS) {
    return cachedPools;
  }
  const mc = new ethers.Contract(ADDRESSES.MULTICALL3, MULTICALL3_ABI, provider);
  const specs: Array<{
    pair: PairDef;
    label: string;
    mode: 'v3' | 'alg';
    quoter: string;
    fee: number;
    target: string;
    callData: string;
  }> = [];

  for (const pair of TARGET_PAIRS) {
    for (const d of V3_DEXS) {
      for (const fee of d.fees) {
        specs.push({
          pair,
          label: `${d.name} ${fee}`,
          mode: 'v3',
          quoter: d.quoter,
          fee,
          target: d.factory,
          callData: fIface.encodeFunctionData('getPool', [ADDRESSES.WETH, pair.quoteAddress, fee]),
        });
      }
    }
    specs.push({
      pair,
      label: 'Camelot V3',
      mode: 'alg',
      quoter: DEX_REGISTRY.CAMELOT_V3.quoter,
      fee: 0,
      target: DEX_REGISTRY.CAMELOT_V3.factory,
      callData: afIface.encodeFunctionData('poolByPair', [ADDRESSES.WETH, pair.quoteAddress]),
    });
  }

  const r1: McResult[] = await aggregateChunked(
    mc,
    specs.map((s) => ({ target: s.target, allowFailure: true, callData: s.callData })),
    25
  );

  const deployed: Array<Omit<DiscoveredMultiPool, 'wethBal'>> = [];
  specs.forEach((s, i) => {
    const item = r1[i];
    if (!item?.success || !item.returnData || item.returnData === '0x') return;
    try {
      const addr =
        s.mode === 'v3'
          ? (fIface.decodeFunctionResult('getPool', item.returnData)[0] as string)
          : (afIface.decodeFunctionResult('poolByPair', item.returnData)[0] as string);
      if (addr && ethers.isAddress(addr) && addr !== ethers.ZeroAddress) {
        deployed.push({ pair: s.pair, label: s.label, mode: s.mode, quoter: s.quoter, fee: s.fee, addr });
      }
    } catch {
      // ignore undeployed
    }
  });

  const balRes: McResult[] =
    deployed.length > 0
      ? await mc.aggregate3.staticCall(
          deployed.map((p) => ({
            target: ADDRESSES.WETH,
            allowFailure: true,
            callData: eIface.encodeFunctionData('balanceOf', [p.addr]),
          }))
        )
      : [];

  const liquid: DiscoveredMultiPool[] = [];
  deployed.forEach((p, i) => {
    const b = balRes[i];
    if (!b?.success || !b.returnData || b.returnData === '0x') return;
    try {
      const wethBal = Number(
        ethers.formatEther(eIface.decodeFunctionResult('balanceOf', b.returnData)[0] as bigint)
      );
      if (wethBal >= MIN_LIQ_WETH) {
        liquid.push({ ...p, wethBal });
      }
    } catch {
      // ignore
    }
  });

  cachedPools = liquid;
  cachedPoolsAt = Date.now();
  return liquid;
}

export async function runMultiPairScan(params: {
  rpcUrl: string;
  rpcSource: 'server-secret' | 'public-default';
  force?: boolean;
  refEthPriceUsdcFallback?: number | null;
}): Promise<MultiPairScanResponse> {
  const { rpcUrl, rpcSource, force = false, refEthPriceUsdcFallback = null } = params;
  if (!force && lastScanCache && lastScanUrl === rpcUrl && Date.now() - lastScanCache.checkedAt < CACHE_TTL_MS) {
    return lastScanCache;
  }

  const start = performance.now();
  const provider = getProvider(rpcUrl);
  const mc = new ethers.Contract(ADDRESSES.MULTICALL3, MULTICALL3_ABI, provider);

  try {
    if (!cachedCollector) {
      try {
        const vault = new ethers.Contract(ADDRESSES.BALANCER_VAULT, BALANCER_VAULT_ABI, provider);
        const col = (await vault.getProtocolFeesCollector()) as string;
        if (col && ethers.isAddress(col) && col !== ethers.ZeroAddress) cachedCollector = col;
      } catch {
        // leave null
      }
    }

    const [pools, feeData] = await Promise.all([
      discoverPools(provider),
      provider.getFeeData().catch(() => null),
    ]);

    const leg1Specs: Array<{
      pool: DiscoveredMultiPool;
      sizeWeth: number;
      sizeWei: bigint;
      target: string;
      callData: string;
    }> = [];
    for (const sz of SCAN_SIZES_WETH) {
      const sizeWei = ethers.parseUnits(sz.toString(), WETH_DECIMALS);
      for (const p of pools) {
        leg1Specs.push({
          pool: p,
          sizeWeth: sz,
          sizeWei,
          target: p.quoter,
          callData:
            p.mode === 'v3'
              ? qIface.encodeFunctionData('quoteExactInputSingle', [
                  { tokenIn: ADDRESSES.WETH, tokenOut: p.pair.quoteAddress, amountIn: sizeWei, fee: p.fee, sqrtPriceLimitX96: 0n },
                ])
              : aqIface.encodeFunctionData('quoteExactInputSingle', [ADDRESSES.WETH, p.pair.quoteAddress, sizeWei, 0n]),
        });
      }
    }

    const hasCol = Boolean(cachedCollector);
    const leg1Offset = hasCol ? 3 : 2;
    const batch1Meta: McResult[] = await mc.aggregate3.staticCall([
      { target: ARBSYS_ADDRESS, allowFailure: true, callData: arbSysIface.encodeFunctionData('arbBlockNumber', []) },
      { target: ADDRESSES.MULTICALL3, allowFailure: true, callData: mcIface.encodeFunctionData('getBasefee', []) },
      ...(hasCol && cachedCollector
        ? [{ target: cachedCollector, allowFailure: true, callData: balFeesIface.encodeFunctionData('getFlashLoanFeePercentage', []) }]
        : []),
    ]);
    const leg1Res = await aggregateChunked(
      mc,
      leg1Specs.map((s) => ({ target: s.target, allowFailure: true, callData: s.callData })),
      18
    );
    const batch1: McResult[] = [...batch1Meta, ...leg1Res];

    const blockNumber =
      batch1[0]?.success && batch1[0].returnData !== '0x'
        ? Number(arbSysIface.decodeFunctionResult('arbBlockNumber', batch1[0].returnData)[0] as bigint)
        : 0;
    const baseFeeWei =
      batch1[1]?.success && batch1[1].returnData !== '0x'
        ? (mcIface.decodeFunctionResult('getBasefee', batch1[1].returnData)[0] as bigint)
        : null;
    let balancerFeePct: number | null = null;
    if (hasCol && batch1[2]?.success && batch1[2].returnData !== '0x') {
      try {
        const raw = balFeesIface.decodeFunctionResult('getFlashLoanFeePercentage', batch1[2].returnData)[0] as bigint;
        const pct = Number(ethers.formatUnits(raw, 16));
        if (Number.isFinite(pct) && pct >= 0) balancerFeePct = pct;
      } catch {
        balancerFeePct = null;
      }
    }

    const gasPriceWei = feeData?.gasPrice ?? feeData?.maxFeePerGas ?? baseFeeWei ?? null;
    const gasPriceGwei =
      gasPriceWei !== null && gasPriceWei > 0n ? Number(ethers.formatUnits(gasPriceWei, 'gwei')) : null;
    const gasCostWeth =
      gasPriceWei !== null && gasPriceWei > 0n
        ? Number(ethers.formatUnits(gasPriceWei * BigInt(GAS_UNITS_ESTIMATE), WETH_DECIMALS))
        : null;

    const leg1ByKey = new Map<string, { out: bigint; feeRaw: number }>();
    let refEthPriceUsdc: number | null = refEthPriceUsdcFallback;

    leg1Specs.forEach((s, i) => {
      const r = batch1[leg1Offset + i];
      if (!r?.success || !r.returnData || r.returnData === '0x') return;
      try {
        const dec =
          s.pool.mode === 'v3'
            ? qIface.decodeFunctionResult('quoteExactInputSingle', r.returnData)
            : aqIface.decodeFunctionResult('quoteExactInputSingle', r.returnData);
        const out = dec[0] as bigint;
        if (out <= 0n) return;
        const feeRaw = s.pool.mode === 'alg' ? Number(dec[1] as bigint) : s.pool.fee;
        leg1ByKey.set(`${s.sizeWeth}:${s.pool.addr}`, { out, feeRaw });

        if (s.pool.pair.pair === 'WETH/USDC' && s.pool.label === 'UniV3 500' && s.sizeWeth === 0.1) {
          refEthPriceUsdc = Number(ethers.formatUnits(out, 6)) / 0.1;
        }
      } catch {
        // ignore failed quote
      }
    });

    // Build Leg 2 cross-DEX/cross-fee requests grouped by pair and size
    const leg2Specs: Array<{
      pair: PairDef;
      sizeWeth: number;
      sizeWei: bigint;
      sell: DiscoveredMultiPool;
      buy: DiscoveredMultiPool;
      sellFeeRaw: number;
      target: string;
      callData: string;
    }> = [];

    const poolsByPair = new Map<string, DiscoveredMultiPool[]>();
    for (const p of pools) {
      const list = poolsByPair.get(p.pair.pair) ?? [];
      list.push(p);
      poolsByPair.set(p.pair.pair, list);
    }

    for (const sz of SCAN_SIZES_WETH) {
      const sizeWei = ethers.parseUnits(sz.toString(), WETH_DECIMALS);
      for (const pair of TARGET_PAIRS) {
        const pList = poolsByPair.get(pair.pair) ?? [];
        for (const sell of pList) {
          const l1 = leg1ByKey.get(`${sz}:${sell.addr}`);
          if (!l1) continue;
          for (const buy of pList) {
            if (sell.addr === buy.addr) continue;
            leg2Specs.push({
              pair,
              sizeWeth: sz,
              sizeWei,
              sell,
              buy,
              sellFeeRaw: l1.feeRaw,
              target: buy.quoter,
              callData:
                buy.mode === 'v3'
                  ? qIface.encodeFunctionData('quoteExactInputSingle', [
                      { tokenIn: pair.quoteAddress, tokenOut: ADDRESSES.WETH, amountIn: l1.out, fee: buy.fee, sqrtPriceLimitX96: 0n },
                    ])
                  : aqIface.encodeFunctionData('quoteExactInputSingle', [pair.quoteAddress, ADDRESSES.WETH, l1.out, 0n]),
            });
          }
        }
      }
    }

    const batch2: McResult[] = await aggregateChunked(
      mc,
      leg2Specs.map((s) => ({ target: s.target, allowFailure: true, callData: s.callData })),
      18
    );

    const allRows: MultiPairQuoteRow[] = [];
    leg2Specs.forEach((s, i) => {
      const r = batch2[i];
      if (!r?.success || !r.returnData || r.returnData === '0x') return;
      try {
        const dec =
          s.buy.mode === 'v3'
            ? qIface.decodeFunctionResult('quoteExactInputSingle', r.returnData)
            : aqIface.decodeFunctionResult('quoteExactInputSingle', r.returnData);
        const wethOut = dec[0] as bigint;
        if (wethOut <= 0n) return;
        const buyFeeRaw = s.buy.mode === 'alg' ? Number(dec[1] as bigint) : s.buy.fee;
        const grossWeth = Number(ethers.formatEther(wethOut - s.sizeWei));
        const grossPct = (grossWeth / s.sizeWeth) * 100;
        const sellFeePct = s.sellFeeRaw / 10_000;
        const buyFeePct = buyFeeRaw / 10_000;
        const flashWeth = balancerFeePct !== null ? s.sizeWeth * (balancerFeePct / 100) : null;
        const slipWeth = s.sizeWeth * (SLIPPAGE_BUFFER_PCT / 100);
        const grossUsd = refEthPriceUsdc !== null ? grossWeth * refEthPriceUsdc : null;
        const gasCostUsd = gasCostWeth !== null && refEthPriceUsdc !== null ? gasCostWeth * refEthPriceUsdc : null;
        const flashFeeUsd = flashWeth !== null && refEthPriceUsdc !== null ? flashWeth * refEthPriceUsdc : null;
        const netBeforeBufferUsd =
          grossWeth !== null && gasCostWeth !== null && flashWeth !== null && refEthPriceUsdc !== null
            ? (grossWeth - gasCostWeth - flashWeth) * refEthPriceUsdc
            : null;
        const netAfterBufferUsd =
          netBeforeBufferUsd !== null && refEthPriceUsdc !== null
            ? netBeforeBufferUsd - slipWeth * refEthPriceUsdc
            : null;

        allRows.push({
          pair: s.pair.pair,
          quoteSymbol: s.pair.quoteSymbol,
          quoteAddress: s.pair.quoteAddress,
          sizeWeth: s.sizeWeth,
          sellPoolLabel: s.sell.label,
          buyPoolLabel: s.buy.label,
          sellFeePct,
          buyFeePct,
          roundTripFeePct: sellFeePct + buyFeePct,
          sellLiquidityWeth: s.sell.wethBal,
          buyLiquidityWeth: s.buy.wethBal,
          grossWeth,
          grossPct,
          grossUsd,
          gasCostUsd,
          flashFeeUsd,
          netBeforeBufferUsd,
          netAfterBufferUsd,
          shadowEligible: s.pair.shadowEligible,
          blockNumber,
          status:
            netAfterBufferUsd !== null && netAfterBufferUsd > 0
              ? 'PROFITABLE (ESTIMATED)'
              : 'NOT PROFITABLE',
        });
      } catch {
        // ignore decode errors
      }
    });

    const pairs: MultiPairPairSummary[] = TARGET_PAIRS.map((p) => {
      const pRows = allRows.filter((r) => r.pair === p.pair);
      pRows.sort((a, b) => (b.netBeforeBufferUsd ?? -Infinity) - (a.netBeforeBufferUsd ?? -Infinity));
      return {
        pair: p.pair,
        quoteSymbol: p.quoteSymbol,
        quoteAddress: p.quoteAddress,
        liquidPoolsCount: (poolsByPair.get(p.pair) ?? []).length,
        routesEvaluated: pRows.length,
        bestRoute: pRows[0] ?? null,
        shadowEligible: p.shadowEligible,
      };
    });

    const sortedAll = [...allRows].sort(
      (a, b) => (b.netBeforeBufferUsd ?? -Infinity) - (a.netBeforeBufferUsd ?? -Infinity)
    );

    const response: MultiPairScanResponse = {
      ok: true,
      checkedAt: Date.now(),
      blockNumber,
      scanLatencyMs: Math.max(1, Math.round(performance.now() - start)),
      gasPriceGwei,
      balancerFeePct,
      refEthPriceUsdc,
      rpcSource,
      slippageBufferPct: SLIPPAGE_BUFFER_PCT,
      pairs,
      topRoutes: sortedAll.slice(0, 12),
    };
    lastScanCache = response;
    lastScanUrl = rpcUrl;
    return response;
  } catch (err) {
    return {
      ok: false,
      checkedAt: Date.now(),
      blockNumber: 0,
      scanLatencyMs: Math.max(1, Math.round(performance.now() - start)),
      gasPriceGwei: null,
      balancerFeePct: null,
      refEthPriceUsdc: refEthPriceUsdcFallback,
      rpcSource,
      slippageBufferPct: SLIPPAGE_BUFFER_PCT,
      pairs: [],
      topRoutes: [],
      error: err instanceof Error ? err.message.slice(0, 180) : 'Multi-pair scan failed',
    };
  }
}
