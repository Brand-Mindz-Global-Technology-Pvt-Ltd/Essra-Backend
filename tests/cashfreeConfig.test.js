import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cashfreeCustomerPaymentUnavailableReason, cashfreeCustomerPaymentsAvailableFor, loadConfig } from '../src/config.js';

const common = {
  NODE_ENV: 'production',
  DB_NAME: 'essra', DB_USER: 'app', DB_PASSWORD: 'test-only',
  CORS_ORIGINS: 'https://essrafoods.com',
  CASHFREE_ENABLED: 'true', CASHFREE_ENV: 'production',
  CASHFREE_CLIENT_ID: 'production-id', CASHFREE_CLIENT_SECRET: 'production-secret',
  CASHFREE_RETURN_URL: 'https://essrafoods.com/payments/return',
  CASHFREE_NOTIFY_URL: 'https://api.essrafoods.com/api/v1/payments/cashfree/webhook',
};

test('production checkout is available to any authenticated customer when configured', () => {
  const config = loadConfig(common);
  assert.equal(config.CASHFREE_API_VERSION, '2025-01-01');
  assert.equal(cashfreeCustomerPaymentsAvailableFor(config, { id: 'customer-1', email: 'one@example.com' }), true);
  assert.equal(cashfreeCustomerPaymentsAvailableFor(config, { id: 'customer-2', email: 'two@example.com' }), true);
  assert.equal(cashfreeCustomerPaymentsAvailableFor(config, null), false);
});

test('production checkout uses the same customer payment flow for every signed-in customer', () => {
  const config = loadConfig({ ...common, CASHFREE_ENV: 'production' });
  assert.equal(config.cashfreeCustomerPaymentsAvailable, true);
  assert.equal(cashfreeCustomerPaymentsAvailableFor(config, { id: 'customer-3', email: 'customer@essrafoods.com' }), true);
});

test('sandbox environment configuration is rejected', () => {
  assert.throws(() => loadConfig({ ...common, CASHFREE_ENV: 'sandbox' }), /Invalid configuration/);
});

test('customer checkout remains disabled unless its single enable flag and credentials are present', () => {
  assert.equal(loadConfig({ ...common, CASHFREE_ENABLED: 'false' }).cashfreeCustomerPaymentsAvailable, false);
  assert.equal(loadConfig({ ...common, CASHFREE_CLIENT_SECRET: '' }).cashfreeCustomerPaymentsAvailable, false);
});

test('checkout availability returns a safe reason without exposing configuration values', () => {
  assert.equal(cashfreeCustomerPaymentUnavailableReason(loadConfig({ ...common, CASHFREE_ENABLED: 'false' }), { email: 'tester@essrafoods.com' }), 'payments_disabled');
  assert.equal(cashfreeCustomerPaymentUnavailableReason(loadConfig({ ...common, CASHFREE_CLIENT_SECRET: '' }), { email: 'tester@essrafoods.com' }), 'configuration_incomplete');
  assert.equal(cashfreeCustomerPaymentUnavailableReason(loadConfig(common), { id: 'customer-1', email: 'any@example.com' }), null);
});
