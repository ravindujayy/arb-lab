export function parsePositiveNumberList(text: string): number[] {
  return text
    .split(',')
    .map((part) => Number(part.trim()))
    .filter((num) => Number.isFinite(num) && num > 0);
}

export function parseFeeTierList(text: string): number[] {
  const unique = new Set<number>();
  for (const part of text.split(',')) {
    const num = Number(part.trim());
    if (Number.isInteger(num) && num > 0 && num <= 100000) {
      unique.add(num);
    }
  }
  return Array.from(unique);
}

export function formatWeth(value: number | null, decimals = 6): string {
  if (value === null || !Number.isFinite(value)) return '—';
  const sign = value > 0 ? '+' : '';
  return `${sign}${value.toFixed(decimals)}`;
}

export function formatWethPlain(value: number | null, decimals = 6): string {
  if (value === null || !Number.isFinite(value)) return '—';
  return value.toFixed(decimals);
}

export function formatUsdc(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return 'UNKNOWN';
  return value.toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

export function formatUsdcSigned(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return 'UNKNOWN';
  const sign = value > 0 ? '+' : value < 0 ? '-' : '';
  return `${sign}$${Math.abs(value).toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

export function formatPct(value: number | null, decimals = 3): string {
  if (value === null || !Number.isFinite(value)) return 'UNKNOWN';
  const sign = value > 0 ? '+' : '';
  return `${sign}${value.toFixed(decimals)}%`;
}

export function formatCompactLiquidity(raw: string | null): string {
  if (!raw) return 'UNKNOWN';
  const num = Number(raw);
  if (!Number.isFinite(num) || num <= 0) return '0';
  if (num >= 1e18) return `${(num / 1e18).toFixed(2)}e18`;
  if (num >= 1e15) return `${(num / 1e15).toFixed(2)}e15`;
  return num.toExponential(2);
}

export function formatGwei(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return '—';
  if (value < 0.01) return value.toFixed(4);
  if (value < 1) return value.toFixed(3);
  return value.toFixed(2);
}

export function formatTime(ts: number): string {
  return new Date(ts).toLocaleTimeString('en-US', {
    hour12: false,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

export function formatDateTime(ts: number): string {
  return new Date(ts).toLocaleString('en-US', {
    hour12: false,
    month: 'short',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

export function shortenAddress(address: string): string {
  if (!address || address.length < 10) return address;
  return `${address.slice(0, 6)}...${address.slice(-4)}`;
}

export function formatFeeTier(fee: number): string {
  return `${(fee / 10000).toFixed(fee % 100 === 0 ? 2 : 3)}%`;
}

export function percentile(values: number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.ceil((p / 100) * sorted.length) - 1;
  return sorted[Math.max(0, Math.min(sorted.length - 1, idx))];
}

export function average(values: number[]): number | null {
  if (values.length === 0) return null;
  return values.reduce((sum, v) => sum + v, 0) / values.length;
}

export function routeKey(sizeWeth: number, tierA: number, tierB: number): string {
  return `${sizeWeth}:${tierA}->${tierB}`;
}

export function routeKeyMulti(sizeWeth: number, sellId: string, buyId: string): string {
  return `${sizeWeth}:${sellId}->${buyId}`;
}

export function normalizeRpcUrl(raw: string): string {
  return raw.trim().replace(/^['"]|['"]$/g, '');
}

export function classifyRpcError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  const lower = raw.toLowerCase();

  if (lower.includes('401') || lower.includes('403') || lower.includes('unauthorized') || lower.includes('forbidden')) {
    return 'RPC rejected the request (HTTP 401/403). Check your Alchemy API key, domain allowlist, or Arbitrum One network access.';
  }
  if (lower.includes('429') || lower.includes('rate limit') || lower.includes('too many requests')) {
    return 'RPC rate limit reached (HTTP 429). Wait a few seconds or configure a dedicated Arbitrum One RPC URL in ARBITRUM_RPC_URL.';
  }
  if (lower.includes('404')) {
    return 'RPC endpoint returned HTTP 404. Verify your full HTTPS URL path (for Alchemy, include /v2/<key>).';
  }
  if (lower.includes('not in the allowed arbitrum rpc proxy list')) {
    return raw;
  }
  if (lower.includes('only https rpc urls') || lower.includes('invalid https rpc url')) {
    return raw;
  }
  if (lower.includes('expected arbitrum one') || (lower.includes('chain') && lower.includes('42161'))) {
    return raw.includes('42161')
      ? raw
      : 'Connected RPC is not on Arbitrum One (chain ID 42161).';
  }
  if (
    lower.includes('failed to fetch') ||
    lower.includes('network error') ||
    lower.includes('cors') ||
    lower.includes('econnrefused') ||
    lower.includes('enotfound')
  ) {
    return 'Could not reach the Arbitrum One HTTPS RPC endpoint (network or browser CORS block). Keep "Use server proxy" enabled in Settings or verify your HTTPS URL.';
  }
  if (lower.includes('timeout') || lower.includes('abort')) {
    return 'RPC request timed out. Try a faster or dedicated Arbitrum One endpoint in Settings.';
  }
  if (lower.includes('invalid url') || lower.includes('could not coalesce') || lower.includes('bad address')) {
    return 'Invalid RPC URL or malformed JSON-RPC response. Ensure you are using an Arbitrum One HTTPS endpoint.';
  }
  if (lower.includes('missing pool') || lower.includes('no pool')) {
    return 'One or more configured Uniswap V3 WETH/USDC fee tiers have no deployed pool on Arbitrum One.';
  }
  if (lower.includes('websocket')) {
    return 'WebSocket connection failed. Automatically falling back to 3-second HTTPS polling.';
  }
  return raw.length > 220 ? `${raw.slice(0, 220)}…` : raw;
}

function csvEscape(cell: unknown): string {
  const str = cell === null || cell === undefined ? '' : String(cell);
  if (/[",\n\r]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

export function downloadCsv(filename: string, headers: string[], rows: unknown[][]): void {
  const lines = [headers.map(csvEscape).join(',')];
  for (const row of rows) {
    lines.push(row.map(csvEscape).join(','));
  }
  const blob = new Blob([lines.join('\n')], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.setAttribute('download', filename);
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}
