import assert from 'node:assert/strict';
import test from 'node:test';
import { isValidQuantStackProxyAuthorization } from '../server/integrations/quantStackRoutes.ts';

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
