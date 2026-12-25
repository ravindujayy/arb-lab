export const ARBITRUM_CHAIN_ID = 42161;
export const DEFAULT_PUBLIC_RPC = 'https://arb1.arbitrum.io/rpc';
export const UPSTREAM_TIMEOUT_MS = 12_000;
export const STALE_BLOCK_AGE_SEC = 30;

export type RpcHealthStatus =
  | 'healthy'
  | 'stale_block'
  | 'auth_error'
  | 'rate_limited'
  | 'network_error'
  | 'invalid_response'
  | 'config_error'
  | 'chain_mismatch';

export interface SecretDiagnostics {
  configured: boolean;
  validUrl: boolean;
  protocol: string | null;
  hostname: string | null;
  isAllowedHost: boolean;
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

export interface SecretInspectionResult {
  diagnostics: SecretDiagnostics;
  sanitizedUrl: string | null;
  errorMessage: string | null;
}

export interface RpcHealthCheckResult {
  ok: boolean;
  healthy: boolean;
  hasServerRpc: boolean;
  activeSource: 'server-secret' | 'public-default';
  usingFallback: boolean;
  healthStatus: RpcHealthStatus;
  chainId: number | null;
  expectedChainId: number;
  blockNumber: number | null;
  blockTimestamp: number | null;
  blockAgeSec: number | null;
  isStaleBlock: boolean;
  latencyMs: number;
  error: string | null;
}

// Strictly read-only JSON-RPC methods allowed through the proxy.
export const ALLOWED_RPC_METHODS = new Set<string>([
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

export function isBlockedHostname(hostname: string): boolean {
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

export function isAllowedRpcHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  if (isBlockedHostname(lower)) return false;
  if (ALLOWED_EXACT_HOSTS.has(lower)) return true;
  return ALLOWED_SUFFIX_HOSTS.some((suffix) => lower.endsWith(suffix));
}

export function stripOuterQuotes(value: string): { value: string; hadQuotes: boolean } {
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
 * Never returns the API key, full URL, or path segments in diagnostics.
 * Returns sanitizedUrl === null whenever the URL is invalid, untrusted, wrong-network, or malformed.
 */
export function inspectSecretConfig(raw: string | undefined): SecretInspectionResult {
  if (!raw) {
    return {
      diagnostics: {
        configured: false,
        validUrl: false,
        protocol: null,
        hostname: null,
        isAllowedHost: false,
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
        isAllowedHost: false,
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
  const isAllowedHost = isAllowedRpcHost(host);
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
  } else if (!isAllowedHost) {
    keyFormatIssue = `ARBITRUM_RPC_URL host "${host}" is not an allowed Arbitrum One RPC host.`;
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
    isAllowedHost,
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

  if (keyFormatIssue !== null || !isAllowedHost) {
    return { diagnostics, sanitizedUrl: null, errorMessage: keyFormatIssue };
  }

  return { diagnostics, sanitizedUrl: parsed.toString(), errorMessage: null };
}

/**
 * Redacts any occurrence of the upstream URL, API key, path token, or long alphanumeric secret.
 */
export function redactUpstreamText(rawText: string, upstreamUrl: string): string {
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
  clean = clean.replace(/https?:\/\/[^\s"'<>]+/gi, '[REDACTED_URL]');
  // Redact any remaining long key-like tokens (24+ chars)
  clean = clean.replace(/[A-Za-z0-9_-]{24,}/g, '[REDACTED]');
  return clean.replace(/\s+/g, ' ').trim().slice(0, 220);
}

export function extractSafeUpstreamReason(rawText: string, upstreamUrl: string): string | null {
  if (!rawText) return null;
  let candidate = '';
  try {
    const parsed = JSON.parse(rawText) as { error?: { message?: string } | string; message?: string };
    if (typeof parsed.error === 'string') candidate = parsed.error;
    else if (typeof parsed.error?.message === 'string') candidate = parsed.error.message;
    else if (typeof parsed.message === 'string') candidate = parsed.message;
  } catch {
    candidate = rawText.replace(/<[^>]*>/g, ' ');
  }
  const redacted = redactUpstreamText(candidate, upstreamUrl);
  return redacted || null;
}

export function sanitizeCustomRpcUrl(raw: string): string | null {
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

export function formatUpstreamHttpError(status: number, reason: string | null): string {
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

export function classifyHttpStatus(status: number): RpcHealthStatus {
  if (status === 401 || status === 403) return 'auth_error';
  if (status === 429) return 'rate_limited';
  if (status === 502 || status === 503 || status === 504) return 'network_error';
  if (status === 404) return 'config_error';
  return 'invalid_response';
}

export async function sendJsonRpc(
  upstreamUrl: string,
  payload: { jsonrpc: '2.0'; id: string | number | null; method: string; params: unknown[] },
  options?: {
    fetchFn?: typeof fetch;
    timeoutMs?: number;
    maxRetries?: number;
  }
): Promise<{
  status: number;
  healthStatus: RpcHealthStatus | null;
  upstreamHint: string | null;
  data: unknown;
}> {
  const fetchFn = options?.fetchFn ?? globalThis.fetch;
  const timeoutMs = options?.timeoutMs ?? UPSTREAM_TIMEOUT_MS;
  const maxRetries = options?.maxRetries ?? 2;
  let lastError: unknown = null;

  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const upstream = await fetchFn(upstreamUrl, {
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
        if (isRetryable && attempt < maxRetries) {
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
      if (attempt < maxRetries) {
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

/**
 * Performs a read-only Arbitrum One RPC health check without ever exposing URLs or secrets.
 */
export async function checkRpcHealth(options?: {
  rawSecretUrl?: string;
  nowMs?: () => number;
  fetchFn?: typeof fetch;
  timeoutMs?: number;
  maxRetries?: number;
  staleBlockAgeSec?: number;
}): Promise<{ statusCode: number; body: RpcHealthCheckResult }> {
  const nowMs = options?.nowMs ?? Date.now;
  const start = nowMs();
  const staleThreshold = options?.staleBlockAgeSec ?? STALE_BLOCK_AGE_SEC;
  const secretCheck = inspectSecretConfig(options?.rawSecretUrl);
  const useSecret = Boolean(secretCheck.sanitizedUrl);
  const rpcUrl = useSecret ? (secretCheck.sanitizedUrl as string) : DEFAULT_PUBLIC_RPC;
  const activeSource: 'server-secret' | 'public-default' = useSecret ? 'server-secret' : 'public-default';

  try {
    const rpcOpts = {
      fetchFn: options?.fetchFn,
      timeoutMs: options?.timeoutMs,
      maxRetries: options?.maxRetries,
    };
    const [chainResp, blockResp] = await Promise.all([
      sendJsonRpc(rpcUrl, { jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] }, rpcOpts),
      sendJsonRpc(
        rpcUrl,
        { jsonrpc: '2.0', id: 2, method: 'eth_getBlockByNumber', params: ['latest', false] },
        rpcOpts
      ),
    ]);

    const latencyMs = Math.max(0, nowMs() - start);
    const chainBody = chainResp.data as { result?: string; error?: { message?: string } };
    const blockBody = blockResp.data as {
      result?: { number?: string; timestamp?: string } | null;
      error?: { message?: string };
    };

    if (chainResp.status !== 200 || chainBody.error || typeof chainBody.result !== 'string') {
      const safeErr = chainBody.error?.message
        ? redactUpstreamText(chainBody.error.message, rpcUrl)
        : `RPC health check failed (HTTP ${chainResp.status}).`;
      return {
        statusCode: 502,
        body: {
          ok: false,
          healthy: false,
          hasServerRpc: secretCheck.diagnostics.configured,
          activeSource,
          usingFallback: !useSecret,
          healthStatus: chainResp.healthStatus ?? classifyHttpStatus(chainResp.status),
          chainId: null,
          expectedChainId: ARBITRUM_CHAIN_ID,
          blockNumber: null,
          blockTimestamp: null,
          blockAgeSec: null,
          isStaleBlock: true,
          latencyMs,
          error: safeErr,
        },
      };
    }

    const chainId = Number.parseInt(chainBody.result, 16);
    if (!Number.isFinite(chainId) || chainId !== ARBITRUM_CHAIN_ID) {
      return {
        statusCode: 502,
        body: {
          ok: false,
          healthy: false,
          hasServerRpc: secretCheck.diagnostics.configured,
          activeSource,
          usingFallback: !useSecret,
          healthStatus: 'chain_mismatch',
          chainId: Number.isFinite(chainId) ? chainId : null,
          expectedChainId: ARBITRUM_CHAIN_ID,
          blockNumber: null,
          blockTimestamp: null,
          blockAgeSec: null,
          isStaleBlock: true,
          latencyMs,
          error: `RPC returned chain ID ${Number.isFinite(chainId) ? chainId : 'invalid'}, expected Arbitrum One (${ARBITRUM_CHAIN_ID}).`,
        },
      };
    }

    const blk = blockBody.result;
    const blockNumber = blk?.number ? Number.parseInt(blk.number, 16) : null;
    const blockTimestamp = blk?.timestamp ? Number.parseInt(blk.timestamp, 16) : null;
    if (
      blockResp.status !== 200 ||
      blockBody.error ||
      !blockNumber ||
      !Number.isFinite(blockNumber) ||
      !blockTimestamp ||
      !Number.isFinite(blockTimestamp)
    ) {
      const safeErr = blockBody.error?.message
        ? redactUpstreamText(blockBody.error.message, rpcUrl)
        : 'Latest block check failed.';
      return {
        statusCode: 502,
        body: {
          ok: false,
          healthy: false,
          hasServerRpc: secretCheck.diagnostics.configured,
          activeSource,
          usingFallback: !useSecret,
          healthStatus: blockResp.healthStatus ?? 'invalid_response',
          chainId,
          expectedChainId: ARBITRUM_CHAIN_ID,
          blockNumber: null,
          blockTimestamp: null,
          blockAgeSec: null,
          isStaleBlock: true,
          latencyMs,
          error: safeErr,
        },
      };
    }

    const blockAgeSec = Math.max(0, Math.round(nowMs() / 1000 - blockTimestamp));
    const isStaleBlock = blockAgeSec > staleThreshold;

    return {
      statusCode: 200,
      body: {
        ok: !isStaleBlock,
        healthy: !isStaleBlock,
        hasServerRpc: secretCheck.diagnostics.configured,
        activeSource,
        usingFallback: !useSecret,
        healthStatus: isStaleBlock ? 'stale_block' : 'healthy',
        chainId,
        expectedChainId: ARBITRUM_CHAIN_ID,
        blockNumber,
        blockTimestamp,
        blockAgeSec,
        isStaleBlock,
        latencyMs,
        error: isStaleBlock ? `Latest Arbitrum block is stale (${blockAgeSec}s old).` : null,
      },
    };
  } catch (err) {
    const isTimeout = err instanceof Error && err.name === 'AbortError';
    return {
      statusCode: 502,
      body: {
        ok: false,
        healthy: false,
        hasServerRpc: secretCheck.diagnostics.configured,
        activeSource,
        usingFallback: !useSecret,
        healthStatus: 'network_error',
        chainId: null,
        expectedChainId: ARBITRUM_CHAIN_ID,
        blockNumber: null,
        blockTimestamp: null,
        blockAgeSec: null,
        isStaleBlock: true,
        latencyMs: Math.max(0, nowMs() - start),
        error: isTimeout
          ? 'Arbitrum RPC health check timed out after 12 seconds.'
          : 'Could not reach the Arbitrum One RPC endpoint (network/DNS error).',
      },
    };
  }
}
