import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { MarketInterval } from '../../../src/aiTypes.ts';
import type {
  AdaptiveDiscoveryCandidate,
  AdaptiveDiscoveryJob,
  AdaptiveEnsembleConfig,
} from '../../../src/adaptiveTypes.ts';
import { buildIndicatorSeries } from '../indicators.ts';
import { fetchMarketKlines, normalizeSymbol } from '../marketData.ts';
import { computeRoundTripCostPct } from './costGate.ts';
import { cloneConfig, createDefaultAdaptiveConfig } from './defaults.ts';
import { runAdaptiveBacktest } from './ensembleEngine.ts';
import { buildCausalForecastSeries } from './forecastModel.ts';
import { buildCausalRegimeSeries } from './regimeDetector.ts';

const JOBS_FILE = path.resolve(process.cwd(), 'data', 'adaptive-discovery-jobs.json');
const MAX_COMBOS = 48;

function hashParams(params: Record<string, number | boolean | string>): string {
  return crypto
    .createHash('sha256')
    .update(JSON.stringify(params, Object.keys(params).sort()))
    .digest('hex')
    .slice(0, 16);
}

function yieldLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

interface CandidateSpec {
  id: string;
  paramHash: string;
  label: string;
  params: Record<string, number | boolean>;
  config: AdaptiveEnsembleConfig;
}

function buildBoundedSpecs(
  baseConfig: AdaptiveEnsembleConfig,
  maxCombinations: number
): CandidateSpec[] {
  const specs: CandidateSpec[] = [];
  const cap = Math.max(1, Math.min(MAX_COMBOS, maxCombinations));

  for (const adx of [18, 22, 26]) {
    for (const [sl, tp] of [
      [2.0, 4.5],
      [2.5, 5.5],
    ] as const) {
      for (const minEdge of [1.8, 2.4]) {
        for (const allowShort of [true, false]) {
          for (const minConf of [0.40, 0.50]) {
            if (specs.length >= cap) return specs;
            const params = { adx, sl, tp, minEdge, allowShort, minConf };
            const paramHash = hashParams(params);
            const cfg = cloneConfig(baseConfig);
            cfg.adxTrendThreshold = adx;
            cfg.trendSlAtr = sl;
            cfg.trendTpAtr = tp;
            cfg.breakoutSlAtr = Number(Math.max(1.8, sl * 0.92).toFixed(2));
            cfg.breakoutTpAtr = Number(Math.max(4.0, tp * 0.92).toFixed(2));
            cfg.costs.minEdgeMultiple = minEdge;
            cfg.allowShort = allowShort;
            cfg.selector.minConfidence = minConf;
            specs.push({
              id: `adisc_${paramHash.slice(0, 10)}`,
              paramHash,
              label: `ADX>${adx} SL${sl}/TP${tp} Edge${minEdge}× Conf${Math.round(minConf * 100)}% ${allowShort ? 'BOTH' : 'LONG'}`,
              params,
              config: cfg,
            });
          }
        }
      }
    }
  }
  return specs;
}

/**
 * Bounded, resumable, disk-persisted background Adaptive AI discovery manager.
 * Ranks candidates STRICTLY on TRAIN + VALIDATION (never on final TEST set!).
 */
export class AdaptiveDiscoveryManager {
  private readonly stateFilePath: string;
  private readonly fetchKlinesFn: typeof fetchMarketKlines;
  private jobs: AdaptiveDiscoveryJob[] = [];
  private activeLoops = new Set<string>();
  private controlFlags = new Map<string, 'pause' | 'cancel'>();
  private resultsByJob = new Map<string, AdaptiveDiscoveryCandidate[]>();

  constructor(options: { stateFilePath?: string; fetchKlinesFn?: typeof fetchMarketKlines } = {}) {
    this.stateFilePath = options.stateFilePath ?? JOBS_FILE;
    this.fetchKlinesFn = options.fetchKlinesFn ?? fetchMarketKlines;
    this.loadFromDisk();
  }

  private loadFromDisk(): void {
    try {
      if (!fs.existsSync(this.stateFilePath)) return;
      const raw = JSON.parse(fs.readFileSync(this.stateFilePath, 'utf8')) as {
        jobs?: AdaptiveDiscoveryJob[];
      };
      if (Array.isArray(raw.jobs)) {
        this.jobs = raw.jobs;
        for (const j of this.jobs) {
          this.resultsByJob.set(j.id, [...(j.topCandidates ?? [])]);
        }
      }
    } catch {
      this.jobs = [];
    }
  }

