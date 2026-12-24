import 'dotenv/config';
import express, { type Request, type Response } from 'express';
import path from 'path';
import { fileURLToPath } from 'url';
import { LocalPaperBot } from './server/paperBot.ts';
import { runMultiPairScan } from './server/multiPairScanner.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT) || 3000;
const ARBITRUM_CHAIN_ID = 42161;
const DEFAULT_PUBLIC_RPC = 'https://arb1.arbitrum.io/rpc';
const UPSTREAM_TIMEOUT_MS = 12_000;

// Official Arbitrum One WETH/USDC 0.05% pool & token addresses for read-only diagnostics
const VERIFY_WETH_ADDRESS = '0x82af49447d8a07e3bd95bd0d56f35241523fbab1';
const VERIFY_USDC_ADDRESS = '0xaf88d065e77c8cc2239327c5edb3a432268e5831';
const VERIFY_POOL_500_ADDRESS = '0xc6962004f452be9203591991d15f6b388e09e8d0';
const SEL_TOKEN0 = '0x0dfe1681';
const SEL_TOKEN1 = '0xd21220a7';
const SEL_FEE = '0xddca3f43';
const SEL_SLOT0 = '0x3850c7bd';

type RpcHealthStatus =
  | 'healthy'
  | 'auth_error'
  | 'rate_limited'
  | 'network_error'
  | 'invalid_response'
  | 'config_error'
  | 'chain_mismatch';

interface SecretDiagnostics {
  configured: boolean;
  validUrl: boolean;
  protocol: string | null;
  hostname: string | null;
  isAlchemyArbMainnet: boolean;
  isAlchemyWrongNetwork: boolean;
  hasV2Path: boolean;
  hasLeadingOrTrailingSpace: boolean;
  hadSurroundingQuotes: boolean;
  hasInternalWhitespace: boolean;
  hasPercentEncoding: boolean;
  hasNonAsciiChars: boolean;
  hasQueryOrHash: boolean;
  looksLikeBareKey: boolean;
  looksLikePlaceholder: boolean;
  keyFormatIssue: string | null;
}

// Strictly read-only JSON-RPC methods allowed through the proxy.
const ALLOWED_RPC_METHODS = new Set<string>([
  'eth_chainId',
  'eth_blockNumber',
  'eth_call',
  'eth_gasPrice',
  'eth_feeHistory',
  'eth_maxPriorityFeePerGas',
  'eth_getCode',
  'eth_getBlockByNumber',
  'eth_getLogs',
  'net_version',
]);

// Allowlisted HTTPS RPC hostnames (exact or suffix) to prevent open SSRF relaying.
const ALLOWED_EXACT_HOSTS = new Set<string>([
  'arb1.arbitrum.io',
  'arbitrum-one-rpc.publicnode.com',
  'arb-mainnet.g.alchemy.com',
  'arbitrum-mainnet.infura.io',
  'arbitrum.llamarpc.com',
  'rpc.ankr.com',
  'arb1.lava.build',
  'arbitrum.drpc.org',
  'arbitrum-one.public.blastapi.io',
  'arbitrum.meowrpc.com',
  '1rpc.io',
]);

const ALLOWED_SUFFIX_HOSTS = [
  '.g.alchemy.com',
  '.infura.io',
  '.quiknode.pro',
  '.chainstack.com',
  '.blastapi.io',
  '.tenderly.co',
  '.arbitrum.io',
  '.publicnode.com',
  '.drpc.org',
  '.ankr.com',
];

function isBlockedHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  if (lower === 'localhost' || lower.endsWith('.localhost') || lower.endsWith('.local')) {
    return true;
  }
  // Block raw IPv4 and IPv6 literals (prevents loopback, RFC1918, and metadata access)
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(lower)) {
    return true;
  }
  if (lower.includes(':') || lower.startsWith('[')) {
    return true;
  }
  return false;
}

function isAllowedRpcHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  if (isBlockedHostname(lower)) return false;
  if (ALLOWED_EXACT_HOSTS.has(lower)) return true;
  return ALLOWED_SUFFIX_HOSTS.some((suffix) => lower.endsWith(suffix));
}

function stripOuterQuotes(value: string): { value: string; hadQuotes: boolean } {
  const trimmed = value.trim();
  const hadQuotes =
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"));
  return {
    value: hadQuotes ? trimmed.slice(1, -1).trim() : trimmed,
    hadQuotes,
  };
}

