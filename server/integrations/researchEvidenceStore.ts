import { createHash, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  createResearchEvidenceEnvelope,
  verifyResearchEvidenceEnvelope,
  type ResearchEvidenceEnvelope,
  type ResearchEvidenceProvenanceInput,
} from './researchEvidenceProvenance.ts';

const DEFAULT_STORE_DIR = path.resolve(
  process.env.RESEARCH_EVIDENCE_STORE_DIR || path.join(process.cwd(), 'data/research-evidence'),
);

function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function safeEqual(left: string, right: string): boolean {
  const a = Buffer.from(left, 'utf8');
  const b = Buffer.from(right, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

export function parseResearchRunnerKeys(raw: string | undefined): Map<string, string> {
  if (!raw?.trim()) return new Map();
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { throw new Error('RESEARCH_RUNNER_KEYS_JSON must be valid JSON.'); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('RESEARCH_RUNNER_KEYS_JSON must be an object keyed by runner ID.');
  }
  const entries = Object.entries(parsed as Record<string, unknown>);
  if (!entries.length || entries.some(([id, secret]) =>
    !id.trim() || typeof secret !== 'string' || secret.length < 32)) {
    throw new Error('Each configured research runner requires a non-empty ID and a secret of at least 32 characters.');
  }
  return new Map(entries as Array<[string, string]>);
}

export function authenticateResearchRunner(
  authorization: string | undefined,
  runnerId: string,
  keys: ReadonlyMap<string, string>,
): boolean {
  if (!authorization?.startsWith('Bearer ') || !runnerId.trim()) return false;
  const configured = keys.get(runnerId);
  if (!configured) return false;
  return safeEqual(authorization.slice(7), configured);
}

export type ResearchEvidenceAccessResult =
  | { authorized: true }
  | { authorized: false; reason: 'authentication_failed' | 'not_configured' };

/** Shared fail-closed authorization check for evidence read/list/evaluate routes. */
export function authorizeResearchEvidenceAccess(
  authorization: string | undefined,
  runnerId: string,
  rawKeys: string | undefined,
): ResearchEvidenceAccessResult {
  try {
    const keys = parseResearchRunnerKeys(rawKeys);
    return authenticateResearchRunner(authorization, runnerId, keys)
      ? { authorized: true }
      : { authorized: false, reason: 'authentication_failed' };
  } catch {
    return { authorized: false, reason: 'not_configured' };
  }
}

export class ResearchEvidenceStore {
  constructor(private readonly directory = DEFAULT_STORE_DIR) {}

  save(input: ResearchEvidenceProvenanceInput, generatedAt?: string): ResearchEvidenceEnvelope {
    const envelope = createResearchEvidenceEnvelope(input, generatedAt);
    if (!verifyResearchEvidenceEnvelope(envelope)) throw new Error('Generated research evidence failed integrity verification.');
    fs.mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    const target = path.join(this.directory, `${envelope.recordSha256}.json`);
    const serialized = `${JSON.stringify(envelope, null, 2)}\n`;
    try {
      const fd = fs.openSync(target, 'wx', 0o600);
      try { fs.writeFileSync(fd, serialized, 'utf8'); fs.fsyncSync(fd); }
      finally { fs.closeSync(fd); }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      const existing = fs.readFileSync(target, 'utf8');
      if (existing !== serialized) throw new Error('Evidence record hash collision or conflicting existing record.');
    }
    return envelope;
  }

  get(recordSha256: string): ResearchEvidenceEnvelope | null {
    if (!/^[a-f0-9]{64}$/i.test(recordSha256)) return null;
    const target = path.join(this.directory, `${recordSha256}.json`);
    try {
      const parsed = JSON.parse(fs.readFileSync(target, 'utf8')) as ResearchEvidenceEnvelope;
      if (parsed.recordSha256 !== recordSha256 || !verifyResearchEvidenceEnvelope(parsed)) return null;
      return parsed;
    } catch {
      return null;
    }
  }

  list(limit = 50): ResearchEvidenceEnvelope[] {
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new Error('Evidence list limit must be between 1 and 100.');
    try {
      return fs.readdirSync(this.directory)
        .filter((name) => /^[a-f0-9]{64}\.json$/i.test(name))
        .sort()
        .slice(0, limit)
        .map((name) => this.get(name.slice(0, -5)))
        .filter((item): item is ResearchEvidenceEnvelope => item !== null);
    } catch {
      return [];
    }
  }
}

export function researchEvidenceRecordId(envelope: ResearchEvidenceEnvelope): string {
  return sha256(envelope.recordSha256);
}
