import type {
  QuoteRow,
  ShadowAutoDiagnostics,
  ShadowConfig,
  ShadowRouteRejectionDetail,
  VerifiedDexPool,
} from '../src/types.ts';
import { STALE_QUOTE_THRESHOLD_MS } from '../src/services/multiDexScanner.ts';
import { isRouterSupportedForPool } from './shadowSimulator.ts';

export function makeShadowRouteId(row: QuoteRow): string {
  return `${row.sizeWeth}:${row.sellPoolLabel ?? row.tierA}->${row.buyPoolLabel ?? row.tierB}`;
}

export function makeShadowDedupKey(row: QuoteRow): string {
  return `${row.blockNumber}:${makeShadowRouteId(row)}`;
}

export interface ShadowEligibilityInput {
  rows: QuoteRow[];
  discoveredPools: VerifiedDexPool[];
  shadowConfig: ShadowConfig;
  scannerThresholdWeth: number;
  minNetProfitUsdc: number;
  nowMs: number;
  activeShadowCount: number;
  lastShadowRunAt: number;
  rpcRequestsLastMinute: number;
  recentAutoSimCount: number;
  simulatedShadowKeys: ReadonlySet<string> | readonly string[];
  shadowRouteCooldowns: Record<string, number>;
}

export interface ShadowEligibilityDecision {
  selected: QuoteRow | null;
  dedupKey: string | null;
  routeId: string | null;
  skipCode: ShadowAutoDiagnostics['skipCode'];
  skipReason: string | null;
  suppressedDuplicatesDelta: number;
  suppressedCooldownsDelta: number;
  suppressedRateLimitsDelta: number;
  diagnostics: ShadowAutoDiagnostics;
}

function formatRejectBreakdown(rejects: ShadowAutoDiagnostics['rejections']): string {
  const parts: string[] = [];
  if (rejects.notProfitable > 0) parts.push(`not-profitable: ${rejects.notProfitable}`);
  if (rejects.belowThreshold > 0) parts.push(`below-threshold: ${rejects.belowThreshold}`);
  if (rejects.insufficientData > 0) parts.push(`insufficient-data: ${rejects.insufficientData}`);
  if (rejects.blockInconsistent > 0) parts.push(`block-drift: ${rejects.blockInconsistent}`);
  if (rejects.stale > 0) parts.push(`stale: ${rejects.stale}`);
  if (rejects.unsupportedRouter > 0) parts.push(`unsupported-router: ${rejects.unsupportedRouter}`);
  if (rejects.exceedsMaxLoan > 0) parts.push(`exceeds-max-loan: ${rejects.exceedsMaxLoan}`);
  if (rejects.duplicate > 0) parts.push(`duplicate: ${rejects.duplicate}`);
  if (rejects.cooldown > 0) parts.push(`cooldown: ${rejects.cooldown}`);
  return parts.length > 0 ? ` [${parts.join(', ')}]` : '';
}

function fmtSignedUsd(val: number | null): string {
  if (val === null || !Number.isFinite(val)) return 'N/A';
  return `${val >= 0 ? '+' : '-'}$${Math.abs(val).toFixed(4)}`;
}

function buildEmptyRejections(): ShadowAutoDiagnostics['rejections'] {
  return {
    insufficientData: 0,
    blockInconsistent: 0,
    stale: 0,
    unsupportedRouter: 0,
    notProfitable: 0,
    belowThreshold: 0,
    exceedsMaxLoan: 0,
    duplicate: 0,
    cooldown: 0,
  };
}

function findPoolByAddress(
  poolsByAddr: Map<string, VerifiedDexPool>,
  address: string | undefined
): VerifiedDexPool | undefined {
  if (!address) return undefined;
  return poolsByAddr.get(address.toLowerCase());
}

/**
 * Pure, side-effect-free Auto Shadow eligibility evaluator.
 * - Never fabricates opportunities or lowers profitability thresholds.
 * - Evaluates ALL sorted profitable candidates so a blocked #1 route never
 *   starves an eligible #2 profitable route.
 * - Emits exact rejection counts and plain-English diagnostics for every skip.
 */