/**
 * Produces strictly non-secret structural diagnostics for ARBITRUM_RPC_URL.
 * Never returns the API key, full URL, or path segments.
 */
function inspectSecretConfig(raw: string | undefined): {
  diagnostics: SecretDiagnostics;
  sanitizedUrl: string | null;
  errorMessage: string | null;
} {
  if (!raw) {
    return {
      diagnostics: {
        configured: false,
        validUrl: false,
        protocol: null,
        hostname: null,
        isAlchemyArbMainnet: false,
        isAlchemyWrongNetwork: false,
        hasV2Path: false,
        hasLeadingOrTrailingSpace: false,
        hadSurroundingQuotes: false,
        hasInternalWhitespace: false,
        hasPercentEncoding: false,
        hasNonAsciiChars: false,
        hasQueryOrHash: false,
        looksLikeBareKey: false,
        looksLikePlaceholder: false,
        keyFormatIssue: null,
      },
      sanitizedUrl: null,
      errorMessage: null,
    };
  }

  const hasLeadingOrTrailingSpace = raw !== raw.trim();
  const { value: unquoted, hadQuotes } = stripOuterQuotes(raw);
  const hasInternalWhitespace = /\s/.test(unquoted);
  const hasPercentEncoding = /%[0-9A-Fa-f]{2}/.test(unquoted);
  const hasNonAsciiChars = /[^\x21-\x7E]/.test(unquoted);
  const looksLikeBareKey = /^[A-Za-z0-9_-]{16,80}$/.test(unquoted);

  let parsed: URL | null = null;
  try {
    parsed = new URL(unquoted);
  } catch {
    parsed = null;
  }

  if (!parsed) {
    const issue = looksLikeBareKey
      ? 'ARBITRUM_RPC_URL looks like a bare API key instead of a full https:// URL.'
      : 'ARBITRUM_RPC_URL is not a valid URL.';
    return {
      diagnostics: {
        configured: true,
        validUrl: false,
        protocol: null,
        hostname: null,
        isAlchemyArbMainnet: false,
        isAlchemyWrongNetwork: false,
        hasV2Path: false,
        hasLeadingOrTrailingSpace,
        hadSurroundingQuotes: hadQuotes,
        hasInternalWhitespace,
        hasPercentEncoding,
        hasNonAsciiChars,
        hasQueryOrHash: false,
        looksLikeBareKey,
        looksLikePlaceholder: /^(my_|your_|demo|replace|changeme|<|\[|\$)/i.test(unquoted),
        keyFormatIssue: issue,
      },
      sanitizedUrl: null,
      errorMessage: issue,
    };
  }

  const host = parsed.hostname.toLowerCase();
  const isAlchemyArbMainnet = host === 'arb-mainnet.g.alchemy.com';
  const isAlchemyWrongNetwork = host.endsWith('.g.alchemy.com') && !isAlchemyArbMainnet;
  const segs = parsed.pathname.split('/').filter(Boolean);
  const hasV2Path = segs[0] === 'v2';
  const lastSeg = segs[segs.length - 1] ?? '';
  const looksLikePlaceholder = /^(my_|your_|demo|replace|changeme|<|\[|\$)/i.test(lastSeg);
  const hasQueryOrHash = Boolean(parsed.search || parsed.hash);

  let keyFormatIssue: string | null = null;
  if (parsed.protocol !== 'https:') {
    keyFormatIssue = `ARBITRUM_RPC_URL uses ${parsed.protocol} instead of https:.`;
  } else if (parsed.username || parsed.password) {
    keyFormatIssue = 'ARBITRUM_RPC_URL must not contain embedded username:password credentials.';
  } else if (hasInternalWhitespace) {
    keyFormatIssue = 'ARBITRUM_RPC_URL contains internal whitespace or newline characters.';
  } else if (isAlchemyWrongNetwork) {
    keyFormatIssue = `ARBITRUM_RPC_URL points to ${host} instead of arb-mainnet.g.alchemy.com.`;
  } else if (isAlchemyArbMainnet && (!hasV2Path || segs.length < 2)) {
    keyFormatIssue = 'Alchemy URL must use the /v2/<api-key> path format.';
  } else if (looksLikePlaceholder) {
    keyFormatIssue = 'ARBITRUM_RPC_URL appears to use a placeholder API key.';
  } else if (isAlchemyArbMainnet && lastSeg.includes('=')) {
    keyFormatIssue = 'Alchemy API key segment contains "=" (possible pasted KEY=VALUE prefix).';
  } else if (isAlchemyArbMainnet && segs.length > 2) {
    keyFormatIssue = 'Alchemy URL has extra path segments after /v2/.';
  } else if (hasPercentEncoding) {
    keyFormatIssue =
      'ARBITRUM_RPC_URL contains percent-encoded characters (e.g. %20, %22, or %3D) in the URL/key. Re-save the plain unencoded URL in AI Studio Secrets.';
  } else if (hasNonAsciiChars) {
    keyFormatIssue =
      'ARBITRUM_RPC_URL contains non-ASCII or invisible characters. Re-type or re-paste the plain URL in AI Studio Secrets.';
  }

  const diagnostics: SecretDiagnostics = {
    configured: true,
    validUrl: true,
    protocol: parsed.protocol,
    hostname: host,
    isAlchemyArbMainnet,
    isAlchemyWrongNetwork,
    hasV2Path,
    hasLeadingOrTrailingSpace,
    hadSurroundingQuotes: hadQuotes,
    hasInternalWhitespace,
    hasPercentEncoding,
    hasNonAsciiChars,
    hasQueryOrHash,
    looksLikeBareKey: false,
    looksLikePlaceholder,
    keyFormatIssue,
  };

  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || hasInternalWhitespace) {
    return { diagnostics, sanitizedUrl: null, errorMessage: keyFormatIssue };
  }

  return { diagnostics, sanitizedUrl: parsed.toString(), errorMessage: keyFormatIssue };
}

/**
 * Redacts any occurrence of the upstream URL, API key, path token, or long alphanumeric secret.
 */
function redactUpstreamText(rawText: string, upstreamUrl: string): string {
  let clean = rawText || '';
  try {
    const parsed = new URL(upstreamUrl);
    clean = clean.split(upstreamUrl).join('[REDACTED_URL]');
    clean = clean.split(parsed.pathname).join('/[REDACTED_PATH]');
    const segs = parsed.pathname.split('/').filter(Boolean);
    for (const seg of segs) {
      if (seg.length >= 6 && seg !== 'rpc' && seg !== 'v2' && seg !== 'v3') {
        clean = clean.split(seg).join('[REDACTED]');
      }
    }
  } catch {
    // Fallback conservative redaction
  }
  // Redact any remaining long key-like tokens (20+ chars)
  clean = clean.replace(/[A-Za-z0-9_-]{24,}/g, '[REDACTED]');
  return clean.replace(/\s+/g, ' ').trim().slice(0, 220);
}

function extractSafeUpstreamReason(rawText: string, upstreamUrl: string): string | null {
  if (!rawText) return null;
  let candidate = '';
  try {
    const parsed = JSON.parse(rawText) as { error?: { message?: string } | string; message?: string };
    if (typeof parsed.error === 'string') candidate = parsed.error;
    else if (typeof parsed.error?.message === 'string') candidate = parsed.error.message;
    else if (typeof parsed.message === 'string') candidate = parsed.message;
  } catch {
    // Plain text upstream error (e.g., Alchemy "Must be authenticated!")
    candidate = rawText.replace(/<[^>]*>/g, ' ');
  }
  const redacted = redactUpstreamText(candidate, upstreamUrl);
  return redacted || null;
}

function sanitizeCustomRpcUrl(raw: string): string | null {
  const { value: trimmed } = stripOuterQuotes(raw);
  if (!trimmed) return null;

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('Invalid HTTPS RPC URL format.');
  }

  if (parsed.protocol !== 'https:') {
    throw new Error('Only HTTPS RPC URLs are accepted by the server proxy.');
  }
  if (parsed.username || parsed.password) {
    throw new Error('RPC URL must not contain embedded credentials.');
  }
  if (!isAllowedRpcHost(parsed.hostname)) {
    throw new Error(
      `Host "${parsed.hostname}" is not in the allowed Arbitrum RPC proxy list. Use Alchemy, Infura, QuickNode, PublicNode, or Arbitrum official RPC, or store your private URL in ARBITRUM_RPC_URL.`
    );
  }
  return parsed.toString();
}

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