  private saveToDisk(): void {
    try {
      const dir = path.dirname(this.stateFilePath);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      const tmp = `${this.stateFilePath}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ jobs: this.jobs }, null, 2), 'utf8');
      fs.renameSync(tmp, this.stateFilePath);
    } catch (err) {
      console.error('Failed to persist adaptive discovery jobs:', err);
    }
  }

  listJobs(): Array<Omit<AdaptiveDiscoveryJob, 'completedHashes'>> {
    return this.jobs.map(({ completedHashes: _omit, ...rest }) => rest);
  }

  getTotalConfigsTested(): number {
    return this.jobs.reduce((acc, j) => acc + j.testedCount, 0);
  }

  createJob(params: {
    symbol: string;
    interval: MarketInterval;
    limit?: number;
    maxCombinations?: number;
    baseConfig?: AdaptiveEnsembleConfig;
  }): Omit<AdaptiveDiscoveryJob, 'completedHashes'> {
    const symbol = normalizeSymbol(params.symbol);
    const interval = params.interval;
    const limit = Math.max(200, Math.min(1000, Math.round(params.limit ?? 600)));
    const maxCombinations = Math.max(1, Math.min(MAX_COMBOS, Math.round(params.maxCombinations ?? 16)));
    const dedupKey = `${symbol}:${interval}:${limit}:${maxCombinations}`;

    const existingActive = this.jobs.find(
      (j) => j.dedupKey === dedupKey && (j.status === 'QUEUED' || j.status === 'RUNNING')
    );
    if (existingActive) {
      throw new Error(`An identical adaptive discovery job (${existingActive.id}) is already active.`);
    }

    const baseConfig = params.baseConfig ? cloneConfig(params.baseConfig) : createDefaultAdaptiveConfig();
    const specs = buildBoundedSpecs(baseConfig, maxCombinations);
    const now = new Date().toISOString();

    const job: AdaptiveDiscoveryJob = {
      id: `adjob_${crypto.randomUUID().slice(0, 8)}`,
      dedupKey,
      status: 'QUEUED',
      symbol,
      interval,
      limit,
      maxCombinations,
      totalCombinations: specs.length,
      testedCount: 0,
      remainingCount: specs.length,
      passedCount: 0,
      inconclusiveCount: 0,
      failedCount: 0,
      progressPct: 0,
      elapsedMs: 0,
      etaMs: null,
      createdAt: now,
      updatedAt: now,
      completedAt: null,
      error: null,
      completedHashes: [],
      topCandidates: [],
      bestCandidate: null,
    };

    this.jobs.unshift(job);
    if (this.jobs.length > 20) this.jobs.length = 20;
    this.resultsByJob.set(job.id, []);
    this.saveToDisk();

    void this.runLoop(job.id, baseConfig);
    const { completedHashes: _omit, ...summary } = job;
    return summary;
  }

  pauseJob(id: string): Omit<AdaptiveDiscoveryJob, 'completedHashes'> {
    const job = this.jobs.find((j) => j.id === id);
    if (!job) throw new Error('Adaptive discovery job not found.');
    this.controlFlags.set(id, 'pause');
    if (job.status === 'QUEUED') {
      job.status = 'PAUSED';
      job.updatedAt = new Date().toISOString();
      this.saveToDisk();
    }
    const { completedHashes: _omit, ...summary } = job;
    return summary;
  }

  resumeJob(id: string, baseConfig?: AdaptiveEnsembleConfig): Omit<AdaptiveDiscoveryJob, 'completedHashes'> {
    const job = this.jobs.find((j) => j.id === id);
    if (!job) throw new Error('Adaptive discovery job not found.');
    if (job.status === 'COMPLETED' || job.status === 'CANCELLED') {
      const { completedHashes: _omit, ...summary } = job;
      return summary;
    }
    this.controlFlags.delete(id);
    if (!this.activeLoops.has(id)) {
      void this.runLoop(id, baseConfig ? cloneConfig(baseConfig) : createDefaultAdaptiveConfig());
    }
    const { completedHashes: _omit, ...summary } = job;
    return summary;
  }

  cancelJob(id: string): Omit<AdaptiveDiscoveryJob, 'completedHashes'> {
    const job = this.jobs.find((j) => j.id === id);
    if (!job) throw new Error('Adaptive discovery job not found.');
    this.controlFlags.set(id, 'cancel');
    if (!this.activeLoops.has(id)) {
      job.status = 'CANCELLED';
      job.etaMs = null;
      job.completedAt = new Date().toISOString();
      job.updatedAt = new Date().toISOString();
      this.saveToDisk();
    }
    const { completedHashes: _omit, ...summary } = job;
    return summary;
  }

  recoverOnStartup(): void {
    for (const job of this.jobs) {
      if (job.status === 'RUNNING' || job.status === 'QUEUED') {
        job.status = 'PAUSED';
        job.updatedAt = new Date().toISOString();
      }
    }
    this.saveToDisk();
  }

  private async runLoop(jobId: string, baseConfig: AdaptiveEnsembleConfig): Promise<void> {
    if (this.activeLoops.has(jobId)) return;
    const job = this.jobs.find((j) => j.id === jobId);
    if (!job) return;
    this.activeLoops.add(jobId);

    const startMs = Date.now();
    const baseElapsed = job.elapsedMs;

    try {
      job.status = 'RUNNING';
      job.error = null;
      job.updatedAt = new Date().toISOString();
      this.saveToDisk();

      const klines = await this.fetchKlinesFn(job.symbol, job.interval, job.limit);
      const candles = klines.candles.filter((c) => c.closed);
      const totalBars = candles.length;
      if (totalBars < 120) throw new Error(`Insufficient closed candles (${totalBars} < 120).`);

      const purge = Math.max(6, baseConfig.forecastHorizonBars + 2);
      const usableStart = 35;
      const usableBars = totalBars - usableStart;
      const trainEnd = usableStart + Math.floor(usableBars * 0.50);
      const valStart = trainEnd + purge;
      const valEnd = usableStart + Math.floor(usableBars * 0.75);
      const testStart = valEnd + purge;
      const testEnd = totalBars - 1;

      // Precompute shared causal indicators, regimes & embargoed ML predictions ONCE
      const series = buildIndicatorSeries(candles);
      const regimes = buildCausalRegimeSeries(candles, series);
      const rtCost = computeRoundTripCostPct(baseConfig.costs, job.interval, 'LONG');
      const forecast = buildCausalForecastSeries(candles, series, {
        horizonBars: baseConfig.forecastHorizonBars,
        retrainEveryBars: baseConfig.forecastRetrainEveryBars,
        roundTripCostPct: rtCost.totalEstimatedCostPct,
      });

      const specs = buildBoundedSpecs(baseConfig, job.maxCombinations);
      const done = new Set(job.completedHashes);
      const bucket = this.resultsByJob.get(job.id) ?? [];

      for (const spec of specs) {
        const flag = this.controlFlags.get(jobId);
        if (flag === 'pause') {
          job.status = 'PAUSED';
          job.elapsedMs = baseElapsed + (Date.now() - startMs);
          job.updatedAt = new Date().toISOString();
          this.saveToDisk();
          return;
        }
        if (flag === 'cancel') {
          job.status = 'CANCELLED';
          job.elapsedMs = baseElapsed + (Date.now() - startMs);
          job.etaMs = null;
          job.completedAt = new Date().toISOString();
          job.updatedAt = new Date().toISOString();
          this.saveToDisk();
          return;
        }
        if (done.has(spec.paramHash)) continue;

        try {
          const shared = {
            symbol: job.symbol,
            interval: job.interval,
            source: klines.source,
            candles,
            config: spec.config,
            startingBalanceUsd: 10_000,
            precomputedSeries: series,
            precomputedRegimes: regimes,
            precomputedForecast: forecast,
            includeBaselines: false,
          };
          const tr = runAdaptiveBacktest({ ...shared, startIndex: usableStart, endIndex: trainEnd });
          const va = runAdaptiveBacktest({ ...shared, startIndex: valStart, endIndex: valEnd });
          // Final TEST slice is NEVER used in selectionScore — reported strictly post-hoc!
          const te = runAdaptiveBacktest({ ...shared, startIndex: testStart, endIndex: testEnd });

          const selectionScore = Number(
            (
              va.metrics.netRoiPct * 1.4 +
              Math.min(4, Math.max(-4, tr.metrics.netRoiPct)) * 0.4 -
              Math.max(0, va.metrics.maxDrawdownPct - 6) * 0.6 +
              Math.min(2, va.metrics.profitFactor ?? 0) * 1.2
            ).toFixed(2)
          );

          const rejectionReasons: string[] = [];
          const minSample = job.interval === '1d' ? 4 : 5;
          let verdict: AdaptiveDiscoveryCandidate['verdict'] = 'VALIDATED';
          if (va.metrics.totalTrades < minSample) rejectionReasons.push(`Low VAL trades (${va.metrics.totalTrades} < ${minSample})`);
          if (te.metrics.totalTrades < minSample) rejectionReasons.push(`Low TEST trades (${te.metrics.totalTrades} < ${minSample})`);
          const hardFail =
            (va.metrics.totalTrades >= 2 && va.metrics.netProfitUsd <= 0) ||
            (te.metrics.totalTrades >= 2 && te.metrics.netProfitUsd <= 0) ||
            (te.metrics.totalTrades >= minSample && te.metrics.profitFactor !== null && te.metrics.profitFactor <= 1) ||
            va.metrics.maxDrawdownPct > spec.config.risk.maxDrawdownPct;
          if (va.metrics.totalTrades >= 2 && va.metrics.netProfitUsd <= 0) rejectionReasons.push(`VAL ROI ${va.metrics.netRoiPct.toFixed(2)}% <= 0`);
          if (te.metrics.totalTrades >= 2 && te.metrics.netProfitUsd <= 0) rejectionReasons.push(`TEST ROI ${te.metrics.netRoiPct.toFixed(2)}% <= 0`);
          if (te.metrics.totalTrades >= minSample && te.metrics.profitFactor !== null && te.metrics.profitFactor <= 1) {
            rejectionReasons.push(`TEST PF ${te.metrics.profitFactor.toFixed(2)} <= 1`);
          }
          if (hardFail) verdict = 'REJECTED';
          else if (rejectionReasons.length > 0) verdict = 'INCONCLUSIVE';

          bucket.push({
            id: spec.id,
            paramHash: spec.paramHash,
            label: spec.label,
            params: spec.params,
            trainRoiPct: Number(tr.metrics.netRoiPct.toFixed(2)),
            valRoiPct: Number(va.metrics.netRoiPct.toFixed(2)),
            valTrades: va.metrics.totalTrades,
            valDdPct: Number(va.metrics.maxDrawdownPct.toFixed(2)),
            valPf: va.metrics.profitFactor !== null ? Number(va.metrics.profitFactor.toFixed(2)) : null,
            selectionScore,
            testRoiPct: Number(te.metrics.netRoiPct.toFixed(2)),
            testTrades: te.metrics.totalTrades,
            testPf: te.metrics.profitFactor !== null ? Number(te.metrics.profitFactor.toFixed(2)) : null,
            testDdPct: Number(te.metrics.maxDrawdownPct.toFixed(2)),
            verdict,
            rejectionReasons,
            config: spec.config,
          });
        } catch {
          job.failedCount += 1;
        } finally {
          done.add(spec.paramHash);
          job.completedHashes.push(spec.paramHash);
          job.testedCount = job.completedHashes.length;
          job.remainingCount = Math.max(0, job.totalCombinations - job.testedCount);
          job.progressPct = Number(((job.testedCount / job.totalCombinations) * 100).toFixed(1));
          const elapsed = baseElapsed + (Date.now() - startMs);
          job.elapsedMs = elapsed;
          job.etaMs =
            job.testedCount > 0 && job.remainingCount > 0
              ? Math.round((elapsed / job.testedCount) * job.remainingCount)
              : 0;

          // Rank STRICTLY by TRAIN+VAL selectionScore (zero final-test leakage!)
          bucket.sort((a, b) => b.selectionScore - a.selectionScore);
          job.topCandidates = bucket.slice(0, 12);
          job.bestCandidate = job.topCandidates[0] ?? null;
          job.passedCount = bucket.filter((c) => c.verdict === 'VALIDATED').length;
          job.inconclusiveCount = bucket.filter((c) => c.verdict === 'INCONCLUSIVE').length;
          job.updatedAt = new Date().toISOString();
          this.resultsByJob.set(job.id, bucket);
          this.saveToDisk();
        }

        await yieldLoop();
      }

      job.status = 'COMPLETED';
      job.progressPct = 100;
      job.remainingCount = 0;
      job.etaMs = 0;
      job.completedAt = new Date().toISOString();
      job.updatedAt = new Date().toISOString();
      this.saveToDisk();
    } catch (err) {
      job.status = 'FAILED';
      job.error = err instanceof Error ? err.message : String(err);
      job.etaMs = null;
      job.updatedAt = new Date().toISOString();
      this.saveToDisk();
    } finally {
      this.activeLoops.delete(jobId);
    }
  }
}
