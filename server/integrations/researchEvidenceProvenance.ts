import { createHash } from 'node:crypto';

export interface ResearchEvidenceProvenanceInput {
  candidateId: string;
  strategyVersion: string;
  strategySourceSha256: string;
  runner: { id: string; version: string; buildSha256: string };
  dataset: {
    venue: string;
    symbols: string[];
    timeframe: string;
    start: string;
    end: string;
    candleCount: number;
    datasetSha256: string;
  };
  report: Record<string, unknown>;
}

export interface ResearchEvidenceEnvelope extends ResearchEvidenceProvenanceInput {
  schemaVersion: 1;
  mode: 'RESEARCH_EVIDENCE_PROVENANCE_ONLY';
  generatedAt: string;
  reportSha256: string;
  recordSha256: string;
  executionAllowed: false;
  limitations: string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function canonical(value: unknown): string {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number' && Number.isFinite(value)) return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (isRecord(value)) {
    const keys = Object.keys(value).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
  }
  throw new Error('Evidence must contain only finite JSON values.');
}

function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function requireText(value: unknown, label: string): asserts value is string {
  if (typeof value !== 'string' || !value.trim() || value.length > 256) {
    throw new Error(`Evidence provenance requires a valid ${label}.`);
  }
}

function requireHash(value: unknown, label: string): asserts value is string {
  if (typeof value !== 'string' || !/^[a-f0-9]{64}$/i.test(value)) {
    throw new Error(`Evidence provenance requires a SHA-256 ${label}.`);
  }
}

function validateInput(input: ResearchEvidenceProvenanceInput): void {
  if (!isRecord(input)) throw new Error('Evidence provenance input must be an object.');
  requireText(input.candidateId, 'candidate ID');
  requireText(input.strategyVersion, 'strategy version');
  requireHash(input.strategySourceSha256, 'strategy source hash');
  requireText(input.runner?.id, 'runner ID');
  requireText(input.runner?.version, 'runner version');
  requireHash(input.runner?.buildSha256, 'runner build hash');
  requireText(input.dataset?.venue, 'data venue');
  requireText(input.dataset?.timeframe, 'data timeframe');
  requireHash(input.dataset?.datasetSha256, 'dataset hash');
  if (!Array.isArray(input.dataset?.symbols) || input.dataset.symbols.length === 0 ||
      input.dataset.symbols.some((symbol) => typeof symbol !== 'string' || !symbol.trim())) {
    throw new Error('Evidence provenance requires at least one valid dataset symbol.');
  }
  const start = Date.parse(input.dataset.start);
  const end = Date.parse(input.dataset.end);
  if (!Number.isFinite(start) || !Number.isFinite(end) || start >= end ||
      !Number.isInteger(input.dataset.candleCount) || input.dataset.candleCount < 1) {
    throw new Error('Evidence provenance requires a valid data range and positive candle count.');
  }
  if (!isRecord(input.report)) throw new Error('Evidence provenance requires a report object.');
  canonical(input.report);
}

export function createResearchEvidenceEnvelope(
  input: ResearchEvidenceProvenanceInput,
  generatedAt = new Date().toISOString(),
): ResearchEvidenceEnvelope {
  validateInput(input);
  if (!Number.isFinite(Date.parse(generatedAt)) || !generatedAt.endsWith('Z')) {
    throw new Error('Evidence provenance timestamp must be a valid UTC ISO timestamp.');
  }
  const base = {
    ...input,
    runner: { ...input.runner },
    dataset: { ...input.dataset, symbols: [...input.dataset.symbols].sort() },
    report: JSON.parse(canonical(input.report)) as Record<string, unknown>,
    schemaVersion: 1 as const,
    mode: 'RESEARCH_EVIDENCE_PROVENANCE_ONLY' as const,
    generatedAt,
    reportSha256: sha256(canonical(input.report)),
    executionAllowed: false as const,
    limitations: [
      'Hashes provide integrity checks, not proof that the runner or dataset is authentic.',
      'Runner identity and validation claims remain untrusted until ingestion is restricted to an authenticated runner.',
      'A source hash does not prove that the evaluated code was the code executed unless the runner build is independently attested.',
      'This envelope is research provenance only and cannot authorize orders or strategy promotion.',
    ],
  };
  const recordSha256 = sha256(canonical(base));
  return { ...base, recordSha256 };
}

export function verifyResearchEvidenceEnvelope(envelope: ResearchEvidenceEnvelope): boolean {
  try {
    if (!envelope || envelope.schemaVersion !== 1 ||
        envelope.mode !== 'RESEARCH_EVIDENCE_PROVENANCE_ONLY' ||
        envelope.executionAllowed !== false) return false;
    const { recordSha256, ...base } = envelope;
    if (!/^[a-f0-9]{64}$/i.test(recordSha256) ||
        sha256(canonical(envelope.report)) !== envelope.reportSha256) return false;
    return sha256(canonical(base)) === recordSha256;
  } catch {
    return false;
  }
}
