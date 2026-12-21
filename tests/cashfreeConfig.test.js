import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cashfreeCustomerPaymentUnavailableReason, cashfreeCustomerPaymentsAvailableFor, loadConfig } from '../src/config.js';

const common = {
  NODE_ENV: 'production',
  DB_NAME: 'essra', DB_USER: 'app', DB_PASSWORD: 'test-only',
  CORS_ORIGINS: 'https://essrafoods.com',
  CASHFREE_ENABLED: 'true', CASHFREE_ENV: 'sandbox',
  CASHFREE_CLIENT_ID: 'sandbox-id', CASHFREE_CLIENT_SECRET: 'sandbox-secret',
  CASHFREE_RETURN_URL: 'https://essrafoods.com/payments/return',
  CASHFREE_NOTIFY_URL: 'https://api.essrafoods.com/api/v1/payments/cashfree/webhook',
  CASHFREE_SANDBOX_TESTER_EMAILS: 'tester@essrafoods.com',
};

test('sandbox customer checkout is restricted to the explicit tester allowlist', () => {
  const config = loadConfig(common);
  assert.equal(config.CASHFREE_API_VERSION, '2025-01-01');
  assert.equal(cashfreeCustomerPaymentsAvailableFor(config, { email: 'TESTER@ESSRAFOODS.COM' }), true);
  assert.equal(cashfreeCustomerPaymentsAvailableFor(config, { email: 'other@essrafoods.com' }), false);
});

test('sandbox online checkout fails closed when the tester allowlist is empty', () => {
  const config = loadConfig({ ...common, CASHFREE_SANDBOX_TESTER_EMAILS: '' });
  assert.equal(config.cashfreeCustomerPaymentsAvailable, false);
  assert.equal(cashfreeCustomerPaymentsAvailableFor(config, { email: 'customer@essrafoods.com' }), false);
});

test('production checkout uses the same customer payment flow for every signed-in customer', () => {
  const config = loadConfig({ ...common, CASHFREE_ENV: 'production', CASHFREE_SANDBOX_TESTER_EMAILS: '' });
  assert.equal(config.cashfreeCustomerPaymentsAvailable, true);
  assert.equal(cashfreeCustomerPaymentsAvailableFor(config, { email: 'customer@essrafoods.com' }), true);
});

test('customer checkout remains disabled unless its single enable flag and credentials are present', () => {
  assert.equal(loadConfig({ ...common, CASHFREE_ENABLED: 'false' }).cashfreeCustomerPaymentsAvailable, false);
  assert.equal(loadConfig({ ...common, CASHFREE_CLIENT_SECRET: '' }).cashfreeCustomerPaymentsAvailable, false);
});

test('checkout availability returns a safe reason without exposing configuration values', () => {
  assert.equal(cashfreeCustomerPaymentUnavailableReason(loadConfig({ ...common, CASHFREE_ENABLED: 'false' }), { email: 'tester@essrafoods.com' }), 'payments_disabled');
  assert.equal(cashfreeCustomerPaymentUnavailableReason(loadConfig({ ...common, CASHFREE_CLIENT_SECRET: '' }), { email: 'tester@essrafoods.com' }), 'configuration_incomplete');
  assert.equal(cashfreeCustomerPaymentUnavailableReason(loadConfig({ ...common, CASHFREE_SANDBOX_TESTER_EMAILS: '' }), { email: 'tester@essrafoods.com' }), 'tester_allowlist_empty');
  assert.equal(cashfreeCustomerPaymentUnavailableReason(loadConfig(common), { email: 'other@essrafoods.com' }), 'tester_not_allowed');
  assert.equal(cashfreeCustomerPaymentUnavailableReason(loadConfig(common), { email: 'tester@essrafoods.com' }), null);
});
