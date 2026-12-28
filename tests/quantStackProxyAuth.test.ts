import assert from 'node:assert/strict';
import test from 'node:test';
import express from 'express';
import { createServer } from 'node:http';
import router, { isValidQuantStackProxyAuthorization } from '../server/integrations/quantStackRoutes.ts';

test('fails closed when the proxy key is not configured', () => {
  assert.equal(isValidQuantStackProxyAuthorization('Bearer secret', undefined), false);
  assert.equal(isValidQuantStackProxyAuthorization('Bearer secret', '   '), false);
});

test('rejects missing, malformed, and incorrect bearer credentials', () => {
  assert.equal(isValidQuantStackProxyAuthorization(undefined, 'secret'), false);
  assert.equal(isValidQuantStackProxyAuthorization('secret', 'secret'), false);
  assert.equal(isValidQuantStackProxyAuthorization('Bearer wrong', 'secret'), false);
  assert.equal(isValidQuantStackProxyAuthorization('Bearer secret-extra', 'secret'), false);
});

test('accepts the exact configured bearer credential', () => {
  assert.equal(isValidQuantStackProxyAuthorization('Bearer secret', 'secret'), true);
});

test('protects every mounted quant stack endpoint before route handling', async () => {
  const previousKey = process.env.QUANT_STACK_PROXY_API_KEY;
  const previousUrl = process.env.QUANT_STACK_ADAPTER_URL;
  process.env.QUANT_STACK_PROXY_API_KEY = 'test-proxy-secret';
  delete process.env.QUANT_STACK_ADAPTER_URL;
  const app = express();
  app.use(express.json());
  app.use('/api/quant-stack', router);
  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const base = `http://127.0.0.1:${address.port}/api/quant-stack`;
  try {
    const denied = await fetch(`${base}/status`);
    assert.equal(denied.status, 401);
    const deniedPost = await fetch(`${base}/market/snapshot`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(deniedPost.status, 401);
    const accepted = await fetch(`${base}/status`, {
      headers: { Authorization: 'Bearer test-proxy-secret' },
    });
    assert.equal(accepted.status, 200);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    if (previousKey === undefined) delete process.env.QUANT_STACK_PROXY_API_KEY;
    else process.env.QUANT_STACK_PROXY_API_KEY = previousKey;
    if (previousUrl === undefined) delete process.env.QUANT_STACK_ADAPTER_URL;
    else process.env.QUANT_STACK_ADAPTER_URL = previousUrl;
  }
});

test('forwards the declared pair universe size unchanged to the research adapter', async () => {
  const previous = {
    proxyKey: process.env.QUANT_STACK_PROXY_API_KEY,
    adapterUrl: process.env.QUANT_STACK_ADAPTER_URL,
    adapterKey: process.env.QUANT_STACK_ADAPTER_API_KEY,
  };
  let forwardedBody: Record<string, unknown> | undefined;
  const adapter = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    forwardedBody = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, mode: 'BACKTEST_RESEARCH_ONLY', executionAllowed: false }));
  });
  const app = express();
  app.use(express.json());
  app.use('/api/quant-stack', router);
  const proxy = createServer(app);

  try {
    await new Promise<void>((resolve) => adapter.listen(0, '127.0.0.1', resolve));
    const adapterAddress = adapter.address();
    assert.ok(adapterAddress && typeof adapterAddress === 'object');
    process.env.QUANT_STACK_PROXY_API_KEY = 'test-proxy-secret';
    process.env.QUANT_STACK_ADAPTER_API_KEY = 'test-adapter-secret';
    process.env.QUANT_STACK_ADAPTER_URL = `http://127.0.0.1:${adapterAddress.port}`;

    await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
    const proxyAddress = proxy.address();
    assert.ok(proxyAddress && typeof proxyAddress === 'object');
    const prices = Array.from({ length: 120 }, (_, index) => 100 + index / 10);
    const response = await fetch(`http://127.0.0.1:${proxyAddress.port}/api/quant-stack/strategies/pairs-backtest`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer test-proxy-secret',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        assetA: 'BTC/USDT',
        assetB: 'ETH/USDT',
        pricesA: prices,
        pricesB: prices.map((price) => price * 0.8),
        pairUniverseSize: 17,
      }),
    });

    assert.equal(response.status, 200);
    assert.equal(forwardedBody?.pair_universe_size, 17);
    assert.equal(forwardedBody?.asset_a, 'BTC/USDT');
  } finally {
    await Promise.all([
      new Promise<void>((resolve, reject) => proxy.close((error) => error ? reject(error) : resolve())),
      new Promise<void>((resolve, reject) => adapter.close((error) => error ? reject(error) : resolve())),
    ]);
    if (previous.proxyKey === undefined) delete process.env.QUANT_STACK_PROXY_API_KEY;
    else process.env.QUANT_STACK_PROXY_API_KEY = previous.proxyKey;
    if (previous.adapterUrl === undefined) delete process.env.QUANT_STACK_ADAPTER_URL;
    else process.env.QUANT_STACK_ADAPTER_URL = previous.adapterUrl;
    if (previous.adapterKey === undefined) delete process.env.QUANT_STACK_ADAPTER_API_KEY;
    else process.env.QUANT_STACK_ADAPTER_API_KEY = previous.adapterKey;
  }
});

