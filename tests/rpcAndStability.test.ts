import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  ARBITRUM_CHAIN_ID,
  checkRpcHealth,
  inspectSecretConfig,
  isAllowedRpcHost,
  redactUpstreamText,
} from '../server/rpcConfig.ts';
import { AiTradingStore } from '../server/ai/aiStore.ts';

function makeMockFetch(
  handler: (payload: { method: string; params: unknown[] }) => { status?: number; body: unknown }
): typeof fetch {
  return (async (_input: RequestInfo | URL, init?: RequestInit) => {
    const parsed = JSON.parse(String(init?.body ?? '{}')) as { method: string; params: unknown[] };
    const result = handler(parsed);
    const status = result.status ?? 200;
    const text = typeof result.body === 'string' ? result.body : JSON.stringify(result.body);
    return new Response(text, {
      status,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as typeof fetch;
}

test('RPC config: validates plain Arbitrum One HTTPS endpoint and rejects invalid/untrusted inputs', () => {
  const validAlchemy = 'https://arb-mainnet.g.alchemy.com/v2/AbCdEfGhIjKlMnOpQrStUvWxYz123456';
  const ok = inspectSecretConfig(validAlchemy);
  assert.equal(ok.diagnostics.configured, true);
  assert.equal(ok.diagnostics.isAlchemyArbMainnet, true);
  assert.equal(ok.diagnostics.isAllowedHost, true);
  assert.equal(ok.diagnostics.keyFormatIssue, null);
  assert.equal(ok.sanitizedUrl, validAlchemy);

  // Unset secret -> clean fallback metadata
  const unset = inspectSecretConfig(undefined);
  assert.equal(unset.diagnostics.configured, false);
  assert.equal(unset.sanitizedUrl, null);

  // Reject bare API key, HTTP, embedded credentials, untrusted host, raw IP, localhost, wrong Alchemy network,
  // placeholder, percent-encoding, KEY=VALUE prefix, extra path segment, non-ASCII
  const invalidCases = [
    'AbCdEfGhIjKlMnOpQrStUvWxYz123456',
    'http://arb-mainnet.g.alchemy.com/v2/AbCdEfGhIjKlMnOpQrStUvWxYz123456',
    'https://user:pass@arb-mainnet.g.alchemy.com/v2/AbCdEfGhIjKlMnOpQrStUvWxYz123456',
    'https://evil.example.com/v2/AbCdEfGhIjKlMnOpQrStUvWxYz123456',
    'https://127.0.0.1/rpc',
    'https://localhost:8545/rpc',
    'https://eth-mainnet.g.alchemy.com/v2/AbCdEfGhIjKlMnOpQrStUvWxYz123456',
    'https://arb-mainnet.g.alchemy.com/v2/YOUR_API_KEY_HERE',
    'https://arb-mainnet.g.alchemy.com/v2/AbCdEf%20GhIjKlMnOpQrStUvWxYz1234',
    'https://arb-mainnet.g.alchemy.com/v2/KEY=AbCdEfGhIjKlMnOpQrStUvWxYz123456',
    'https://arb-mainnet.g.alchemy.com/v2/AbCdEfGhIjKlMnOpQrStUvWxYz123456/extra',
    'https://arb-mainnet.g.alchemy.com/v2/AbCdEfGhIjKlMnOpQrStUvWxYz\u200B12345',
  ];

  for (const bad of invalidCases) {
    const res = inspectSecretConfig(bad);
    assert.equal(res.sanitizedUrl, null, `Expected rejected sanitizedUrl for: ${bad}`);
    assert.ok(res.errorMessage && res.errorMessage.length > 0, `Expected diagnostic error for: ${bad}`);
  }

  assert.equal(isAllowedRpcHost('arb1.arbitrum.io'), true);
  assert.equal(isAllowedRpcHost('169.254.169.254'), false);
  assert.equal(isAllowedRpcHost('metadata.google.internal'), false);
});

test('RPC secret redaction: scrubs full URL, path, key segment, and 24+ char tokens', () => {
  const secretKey = 'MySuperSecretAlchemyKey987654321';
  const url = `https://arb-mainnet.g.alchemy.com/v2/${secretKey}`;
  const raw = `Request failed for ${url} using token ${secretKey} and alt token zyxwvutsrqponmlkjihgfedcba0123`;
  const clean = redactUpstreamText(raw, url);
  assert.equal(clean.includes(secretKey), false);
  assert.equal(clean.includes('arb-mainnet.g.alchemy.com'), false);
  assert.equal(clean.includes('zyxwvutsrqponmlkjihgfedcba0123'), false);
  assert.equal(clean.includes('[REDACTED'), true);
});

test('RPC health check: reports healthy Arbitrum One, fallback, wrong chain ID, stale block, auth error, and timeout without leaking secrets', async () => {
  const fakeNowMs = 1_750_000_000_000;
  const freshBlockHex = `0x${Math.floor(fakeNowMs / 1000 - 2).toString(16)}`;
  const staleBlockHex = `0x${Math.floor(fakeNowMs / 1000 - 90).toString(16)}`;
  const secretKey = 'SecretKeyValueForHealthTest123456';
  const secretUrl = `https://arb-mainnet.g.alchemy.com/v2/${secretKey}`;

  // 1. Healthy custom server secret
  const healthySecret = await checkRpcHealth({
    rawSecretUrl: secretUrl,
    nowMs: () => fakeNowMs,
    maxRetries: 0,
    fetchFn: makeMockFetch((payload) => {
      if (payload.method === 'eth_chainId') {
        return { body: { jsonrpc: '2.0', id: 1, result: '0xa4b1' } };
      }
      return {
        body: { jsonrpc: '2.0', id: 2, result: { number: '0x1d000000', timestamp: freshBlockHex } },
      };
    }),
  });
  assert.equal(healthySecret.statusCode, 200);
  assert.equal(healthySecret.body.ok, true);
  assert.equal(healthySecret.body.healthy, true);
  assert.equal(healthySecret.body.hasServerRpc, true);
  assert.equal(healthySecret.body.activeSource, 'server-secret');
  assert.equal(healthySecret.body.usingFallback, false);
  assert.equal(healthySecret.body.chainId, ARBITRUM_CHAIN_ID);
  assert.equal(healthySecret.body.isStaleBlock, false);
  assert.ok((healthySecret.body.blockAgeSec ?? 99) <= 5);
  assert.equal(JSON.stringify(healthySecret.body).includes(secretKey), false);

  // 2. Fallback when secret is unset
  const fallback = await checkRpcHealth({
    rawSecretUrl: undefined,
    nowMs: () => fakeNowMs,
    maxRetries: 0,
    fetchFn: makeMockFetch((payload) => {
      if (payload.method === 'eth_chainId') {
        return { body: { jsonrpc: '2.0', id: 1, result: '0xa4b1' } };
      }
      return {
        body: { jsonrpc: '2.0', id: 2, result: { number: '0x1d000000', timestamp: freshBlockHex } },
      };
    }),
  });
  assert.equal(fallback.body.ok, true);
  assert.equal(fallback.body.hasServerRpc, false);
  assert.equal(fallback.body.activeSource, 'public-default');
  assert.equal(fallback.body.usingFallback, true);

  // 3. Invalid secret falls back safely and flags hasServerRpc=true, usingFallback=true
  const badSecret = await checkRpcHealth({
    rawSecretUrl: 'https://eth-mainnet.g.alchemy.com/v2/WrongNetworkKey1234567890123456',
    nowMs: () => fakeNowMs,
    maxRetries: 0,
    fetchFn: makeMockFetch((payload) => {
      if (payload.method === 'eth_chainId') {
        return { body: { jsonrpc: '2.0', id: 1, result: '0xa4b1' } };
      }
      return {
        body: { jsonrpc: '2.0', id: 2, result: { number: '0x1d000000', timestamp: freshBlockHex } },
      };
    }),
  });
  assert.equal(badSecret.body.hasServerRpc, true);
  assert.equal(badSecret.body.usingFallback, true);
  assert.equal(badSecret.body.activeSource, 'public-default');
  assert.equal(JSON.stringify(badSecret.body).includes('WrongNetworkKey1234567890123456'), false);

  // 4. Chain ID mismatch rejected (e.g. Ethereum mainnet 1 instead of Arbitrum One 42161)
  const wrongChain = await checkRpcHealth({
    rawSecretUrl: secretUrl,
    nowMs: () => fakeNowMs,
    maxRetries: 0,
    fetchFn: makeMockFetch(() => ({ body: { jsonrpc: '2.0', id: 1, result: '0x1' } })),
  });
  assert.equal(wrongChain.statusCode, 502);
  assert.equal(wrongChain.body.ok, false);
  assert.equal(wrongChain.body.healthStatus, 'chain_mismatch');
  assert.equal(wrongChain.body.chainId, 1);

  // 5. Stale block detected (> 30s old)
  const stale = await checkRpcHealth({
    rawSecretUrl: secretUrl,
    nowMs: () => fakeNowMs,
    maxRetries: 0,
    fetchFn: makeMockFetch((payload) => {
      if (payload.method === 'eth_chainId') {
        return { body: { jsonrpc: '2.0', id: 1, result: '0xa4b1' } };
      }
      return {
        body: { jsonrpc: '2.0', id: 2, result: { number: '0x1d000000', timestamp: staleBlockHex } },
      };
    }),
  });
  assert.equal(stale.body.ok, false);
  assert.equal(stale.body.healthy, false);
  assert.equal(stale.body.healthStatus, 'stale_block');
  assert.equal(stale.body.isStaleBlock, true);
  assert.equal(stale.body.blockAgeSec, 90);

  // 6. Auth error redacts secret URL/key
  const authErr = await checkRpcHealth({
    rawSecretUrl: secretUrl,
    nowMs: () => fakeNowMs,
    maxRetries: 0,
    fetchFn: makeMockFetch(() => ({
      status: 401,
      body: { error: { message: `Unauthorized at ${secretUrl}` } },
    })),
  });
  assert.equal(authErr.statusCode, 502);
  assert.equal(authErr.body.ok, false);
  assert.equal(authErr.body.healthStatus, 'auth_error');
  assert.equal(JSON.stringify(authErr.body).includes(secretKey), false);

  // 7. Network timeout handled safely
  const timeoutErr = await checkRpcHealth({
    rawSecretUrl: secretUrl,
    nowMs: () => fakeNowMs,
    maxRetries: 0,
    fetchFn: (async () => {
      const e = new Error('aborted');
      e.name = 'AbortError';
      throw e;
    }) as typeof fetch,
  });
  assert.equal(timeoutErr.statusCode, 502);
  assert.equal(timeoutErr.body.ok, false);
  assert.equal(timeoutErr.body.healthStatus, 'network_error');
  assert.equal(JSON.stringify(timeoutErr.body).includes(secretKey), false);
});

test('AI store: max drawdown circuit breaker persists and never mutates live data directory', async () => {
  const liveStatePath = path.resolve(process.cwd(), 'data', 'ai-trading-state.json');
  const before = fs.existsSync(liveStatePath) ? fs.readFileSync(liveStatePath, 'utf8') : null;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'arblab-cb-'));
  const tmpFile = path.join(tmpDir, 'state.json');

  try {
    const store = new AiTradingStore(tmpFile);
    store.updateRiskConfig({ aiMaxDailyLossUsd: 5000, aiMaxDrawdownPct: 5, aiPaused: false });
    const pos = await store.openPaperPosition({
      symbol: 'ETHUSDT',
      side: 'LONG',
      notionalUsd: 2000,
      stopLossPct: 2,
      takeProfitPct: 10,
      source: 'manual',
      explicitRawPrice: 3000,
    });
    // Simulate a severe loss (> 5% of $10,000 = $500) to trigger max drawdown circuit breaker
    await store.closePaperPosition(pos.id, 'STOP_LOSS', 2100);
    assert.equal(store.getState().risk.aiPaused, true);
    assert.match(store.getState().risk.aiPauseReason || '', /drawdown/i);

    await assert.rejects(
      () =>
        store.openPaperPosition({
          symbol: 'ETHUSDT',
          side: 'LONG',
          notionalUsd: 100,
          stopLossPct: 2,
          takeProfitPct: 5,
          source: 'manual',
          explicitRawPrice: 3000,
        }),
      /drawdown/i
    );

    const after = fs.existsSync(liveStatePath) ? fs.readFileSync(liveStatePath, 'utf8') : null;
    assert.equal(after, before);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
