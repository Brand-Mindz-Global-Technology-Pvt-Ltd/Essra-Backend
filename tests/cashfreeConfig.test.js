import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from '../src/config.js';

const production = {
  NODE_ENV: 'production',
  DB_NAME: 'essra', DB_USER: 'app', DB_PASSWORD: 'test-only',
  CORS_ORIGINS: 'https://essrafoods.com',
  CASHFREE_ENABLED: 'true', CASHFREE_ENV: 'sandbox',
  CASHFREE_CLIENT_ID: 'sandbox-id', CASHFREE_CLIENT_SECRET: 'sandbox-secret',
  CASHFREE_RETURN_URL: 'https://essrafoods.com/payments/return',
  CASHFREE_NOTIFY_URL: 'https://api.essrafoods.com/api/v1/payments/cashfree/webhook',
  CASHFREE_SANDBOX_RETURN_URL: 'https://essrafoods.com/admin?view=payments',
  CASHFREE_SANDBOX_TESTING_ENABLED: 'true',
  CASHFREE_SANDBOX_TESTER_ADMINS: 'tester@essrafoods.com',
};

test('sandbox checkout stays separate from public customer payments', () => {
  const config = loadConfig(production);
  assert.equal(config.cashfreeSandboxTestingAvailable, true);
  assert.equal(config.cashfreeSandboxCheckoutAvailable, false);
  assert.equal(config.cashfreeCustomerPaymentsAvailable, false);
});

test('customer test checkout needs its own explicit flag and remains sandbox only', () => {
  const config = loadConfig({ ...production, CASHFREE_SANDBOX_CHECKOUT_ENABLED: 'true' });
  assert.equal(config.cashfreeSandboxCheckoutAvailable, true);
  assert.equal(config.cashfreeCustomerPaymentsAvailable, false);
  assert.equal(loadConfig({ ...production, CASHFREE_SANDBOX_CHECKOUT_ENABLED: 'false' }).cashfreeSandboxCheckoutAvailable, false);
  assert.equal(loadConfig({ ...production, CASHFREE_ENV: 'production', CASHFREE_SANDBOX_CHECKOUT_ENABLED: 'true' }).cashfreeSandboxCheckoutAvailable, false);
});

test('sandbox testing fails closed without allowlisted admin or explicit enablement', () => {
  assert.equal(loadConfig({ ...production, CASHFREE_SANDBOX_TESTER_ADMINS: '' }).cashfreeSandboxTestingAvailable, false);
  assert.equal(loadConfig({ ...production, CASHFREE_SANDBOX_TESTING_ENABLED: 'false' }).cashfreeSandboxTestingAvailable, false);
  assert.equal(loadConfig({ ...production, CASHFREE_SANDBOX_RETURN_URL: 'https://example.invalid/admin?view=payments' }).cashfreeSandboxTestingAvailable, false);
});

test('production customer checkout requires production API mode', () => {
  const config = loadConfig({
    ...production,
    CASHFREE_ENV: 'production',
    CASHFREE_ENABLED: 'true',
    CASHFREE_SANDBOX_TESTING_ENABLED: 'false',
  });
  assert.equal(config.cashfreeCustomerPaymentsAvailable, true);
  assert.equal(config.cashfreeSandboxTestingAvailable, false);
});
