import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { createCashfreeProvider } from '../src/cashfreeProvider.js';

const config = {
  cashfreeBaseUrl: 'https://sandbox.cashfree.com/pg',
  cashfreeConfigured: true,
  CASHFREE_API_VERSION: '2026-01-01',
  CASHFREE_CLIENT_ID: 'sandbox-client',
  CASHFREE_CLIENT_SECRET: 'test-secret',
};

test('Cashfree calls use the fixed configured host, server credentials and idempotency key', async () => {
  let captured;
  const provider = createCashfreeProvider(config, async (url, options) => {
    captured = { url, options };
    return { ok: true, json: async () => ({ order_id: 'essra_123' }) };
  });
  await provider.createOrder({ order_id: 'essra_123', order_amount: 10, order_currency: 'INR' }, 'request-id');
  assert.equal(captured.url, 'https://sandbox.cashfree.com/pg/orders');
  assert.equal(captured.options.headers['x-client-id'], 'sandbox-client');
  assert.equal(captured.options.headers['x-client-secret'], 'test-secret');
  assert.equal(captured.options.headers['x-idempotency-key'], 'request-id');
  assert.equal(captured.options.headers['x-api-version'], '2026-01-01');
});

test('Cashfree webhook verification uses timestamp plus exact raw bytes and rejects tampering', () => {
  const provider = createCashfreeProvider(config, async () => { throw new Error('not used'); });
  const timestamp = '1787260800000';
  const raw = Buffer.from('{"type":"PAYMENT_SUCCESS_WEBHOOK"}');
  const signature = createHmac('sha256', config.CASHFREE_CLIENT_SECRET).update(timestamp).update(raw).digest('base64');
  assert.equal(provider.verifyWebhook(signature, timestamp, raw), true);
  assert.equal(provider.verifyWebhook(signature, timestamp, Buffer.from('{}')), false);
  assert.equal(provider.verifyWebhook(signature, timestamp, '{}'), false);
});

test('Cashfree webhook verification prefers the endpoint-specific webhook secret', () => {
  const webhookSecret = 'rotated-endpoint-secret';
  const provider = createCashfreeProvider({ ...config, CASHFREE_WEBHOOK_SECRET: webhookSecret }, async () => { throw new Error('not used'); });
  const timestamp = '1787260800000';
  const raw = Buffer.from('{"type":"PAYMENT_SUCCESS_WEBHOOK"}');
  const signature = createHmac('sha256', webhookSecret).update(timestamp).update(raw).digest('base64');
  assert.equal(provider.verifyWebhook(signature, timestamp, raw), true);
  const apiSecretSignature = createHmac('sha256', config.CASHFREE_CLIENT_SECRET).update(timestamp).update(raw).digest('base64');
  assert.equal(provider.verifyWebhook(apiSecretSignature, timestamp, raw), false);
});

test('provider failures are sanitized and do not expose response bodies', async () => {
  const provider = createCashfreeProvider(config, async () => ({ ok: false, status: 401, json: async () => ({ code: 'AUTH_ERROR', secret: 'provider secret text' }) }));
  await assert.rejects(provider.getOrder('essra_123'), (error) => error.message === 'The payment provider could not complete the request.' && !error.message.includes('provider secret text'));
});