export function evaluateShadowAutoEligibility(
  input: ShadowEligibilityInput
): ShadowEligibilityDecision {
  const {
    rows,
    discoveredPools,
    shadowConfig: cfg,
    nowMs,
    activeShadowCount,
    lastShadowRunAt,
    rpcRequestsLastMinute,
    recentAutoSimCount,
    simulatedShadowKeys,
    shadowRouteCooldowns,
  } = input;

  const scannerThresholdWeth = Math.max(
    0,
    Number.isFinite(input.scannerThresholdWeth) ? input.scannerThresholdWeth : 0
  );
  const minNetProfitUsdc = Math.max(
    0,
    Number.isFinite(input.minNetProfitUsdc) ? input.minNetProfitUsdc : 0
  );

  const rejections = buildEmptyRejections();
  const keySet =
    simulatedShadowKeys instanceof Set ? simulatedShadowKeys : new Set(simulatedShadowKeys);

  const makeDecision = (params: {
    selected?: QuoteRow | null;
    skipCode: ShadowAutoDiagnostics['skipCode'];
    skipReason: string | null;
    profitableCount?: number;
    eligibleCount?: number;
    bestRow?: QuoteRow | null;
    suppressedDuplicatesDelta?: number;
    suppressedCooldownsDelta?: number;
    suppressedRateLimitsDelta?: number;
    routeRejections?: ShadowRouteRejectionDetail[];
  }): ShadowEligibilityDecision => {
    const selected = params.selected ?? null;
    const bestRow = params.bestRow ?? null;
    const routeId = selected ? makeShadowRouteId(selected) : null;
    const dedupKey = selected ? makeShadowDedupKey(selected) : null;
    return {
      selected,
      dedupKey,
      routeId,
      skipCode: params.skipCode,
      skipReason: params.skipReason,
      suppressedDuplicatesDelta: params.suppressedDuplicatesDelta ?? 0,
      suppressedCooldownsDelta: params.suppressedCooldownsDelta ?? 0,
      suppressedRateLimitsDelta: params.suppressedRateLimitsDelta ?? 0,
      diagnostics: {
        checkedAt: nowMs,
        evaluatedRoutes: rows.length,
        profitableRoutes: params.profitableCount ?? 0,
        eligibleRoutes: params.eligibleCount ?? 0,
        skipCode: params.skipCode,
        bestRouteLabel: bestRow
          ? `${bestRow.sellPoolLabel ?? bestRow.tierA} → ${bestRow.buyPoolLabel ?? bestRow.tierB} (${bestRow.sizeWeth} WETH)`
          : null,
        bestNetUsdc: bestRow?.netUsdc ?? null,
        bestNetWeth: bestRow?.netWeth ?? null,
        minThresholdWeth: scannerThresholdWeth,
        minThresholdUsdc: minNetProfitUsdc,
        rejections,
        routeRejections: params.routeRejections ?? [],
      },
    };
  };

  if (!cfg.autoEnabled) {
    return makeDecision({
      skipCode: 'auto_disabled',
      skipReason: 'Skipped: Auto Shadow is stopped.',
    });
  }

  if (activeShadowCount >= cfg.maxConcurrentSimulations) {
    return makeDecision({
      skipCode: 'concurrency_lock',
      skipReason: `Skipped: max concurrent simulations reached (${activeShadowCount}/${cfg.maxConcurrentSimulations}).`,
    });
  }

  if (lastShadowRunAt > 0 && nowMs - lastShadowRunAt < cfg.minIntervalMs) {
    const waitSec = Math.ceil((cfg.minIntervalMs - (nowMs - lastShadowRunAt)) / 1000);
    return makeDecision({
      skipCode: 'min_interval',
      skipReason: `Skipped: waiting ${waitSec}s for minimum interval (${Math.round(cfg.minIntervalMs / 1000)}s) after last simulation.`,
    });
  }

  if (rpcRequestsLastMinute + 8 > cfg.maxRpcRequestsPerMinute) {
    return makeDecision({
      skipCode: 'rpc_rate_limit',
      skipReason: `Skipped: RPC request budget reached (${rpcRequestsLastMinute}/${cfg.maxRpcRequestsPerMinute} req/min).`,
      suppressedRateLimitsDelta: 1,
    });
  }

  if (recentAutoSimCount >= cfg.maxSimulationsPerHour) {
    return makeDecision({
      skipCode: 'hourly_cap',
      skipReason: `Skipped: hourly simulation cap reached (${recentAutoSimCount}/${cfg.maxSimulationsPerHour}).`,
      suppressedRateLimitsDelta: 1,
    });
  }

  if (rows.length === 0) {
    return makeDecision({
      skipCode: 'no_rows',
      skipReason: 'Skipped (0/0 eligible): no scanner routes loaded yet.',
    });
  }

  const poolsByAddr = new Map<string, VerifiedDexPool>();
  for (const pool of discoveredPools) {
    poolsByAddr.set(pool.poolAddress.toLowerCase(), pool);
  }

  let bestObserved: QuoteRow | null = null;
  let profitableCount = 0;
  const thresholdCandidates: QuoteRow[] = [];
  const routeDetails: ShadowRouteRejectionDetail[] = [];

  const pushDetail = (
    row: QuoteRow,
    reasonCode: ShadowRouteRejectionDetail['reasonCode'],
    reasonDetail: string
  ) => {
    routeDetails.push({
      routeLabel: `${row.sellPoolLabel ?? row.tierA} → ${row.buyPoolLabel ?? row.tierB}`,
      sizeWeth: row.sizeWeth,
      status: row.status,
      netUsdc: row.netUsdc,
      netWeth: row.netWeth,
      reasonCode,
      reasonDetail,
    });
  };

  for (const row of rows) {
    if (
      row.netUsdc !== null &&
      Number.isFinite(row.netUsdc) &&
      (bestObserved === null ||
        bestObserved.netUsdc === null ||
        row.netUsdc > bestObserved.netUsdc)
    ) {
      bestObserved = row;
    }

    if (
      row.blockNumber <= 0 ||
      row.netWeth === null ||
      row.netUsdc === null ||
      !Number.isFinite(row.netWeth) ||
      !Number.isFinite(row.netUsdc) ||
      row.usdcOut === null ||
      row.wethOut === null ||
      row.gasCostWeth === null ||
      row.flashLoanFeeWeth === null ||
      row.status === 'INSUFFICIENT DATA' ||
      row.status === 'RPC ERROR'
    ) {
      rejections.insufficientData += 1;
      pushDetail(row, 'insufficient_data', row.reason || 'Missing required quote or cost data');
      continue;
    }

    if (row.blockConsistent === false) {
      rejections.blockInconsistent += 1;
      pushDetail(row, 'block_inconsistent', 'Leg 1/Leg 2 L2 block drift exceeded window');
      continue;
    }

    if (
      row.quoteAgeMs > STALE_QUOTE_THRESHOLD_MS ||
      nowMs - row.timestamp > STALE_QUOTE_THRESHOLD_MS
    ) {
      rejections.stale += 1;
      pushDetail(
        row,
        'stale',
        `Quote age ${Math.round(Math.max(row.quoteAgeMs, nowMs - row.timestamp) / 1000)}s exceeds ${STALE_QUOTE_THRESHOLD_MS / 1000}s limit`
      );
      continue;
    }

    const sellPool = findPoolByAddress(poolsByAddr, row.sellPoolAddress);
    const buyPool = findPoolByAddress(poolsByAddr, row.buyPoolAddress);
    if (
      !sellPool?.included ||
      !buyPool?.included ||
      !isRouterSupportedForPool(sellPool) ||
      !isRouterSupportedForPool(buyPool)
    ) {
      rejections.unsupportedRouter += 1;
      pushDetail(row, 'unsupported_router', 'Pool excluded or swap router not supported in shadow contract');
      continue;
    }

    if (row.status !== 'PROFITABLE (ESTIMATED)') {
      rejections.notProfitable += 1;
      const netStr = fmtSignedUsd(row.netUsdc);
      const thrNote =
        row.refEthPriceUsdc && row.refEthPriceUsdc > 0
          ? `$${(scannerThresholdWeth * row.refEthPriceUsdc).toFixed(4)}`
          : `${scannerThresholdWeth.toFixed(6)} WETH`;
      pushDetail(row, 'not_profitable', `Net ${netStr} below threshold ${thrNote}`);
      continue;
    }

    profitableCount += 1;

    if (
      row.netWeth <= scannerThresholdWeth ||
      row.netUsdc <= 0 ||
      row.netUsdc < minNetProfitUsdc
    ) {
      rejections.belowThreshold += 1;
      pushDetail(
        row,
        'below_threshold',
        `Net ${fmtSignedUsd(row.netUsdc)} (${row.netWeth.toFixed(6)} WETH) below min (${scannerThresholdWeth.toFixed(6)} WETH / $${minNetProfitUsdc.toFixed(2)})`
      );
      continue;
    }

    thresholdCandidates.push(row);
  }

  // Evaluate ALL profitable candidates from highest net USDC down so a blocked #1
  // route (maxLoanWeth, duplicate, or cooldown) never starves an eligible #2 route.
  thresholdCandidates.sort((a, b) => (b.netUsdc ?? -Infinity) - (a.netUsdc ?? -Infinity));

  let suppressedDuplicatesDelta = 0;
  let suppressedCooldownsDelta = 0;
  const eligibleRows: QuoteRow[] = [];

  for (const candidate of thresholdCandidates) {
    if (candidate.sizeWeth > cfg.maxLoanWeth) {
      rejections.exceedsMaxLoan += 1;
      pushDetail(
        candidate,
        'exceeds_max_loan',
        `Size ${candidate.sizeWeth} WETH exceeds maxLoanWeth (${cfg.maxLoanWeth} WETH)`
      );
      continue;
    }

    const dedupKey = makeShadowDedupKey(candidate);
    if (keySet.has(dedupKey)) {
      rejections.duplicate += 1;
      suppressedDuplicatesDelta += 1;
      pushDetail(candidate, 'duplicate', `Already simulated at L2 block #${candidate.blockNumber}`);
      continue;
    }

    const routeId = makeShadowRouteId(candidate);
    const lastRouteRun = shadowRouteCooldowns[routeId] ?? 0;
    if (lastRouteRun > 0 && nowMs - lastRouteRun < cfg.routeCooldownMs) {
      rejections.cooldown += 1;
      suppressedCooldownsDelta += 1;
      const waitSec = Math.ceil((cfg.routeCooldownMs - (nowMs - lastRouteRun)) / 1000);
      pushDetail(candidate, 'cooldown', `Route cooldown active (${waitSec}s remaining)`);
      continue;
    }

    eligibleRows.push(candidate);
    pushDetail(candidate, 'eligible', 'Passed all profitability, freshness, router & risk checks');
  }

  const topRouteRejections = [...routeDetails]
    .sort((a, b) => (b.netUsdc ?? -Infinity) - (a.netUsdc ?? -Infinity))
    .slice(0, 10);

  if (eligibleRows.length > 0) {
    const selected = eligibleRows[0];
    return makeDecision({
      selected,
      skipCode: null,
      skipReason: null,
      profitableCount,
      eligibleCount: eligibleRows.length,
      bestRow: selected,
      suppressedDuplicatesDelta,
      suppressedCooldownsDelta,
      routeRejections: topRouteRejections,
    });
  }

  const refEth =
    bestObserved?.refEthPriceUsdc && bestObserved.refEthPriceUsdc > 0
      ? bestObserved.refEthPriceUsdc
      : null;
  const effectiveThresholdUsdc = Math.max(
    minNetProfitUsdc,
    refEth !== null ? scannerThresholdWeth * refEth : 0
  );
  const bestLabel = bestObserved
    ? `${bestObserved.sellPoolLabel ?? bestObserved.tierA} → ${bestObserved.buyPoolLabel ?? bestObserved.tierB} (${bestObserved.sizeWeth} WETH)`
    : 'none';
  const bestNetStr = fmtSignedUsd(bestObserved?.netUsdc ?? null);
  const thresholdNote =
    effectiveThresholdUsdc > 0
      ? `$${effectiveThresholdUsdc.toFixed(4)} (${scannerThresholdWeth.toFixed(6)} WETH)`
      : `${scannerThresholdWeth.toFixed(6)} WETH`;

  const breakdown = formatRejectBreakdown(rejections);
  const overrideNote = cfg.simulateTopWhenNoneProfitable
    ? ' (profitability gate stays enforced)'
    : '';

  if (profitableCount === 0) {
    const hasOnlyStale = rejections.stale > 0 && rejections.notProfitable === 0;
    return makeDecision({
      skipCode: hasOnlyStale ? 'all_stale' : 'no_profitable',
      skipReason: `Skipped (0/${rows.length} eligible, 0 profitable): best route ${bestLabel} net ${bestNetStr} vs threshold ${thresholdNote}${breakdown}${overrideNote}.`,
      profitableCount: 0,
      eligibleCount: 0,
      bestRow: bestObserved,
      suppressedDuplicatesDelta,
      suppressedCooldownsDelta,
      routeRejections: topRouteRejections,
    });
  }

  let primarySkipCode: ShadowAutoDiagnostics['skipCode'] = 'below_threshold';
  if (rejections.cooldown > 0 && rejections.belowThreshold === 0 && rejections.duplicate === 0 && rejections.exceedsMaxLoan === 0) {
    primarySkipCode = 'route_cooldown';
  } else if (rejections.duplicate > 0 && rejections.belowThreshold === 0 && rejections.exceedsMaxLoan === 0) {
    primarySkipCode = 'duplicate_block';
  } else if (rejections.exceedsMaxLoan > 0 && rejections.belowThreshold === 0) {
    primarySkipCode = 'max_loan';
  }

  return makeDecision({
    skipCode: primarySkipCode,
    skipReason: `Skipped (0/${rows.length} eligible, ${profitableCount} profitable): best route ${bestLabel} net ${bestNetStr} vs threshold ${thresholdNote}${breakdown}.`,
    profitableCount,
    eligibleCount: 0,
    bestRow: bestObserved,
    suppressedDuplicatesDelta,
    suppressedCooldownsDelta,
    routeRejections: topRouteRejections,
  });
}