function formatUpstreamHttpError(status: number, reason: string | null): string {
  const suffix = reason ? ` Upstream said: "${reason}".` : '';
  if (status === 401 || status === 403) {
    return `Authentication rejected by upstream RPC (HTTP ${status}). Verify your API key, Arbitrum Mainnet network toggle, and IP/domain allowlist.${suffix}`;
  }
  if (status === 429) {
    return `Upstream RPC rate limit reached (HTTP 429). Wait a few seconds or configure a dedicated key in ARBITRUM_RPC_URL.${suffix}`;
  }
  if (status === 404) {
    return `Upstream RPC endpoint returned HTTP 404. Double-check the URL path and network slug.${suffix}`;
  }
  return `Upstream RPC returned HTTP ${status}.${suffix}`;
}

function classifyHttpStatus(status: number): RpcHealthStatus {
  if (status === 401 || status === 403) return 'auth_error';
  if (status === 429) return 'rate_limited';
  if (status === 502 || status === 503 || status === 504) return 'network_error';
  if (status === 404) return 'config_error';
  return 'invalid_response';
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

async function sendJsonRpc(
  upstreamUrl: string,
  payload: { jsonrpc: '2.0'; id: string | number | null; method: string; params: unknown[] }
): Promise<{
  status: number;
  healthStatus: RpcHealthStatus | null;
  upstreamHint: string | null;
  data: unknown;
}> {
  const MAX_RETRIES = 2;
  let lastError: unknown = null;

  for (let attempt = 0; attempt <= MAX_RETRIES; attempt += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS);

    try {
      const upstream = await fetch(upstreamUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });

      const text = await upstream.text();
      if (!upstream.ok) {
        const isRetryable =
          upstream.status === 429 ||
          upstream.status === 502 ||
          upstream.status === 503 ||
          upstream.status === 504;
        if (isRetryable && attempt < MAX_RETRIES) {
          const delayMs = 300 * Math.pow(2, attempt) + Math.floor(Math.random() * 150);
          await new Promise((resolve) => setTimeout(resolve, delayMs));
          continue;
        }
        const reason = extractSafeUpstreamReason(text, upstreamUrl);
        return {
          status: upstream.status,
          healthStatus: classifyHttpStatus(upstream.status),
          upstreamHint: reason,
          data: {
            jsonrpc: '2.0',
            id: payload.id,
            error: {
              code: upstream.status === 429 ? -32005 : -32000,
              message: formatUpstreamHttpError(upstream.status, reason),
            },
          },
        };
      }

      try {
        const parsed = JSON.parse(text) as { error?: { message?: string }; result?: unknown };
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return {
            status: 502,
            healthStatus: 'invalid_response',
            upstreamHint: 'Unexpected non-object JSON payload',
            data: {
              jsonrpc: '2.0',
              id: payload.id,
              error: {
                code: -32700,
                message: 'Upstream RPC returned an invalid JSON-RPC payload.',
              },
            },
          };
        }
        if (parsed.error?.message) {
          parsed.error.message = redactUpstreamText(parsed.error.message, upstreamUrl);
        }
        return { status: 200, healthStatus: null, upstreamHint: null, data: parsed };
      } catch {
        return {
          status: 502,
          healthStatus: 'invalid_response',
          upstreamHint: extractSafeUpstreamReason(text, upstreamUrl),
          data: {
            jsonrpc: '2.0',
            id: payload.id,
            error: {
              code: -32700,
              message: 'Upstream RPC returned a non-JSON response. Confirm this is an HTTPS JSON-RPC URL.',
            },
          },
        };
      }
    } catch (err) {
      lastError = err;
      if (attempt < MAX_RETRIES) {
        const delayMs = 300 * Math.pow(2, attempt) + Math.floor(Math.random() * 150);
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        continue;
      }
    } finally {
      clearTimeout(timer);
    }
  }

  throw lastError ?? new Error('Upstream RPC request failed after retries.');
}

async function startServer() {
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '256kb' }));

  app.get('/api/health', (_req: Request, res: Response) => {
    res.json({ ok: true });
  });

  // Reports only non-secret configuration diagnostics; never exposes the URL or API key.
  app.get('/api/rpc/status', (_req: Request, res: Response) => {
    const secretCheck = inspectSecretConfig(process.env.ARBITRUM_RPC_URL);
    res.json({
      hasServerRpc: secretCheck.diagnostics.configured,
      chainId: ARBITRUM_CHAIN_ID,
      readOnlyProxy: true,
      secretDiagnostics: secretCheck.diagnostics.configured ? secretCheck.diagnostics : null,
    });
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

      res.json({
        ok: true,
        source: target.source,
        healthStatus: 'healthy',
        chainId,
        blockNumber,
        poolCheck,
        upstreamHint: null,
        secretDiagnostics: target.secretDiagnostics,
        latencyMs: Date.now() - start,
        error: null,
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
  });

  const handleShutdown = () => {
    paperBot.shutdown();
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
