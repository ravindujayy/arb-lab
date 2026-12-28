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
